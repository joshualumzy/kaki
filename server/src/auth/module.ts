import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import { isObject, MEETING_ENDED_MESSAGE } from '@kaki/shared';
import type { ClientAudience } from '../core/audience';
import {
  clientAddress,
  isCrossSiteRequest,
  isDirectLoopbackRequest,
  publicUrlIsHttps,
  type Principal,
} from '../http/access';
import { createAttemptLimiter } from '../http/attemptLimiter';
import { readJsonBody, sendJson } from '../http/http';
import { clearSessionCookie, readSessionCookie, SESSION_TTL_MS, sessionCookie } from './cookie';
import {
  createGoogleSignIn,
  GOOGLE_NOT_SET_UP_MESSAGE,
  safeNext,
  sendAuthFailure,
  type GoogleSignIn,
} from './google';
import { hashPassword, hashToken, verifyPassword } from './password';
import { createPostgresAuthStore } from './postgres';
import { ensureAuthSchema } from './schema';
import {
  createMemoryAuthStore,
  EmailAlreadyUsedError,
  normalizeEmail,
  type AuthStore,
  type SessionKind,
  type SessionRecord,
  type UserRecord,
} from './store';

/** The deployment modes Kaki's auth feature runs in. */
export type AuthMode = 'standard' | 'local';

/** How `KAKI_AUTH` configures the server at startup, including explicitly turning auth off. */
export type ConfiguredAuthMode = 'off' | AuthMode;

/** Which sign-in methods the server currently offers to browsers. */
export interface AuthProviders {
  google: boolean;
  password: boolean;
  local: boolean;
}

/** Reserved email address for the persistent single-user local owner account. */
export const LOCAL_OWNER_EMAIL = 'owner@kaki.local';

/** Default display name for the local owner when `KAKI_LOCAL_USER_NAME` is unset. */
export const DEFAULT_LOCAL_OWNER_NAME = 'Local Owner';

const PASSWORD_BODY_MAX_BYTES = 16_384;
const MIN_NAME_LENGTH = 1;
const MAX_NAME_LENGTH = 60;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WRONG_CREDENTIALS_MESSAGE = 'Wrong email or password.';

let dummyPasswordHashPromise: Promise<string> | undefined;

function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHashPromise ??= hashPassword('kaki-dummy-password-verification');
  return dummyPasswordHashPromise;
}

function isValidEmail(email: string): boolean {
  return email.length >= 3 && email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email);
}

/** The result of checking a WebSocket upgrade against the session cookie. */
type AuthDecision =
  | {
      ok: true;
      participant?: boolean;
      principal?: Principal;
      /** The exact session this socket belongs to, so swapping it can close the socket. */
      sessionTokenHash?: string;
      /** True when the AI runner's service token authorized the socket. */
      runner?: boolean;
      /** The seat a participant projection is bound to. */
      seat?: string;
    }
  | { ok: false; message: string };

/** Why a session stopped being valid: a newer one replaced it, or it is gone for good. */
export type SessionEndReason = 'replaced' | 'revoked';

/** The auth feature the HTTP server and WebSocket hub call into. */
export interface Auth {
  /** Whether auth runs in multi-user standard mode (`KAKI_AUTH=1`) or loopback local mode (`KAKI_AUTH=local`). */
  readonly mode: AuthMode;
  /** Sign-in capabilities advertised by `GET /api/auth/me`. */
  readonly providers: AuthProviders;
  /** Handle an auth or join request; false means the path belongs to another route. */
  handleHttp(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
  /**
   * Allow or reject a `/ws?role=` or `/ws?audience=` upgrade for the requested audience. When a
   * meeting id is given, a phone session must belong to exactly that meeting, never another one.
   */
  authorize(
    request: IncomingMessage,
    audience: ClientAudience,
    meetingId?: string,
    options?: { anyOfferedSeat?: boolean },
  ): Promise<AuthDecision>;
  /** The resolved host or seat principal behind a request; undefined otherwise. */
  resolvePrincipal(request: IncomingMessage, meetingId?: string): Promise<Principal | undefined>;
  /**
   * Atomically take a seat and start the session that holds it, for the meeting the claim was
   * validated against. A visitor gets a participant session, while the signed-in host keeps the
   * host and replaces their session with one that also carries the seat's meeting. Returns false
   * when another live holder already owns the seat.
   */
  enterSeat(
    request: IncomingMessage,
    response: ServerResponse,
    role: string,
    meetingId: string,
  ): Promise<boolean>;
  /** Release every seat grant belonging to a meeting that has rotated away. */
  releaseMeeting(meetingId: string): Promise<void>;
  /**
   * Be told when a session ends. `replaced` means the same person signed in again or took a seat;
   * `revoked` means the session is gone for good (signed out or its account deleted). Returns a
   * function that stops listening.
   */
  onSessionEnded(handler: (sessionTokenHash: string, reason: SessionEndReason) => void): () => void;
  /**
   * Be told when every session of an account is gone (sign out everywhere, or account deletion).
   * Sockets are keyed by account too, so this reaches one kept open through a replaced session.
   */
  onUserEnded(handler: (userId: string) => void): () => void;
  /** Close every meeting hub's sockets authorized by this session, after its account is deleted. */
  closeSockets(tokenHash: string): void;
  /** Close every socket and LiveKit participant of this account, whatever session authorized it. */
  closeUserSockets(userId: string): void;
  /** The auth persistence, also used by the workspace API. */
  readonly store: AuthStore;
  /** Whether this server issues Secure cookies, so other routes can match it. */
  readonly secureCookies: boolean;
  /** Bind how a real meeting decides its owner or workspace admin. */
  bindMeetingHost(handler: MeetingHostCheck): void;
  /** Create a guest session for exactly one meeting and return its Set-Cookie value. */
  createGuestSession(meetingId: string, name: string): Promise<string>;
  close(): Promise<void>;
}

/** Whether this product user is the meeting's owner or an admin of its workspace. */
export type MeetingHostCheck = (meetingId: string, userId: string) => Promise<boolean>;

/** Everything the auth module needs, injected so tests can use an in-memory store. */
export interface AuthOptions {
  store: AuthStore;
  /** Deployment mode; defaults to `'standard'`. */
  mode?: AuthMode;
  /** Enable self-hosted email/password registration and login routes. */
  password?: boolean;
  /** Explicit provider capability overrides advertised on `/api/auth/me`. */
  providers?: Partial<AuthProviders>;
  /** Display name for the local loopback owner account in `'local'` mode. */
  localOwnerName?: string;
  /** Whether open password registration is permitted; defaults to `KAKI_ALLOW_SIGNUP !== '0'`. */
  allowSignup?: boolean | (() => boolean);
  /** Max password registrations allowed per client IP per minute; defaults to 10. */
  registerAttemptLimit?: number;
  /** Max failed password logins allowed per client IP per minute; defaults to 20. */
  loginIpAttemptLimit?: number;
  /** Max failed password logins allowed per IP + email pair per minute; defaults to 10. */
  loginAccountAttemptLimit?: number;
  /** Environment used for proxy-aware client IP and cross-site origin checks. */
  env?: NodeJS.ProcessEnv;
  /** The seats offered right now, for an authorize check that names one. */
  offeredRoles?: () => readonly string[];
  secureCookies?: boolean;
  now?: () => number;
  log?: (message: string) => void;
  /** The Google code flow; absent means `/api/auth/google/start` answers the setup message. */
  google?: GoogleSignIn;
}

/**
 * Who a stored session belongs to. A host keeps every host power even when it also holds a seat;
 * the seat view itself only belongs to the meeting generation the host took it in.
 */
function principalFor(session: SessionRecord, meetingId: string): Principal {
  if (session.kind === 'host') {
    const seat = session.role !== null && session.meetingId === meetingId ? session.role : undefined;
    return seat === undefined ? { kind: 'host' } : { kind: 'host', seat };
  }
  // A guest session becomes a participant when it takes a seat, but it carries no user id:
  // that is the one mark that separates a visitor from a signed-in member behind the same seat.
  return {
    kind: 'seat',
    role: session.role ?? '',
    ...(session.userId === null || session.userId === undefined
      ? { guest: true }
      : { userId: session.userId }),
  };
}

function publicUser(user: UserRecord): { id: string; name: string; email: string } {
  return { id: user.id, name: user.name ?? user.email, email: user.email };
}

/** Create the auth feature: endpoints, session cookies and WebSocket gating. */
export function createAuth(options: AuthOptions): Auth {
  const {
    store,
    offeredRoles: readOfferedRoles,
    secureCookies = false,
    now = Date.now,
    log = () => undefined,
    google,
    env = process.env,
    registerAttemptLimit = 10,
    loginIpAttemptLimit = 20,
    loginAccountAttemptLimit = 10,
  } = options;
  const mode: AuthMode = options.mode ?? 'standard';
  const providers: AuthProviders = {
    google: options.providers?.google ?? (mode === 'local' ? false : google !== undefined),
    password: options.providers?.password ?? (options.password === true),
    local: options.providers?.local ?? (mode === 'local'),
  };
  const includeProviders =
    options.mode !== undefined || options.password !== undefined || options.providers !== undefined;
  const providersPayload = includeProviders ? { providers } : {};
  const localOwnerName =
    options.localOwnerName?.trim() ||
    env.KAKI_LOCAL_USER_NAME?.trim() ||
    DEFAULT_LOCAL_OWNER_NAME;
  const signupAllowed = (): boolean => {
    if (typeof options.allowSignup === 'boolean') return options.allowSignup;
    if (typeof options.allowSignup === 'function') return options.allowSignup();
    return env.KAKI_ALLOW_SIGNUP?.trim() !== '0';
  };

  const registerAttempts = createAttemptLimiter({
    limit: registerAttemptLimit,
    windowMs: 60_000,
    now,
  });
  const loginIpAttempts = createAttemptLimiter({
    limit: loginIpAttemptLimit,
    windowMs: 60_000,
    now,
  });
  const loginAccountAttempts = createAttemptLimiter({
    limit: loginAccountAttemptLimit,
    windowMs: 60_000,
    now,
  });

  const sessionEndedHandlers = new Set<(sessionTokenHash: string, reason: SessionEndReason) => void>();
  const userEndedHandlers = new Set<(userId: string) => void>();
  const offeredRoles: () => readonly string[] = readOfferedRoles ?? (() => []);
  let meetingHost: MeetingHostCheck | undefined;

  async function currentSession(request: IncomingMessage): Promise<SessionRecord | undefined> {
    const token = readSessionCookie(request);
    if (token === undefined) return undefined;
    const tokenHash = hashToken(token);
    const session = await store.findSession(tokenHash);
    if (session === undefined) return undefined;
    if (session.expiresAt.getTime() <= now()) {
      await store.deleteSession(tokenHash);
      return undefined;
    }
    return session;
  }

  /** Whether this meeting currently offers the role as a human seat. */
  function seatIsOffered(role: string): boolean {
    return offeredRoles().includes(role);
  }

  /** Whether this exact session still holds the role's seat in its meeting generation. */
  function sessionOwnsSeat(session: SessionRecord, role: string): Promise<boolean> {
    return session.meetingId === null
      ? Promise.resolve(false)
      : store.seatHeldBy({ meetingId: session.meetingId, role, holder: session.tokenHash });
  }

  function notifySessionEnded(tokenHash: string, reason: SessionEndReason): void {
    for (const handler of sessionEndedHandlers) {
      try {
        handler(tokenHash, reason);
      } catch (error) {
        log(`kaki auth: a session-ended handler failed: ${String(error)}`);
      }
    }
  }

  function notifyUserEnded(userId: string): void {
    for (const handler of userEndedHandlers) {
      try {
        handler(userId);
      } catch (error) {
        log(`kaki auth: a user-ended handler failed: ${String(error)}`);
      }
    }
  }

  function sessionRecord(
    token: string,
    kind: SessionKind,
    role: string | null,
    code: string | null,
    meetingId: string | null,
    displayName: string | null = null,
    userId: string | null = null,
  ): SessionRecord {
    return {
      tokenHash: hashToken(token),
      kind,
      role,
      meetingCode: code,
      meetingId,
      displayName,
      userId,
      expiresAt: new Date(now() + SESSION_TTL_MS),
    };
  }

  async function startUserSession(response: ServerResponse, user: UserRecord): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    await store.createSession(
      sessionRecord(token, 'user', null, null, null, user.name ?? user.email, user.id),
    );
    response.setHeader('set-cookie', sessionCookie(token, secureCookies));
  }

  async function enterSeat(
    request: IncomingMessage,
    response: ServerResponse,
    role: string,
    meetingId: string,
  ): Promise<boolean> {
    const existing = await currentSession(request);
    // The meeting this claim was validated against is the one it enters. Every caller re-checks the
    // meeting's generation and phase after this await, so a lifecycle change during the claim is
    // still refused.
    const token = randomBytes(32).toString('base64url');
    // A host taking a seat is still the host; the new session also carries the seat's meeting.
    // A signed-in product user is the host only when they own this meeting or administer its
    // workspace, exactly as every other host check decides it.
    const ownerByAccount =
      existing?.kind === 'user' &&
      existing.userId !== null &&
      existing.userId !== undefined &&
      meetingHost !== undefined &&
      (await meetingHost(meetingId, existing.userId));
    const kind: SessionKind = existing?.kind === 'host' || ownerByAccount ? 'host' : 'participant';
    // The claim transfer, the new session and the old session's retirement are one store step:
    // two simultaneous joins cannot both win, and a failure leaves the old session in charge.
    const claimed = await store.enterSeat({
      meetingId,
      role,
      session: sessionRecord(
        token,
        kind,
        role,
        // A meeting's seat is validated by its own meeting id and claim, never by a rotating code.
        null,
        meetingId,
        existing?.displayName ?? null,
        existing?.userId ?? null,
      ),
      ...(existing === undefined ? {} : { replaces: existing.tokenHash }),
    });
    if (!claimed) return false;

    response.setHeader('set-cookie', sessionCookie(token, secureCookies));
    if (existing !== undefined) notifySessionEnded(existing.tokenHash, 'replaced');
    return true;
  }

  async function handleLogout(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = readSessionCookie(request);
    if (token !== undefined) {
      const tokenHash = hashToken(token);
      await store.releaseSeats({ holder: tokenHash });
      await store.deleteSession(tokenHash);
      notifySessionEnded(tokenHash, 'revoked');
    }
    response.setHeader('set-cookie', clearSessionCookie(secureCookies));
    sendJson(response, 200, { ok: true });
  }

  async function handleLogoutEverywhere(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const session = await currentSession(request);
    if (session !== undefined) {
      if (session.userId === null || session.userId === undefined) {
        // A guest has no account-wide sessions; signing out this one is all there is.
        await store.releaseSeats({ holder: session.tokenHash });
        await store.deleteSession(session.tokenHash);
        notifySessionEnded(session.tokenHash, 'revoked');
      } else {
        const hashes = await store.deleteSessionsForUser(session.userId);
        for (const tokenHash of hashes) notifySessionEnded(tokenHash, 'revoked');
        // A socket authorized by a session that was replaced (an owner's screen kept through taking
        // a seat) is no longer in the sessions table; revoking by account reaches it too.
        notifyUserEnded(session.userId);
      }
    }
    response.setHeader('set-cookie', clearSessionCookie(secureCookies));
    sendJson(response, 200, { ok: true });
  }

  async function handleMe(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = await currentSession(request);
    if (session === undefined) {
      // Signed out is a normal state, not an error: a page can ask who this browser is without
      // earning a scary 401 in every signed-out visitor's console.
      sendJson(response, 200, { authEnabled: true, kind: null, ...providersPayload });
      return;
    }
    // Host and participant sessions taken in a meeting still belong to the signed-in account:
    // the seat is a meeting role, never a downgrade of the account.
    const accountId =
      session.kind === 'user' || session.kind === 'host' || session.kind === 'participant'
        ? session.userId
        : null;
    if (accountId !== null && accountId !== undefined) {
      const user = await store.findUserById(accountId);
      if (user === undefined) {
        sendJson(response, 401, { error: 'Not signed in', authEnabled: true, ...providersPayload });
        return;
      }
      sendJson(response, 200, {
        kind: 'user',
        user: publicUser(user),
        authEnabled: true,
        ...providersPayload,
      });
      return;
    }
    if (session.kind === 'user') {
      sendJson(response, 401, { error: 'Not signed in', authEnabled: true, ...providersPayload });
      return;
    }
    if (session.kind === 'guest') {
      sendJson(response, 200, {
        kind: 'guest',
        name: session.displayName ?? '',
        authEnabled: true,
        ...providersPayload,
      });
      return;
    }
    // A meeting's seat is held by its own meeting id and claim, never by a rotating code.
    if (
      session.kind === 'participant' &&
      (session.role === null || !(await sessionOwnsSeat(session, session.role)))
    ) {
      // The session no longer holds a seat, so it cannot act as one.
      sendJson(response, 401, { error: 'Not signed in', authEnabled: true, ...providersPayload });
      return;
    }
    sendJson(
      response,
      200,
      session.kind === 'host'
        ? { kind: 'host', authEnabled: true, ...providersPayload }
        : { kind: 'participant', role: session.role, authEnabled: true, ...providersPayload },
    );
  }

  function localGuardProblem(request: IncomingMessage): string | undefined {
    if (isCrossSiteRequest(request, env)) {
      return 'This request came from another site, so Kaki refused it. Open Kaki directly and try again.';
    }
    if (!isDirectLoopbackRequest(request)) {
      return 'Local sign-in is only available from this machine.';
    }
    return undefined;
  }

  async function handleLocalSignIn(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const problem = localGuardProblem(request);
    if (problem !== undefined) {
      sendJson(response, 403, { error: problem });
      return;
    }
    const user = await store.ensureLocalOwner({
      email: LOCAL_OWNER_EMAIL,
      name: localOwnerName,
    });
    await startUserSession(response, user);
    sendJson(response, 200, { ok: true, user: publicUser(user) });
  }

  async function handleLocalStart(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const problem = localGuardProblem(request);
    if (problem !== undefined) {
      sendAuthFailure(request, response, 403, problem);
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const next = safeNext(url.searchParams.get('next'));
    const user = await store.ensureLocalOwner({
      email: LOCAL_OWNER_EMAIL,
      name: localOwnerName,
    });
    await startUserSession(response, user);
    response.writeHead(302, { location: next });
    response.end();
  }

  async function handlePasswordRegister(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (isCrossSiteRequest(request, env)) {
      sendJson(response, 403, {
        error: 'This request came from another site, so Kaki refused it. Open Kaki directly and try again.',
      });
      return;
    }
    if (!signupAllowed()) {
      sendJson(response, 403, {
        error: 'Creating new accounts is turned off on this server. Ask an admin for an account.',
      });
      return;
    }
    const ip = clientAddress(request, env);
    if (registerAttempts.isLimited(ip)) {
      sendJson(response, 429, {
        error: 'Too many sign-up attempts. Wait a minute and try again.',
      });
      return;
    }
    registerAttempts.recordAttempt(ip);

    const parsed = await readJsonBody(request, PASSWORD_BODY_MAX_BYTES);
    if (!parsed.ok) {
      sendJson(response, parsed.status, { error: parsed.error });
      return;
    }
    if (!isObject(parsed.value)) {
      sendJson(response, 400, { error: 'Enter your name, email and password.' });
      return;
    }

    const rawName = typeof parsed.value.name === 'string' ? parsed.value.name.trim() : '';
    if (rawName.length < MIN_NAME_LENGTH || rawName.length > MAX_NAME_LENGTH) {
      sendJson(response, 400, { error: 'Enter a name between 1 and 60 characters.' });
      return;
    }
    const rawEmail = typeof parsed.value.email === 'string' ? normalizeEmail(parsed.value.email) : '';
    if (!isValidEmail(rawEmail)) {
      sendJson(response, 400, { error: 'Enter a valid email address.' });
      return;
    }
    const rawPassword = typeof parsed.value.password === 'string' ? parsed.value.password : '';
    if (rawPassword.length < MIN_PASSWORD_LENGTH || rawPassword.length > MAX_PASSWORD_LENGTH) {
      sendJson(response, 400, { error: 'Choose a password between 8 and 128 characters.' });
      return;
    }

    const passwordHash = await hashPassword(rawPassword);
    let user: UserRecord;
    try {
      user = await store.createPasswordUser({
        name: rawName,
        email: rawEmail,
        passwordHash,
      });
    } catch (error) {
      if (error instanceof EmailAlreadyUsedError) {
        sendJson(response, 409, { error: error.message });
        return;
      }
      throw error;
    }

    await startUserSession(response, user);
    sendJson(response, 200, { user: publicUser(user) });
  }

  async function handlePasswordLogin(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (isCrossSiteRequest(request, env)) {
      sendJson(response, 403, {
        error: 'This request came from another site, so Kaki refused it. Open Kaki directly and try again.',
      });
      return;
    }
    const parsed = await readJsonBody(request, PASSWORD_BODY_MAX_BYTES);
    if (!parsed.ok) {
      sendJson(response, parsed.status, { error: parsed.error });
      return;
    }
    if (!isObject(parsed.value)) {
      sendJson(response, 400, { error: 'Enter your email and password.' });
      return;
    }
    const rawEmail = typeof parsed.value.email === 'string' ? normalizeEmail(parsed.value.email) : '';
    const rawPassword = typeof parsed.value.password === 'string' ? parsed.value.password : '';
    if (rawEmail === '' || rawPassword === '') {
      sendJson(response, 400, { error: 'Enter your email and password.' });
      return;
    }

    const ip = clientAddress(request, env);
    const accountKey = `${ip}\u0000${rawEmail}`;
    if (loginIpAttempts.isLimited(ip) || loginAccountAttempts.isLimited(accountKey)) {
      sendJson(response, 429, {
        error: 'Too many sign-in attempts. Wait a minute and try again.',
      });
      return;
    }
    // Reserve both budgets synchronously, before the account lookup or password hashing can
    // await: a check-then-record race would let arbitrarily many concurrent guesses through
    // before any failure was counted. The reservation is spent whether the guess turns out
    // wrong or right; a success releases it again below, without forgiving earlier failures.
    loginIpAttempts.recordAttempt(ip);
    loginAccountAttempts.recordAttempt(accountKey);

    const user = isValidEmail(rawEmail) ? await store.findUserByEmail(rawEmail) : undefined;
    if (
      user === undefined ||
      user.passwordHash === null ||
      rawPassword.length > MAX_PASSWORD_LENGTH
    ) {
      const dummyHash = await getDummyPasswordHash();
      await verifyPassword('kaki-wrong-password-placeholder', dummyHash);
      sendJson(response, 401, { error: WRONG_CREDENTIALS_MESSAGE });
      return;
    }

    const matched = await verifyPassword(rawPassword, user.passwordHash);
    if (!matched) {
      sendJson(response, 401, { error: WRONG_CREDENTIALS_MESSAGE });
      return;
    }

    loginIpAttempts.release(ip);
    loginAccountAttempts.clear(accountKey);
    await startUserSession(response, user);
    sendJson(response, 200, { user: publicUser(user) });
  }

  /**
   * The one principal resolution shared by HTTP and WebSocket upgrades. A phone belongs to one
   * meeting, not merely to a code, so a fixed code cannot carry it into the next meeting.
   */
  async function resolveRequest(
    request: IncomingMessage,
    expectedMeetingId?: string,
  ): Promise<
    | { ok: true; session: SessionRecord; principal: Principal }
    | { ok: false; ended: boolean }
  > {
    const session = await currentSession(request);
    if (session === undefined) return { ok: false, ended: false };

    if (session.kind === 'user') {
      const userId = session.userId ?? null;
      const user = userId === null ? undefined : await store.findUserById(userId);
      if (user === undefined || userId === null) return { ok: false, ended: false };
      const name = user.name ?? user.email;
      // A real meeting's host is its owner or a workspace admin, never merely a signed-in visitor.
      if (
        expectedMeetingId !== undefined &&
        meetingHost !== undefined &&
        (await meetingHost(expectedMeetingId, userId))
      ) {
        return { ok: true, session, principal: { kind: 'host', userId, name } };
      }
      return { ok: true, session, principal: { kind: 'user', userId, name } };
    }

    if (session.kind === 'guest') {
      // A guest belongs to exactly one meeting; its cookie is useless on any other.
      if (expectedMeetingId !== undefined && session.meetingId !== expectedMeetingId) {
        return { ok: false, ended: false };
      }
      return {
        ok: true,
        session,
        principal: {
          kind: 'guest',
          meetingId: session.meetingId ?? '',
          name: session.displayName ?? '',
          guestId: session.tokenHash,
        },
      };
    }

    if (session.kind === 'host' && expectedMeetingId !== undefined) {
      // A real meeting's host session carries the product user's id, and its ownership is
      // re-checked on every request so a host session taken in one meeting can never act as the
      // host of another.
      if (
        session.userId === null ||
        session.userId === undefined ||
        meetingHost === undefined ||
        !(await meetingHost(expectedMeetingId, session.userId))
      ) {
        return { ok: false, ended: false };
      }
    }

    // A meeting's seat is held by its own meeting id and claim, never by a rotating code.
    const meetingId = expectedMeetingId ?? session.meetingId ?? '';
    if (session.kind === 'participant' && session.meetingId !== meetingId) {
      return { ok: false, ended: true };
    }
    let principal = principalFor(session, meetingId);
    if (principal.kind === 'host' && session.userId !== null && session.userId !== undefined) {
      principal = {
        ...principal,
        userId: session.userId,
        ...(session.displayName === null || session.displayName === undefined
          ? {}
          : { name: session.displayName }),
      };
    } else if (principal.kind === 'seat') {
      principal = {
        ...principal,
        ...(session.userId === null || session.userId === undefined ? {} : { userId: session.userId }),
        ...(session.displayName === null || session.displayName === undefined
          ? {}
          : { name: session.displayName }),
      };
    }
    if (principal.kind === 'seat') {
      // A session that no longer owns its claim is not a seat, whatever role it recorded.
      if (!(await sessionOwnsSeat(session, principal.role))) return { ok: false, ended: false };
    } else if (principal.kind === 'host' && principal.seat !== undefined) {
      // A host keeps every host power, but the seat view belongs only to its current claim owner.
      // Losing the claim (a closed meeting rotates it away) must not also lose the account: the
      // signed-in person still needs their workspace, not just this meeting's host powers.
      if (!(await sessionOwnsSeat(session, principal.seat))) {
        principal = {
          kind: 'host',
          ...(session.userId === null || session.userId === undefined
            ? {}
            : { userId: session.userId }),
          ...(session.displayName === null || session.displayName === undefined
            ? {}
            : { name: session.displayName }),
        };
      }
    }
    return { ok: true, session, principal };
  }

  log(`kaki auth: enabled (${mode})`);

  return {
    mode,
    providers,
    store,
    secureCookies,
    enterSeat,

    bindMeetingHost(handler) {
      meetingHost = handler;
    },

    async createGuestSession(meetingId, name) {
      const token = randomBytes(32).toString('base64url');
      await store.createSession(
        sessionRecord(token, 'guest', null, null, meetingId, name, null),
      );
      return sessionCookie(token, secureCookies);
    },

    async releaseMeeting(meetingId) {
      await store.releaseSeats({ meetingId });
    },

    onSessionEnded(handler) {
      sessionEndedHandlers.add(handler);
      return () => {
        sessionEndedHandlers.delete(handler);
      };
    },

    onUserEnded(handler) {
      userEndedHandlers.add(handler);
      return () => {
        userEndedHandlers.delete(handler);
      };
    },

    closeSockets(tokenHash) {
      notifySessionEnded(tokenHash, 'revoked');
    },

    closeUserSockets(userId) {
      notifyUserEnded(userId);
    },

    async resolvePrincipal(request, meetingId) {
      const resolved = await resolveRequest(request, meetingId);
      return resolved.ok ? resolved.principal : undefined;
    },

    async handleHttp(request, response) {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;

      if (request.method === 'POST' && path === '/api/auth/logout') {
        await handleLogout(request, response);
        return true;
      }
      if (request.method === 'POST' && path === '/api/auth/logout-all') {
        await handleLogoutEverywhere(request, response);
        return true;
      }
      if (request.method === 'GET' && path === '/api/auth/me') {
        await handleMe(request, response);
        return true;
      }
      if (providers.local) {
        if (request.method === 'POST' && path === '/api/auth/local') {
          await handleLocalSignIn(request, response);
          return true;
        }
        if (request.method === 'GET' && path === '/api/auth/local/start') {
          await handleLocalStart(request, response);
          return true;
        }
      }
      if (providers.password) {
        if (request.method === 'POST' && path === '/api/auth/password/register') {
          await handlePasswordRegister(request, response);
          return true;
        }
        if (request.method === 'POST' && path === '/api/auth/password/login') {
          await handlePasswordLogin(request, response);
          return true;
        }
      }
      if (
        request.method === 'GET' &&
        (path === '/api/auth/google/start' || path === '/api/auth/google/callback')
      ) {
        if (google === undefined) {
          sendAuthFailure(request, response, 503, GOOGLE_NOT_SET_UP_MESSAGE);
        } else {
          await google.handleHttp(request, response);
        }
        return true;
      }
      return false;
    },

    async authorize(request, audience, meetingId, authorizeOptions = {}) {
      const resolved = await resolveRequest(request, meetingId);
      if (!resolved.ok) {
        return { ok: false, message: resolved.ended ? MEETING_ENDED_MESSAGE : 'Sign in required' };
      }
      const { session, principal } = resolved;
      const participant = session.kind === 'participant';
      const sessionTokenHash = session.tokenHash;
      // Any signed-in person may follow the read-only lifecycle of their own meeting.
      if (audience.kind === 'lifecycle') {
        if (
          meetingId === undefined &&
          (session.kind === 'user' || session.kind === 'guest')
        ) {
          return { ok: false, message: 'Sign in required' };
        }
        // Only someone who belongs to this meeting may follow it: the host, a seat holder, or a
        // guest whose session was created for this meeting. A signed-in person with no seat here
        // (a plain `user` principal) must not observe meetings they have nothing to do with.
        if (principal.kind === 'user') {
          return { ok: false, message: 'Join this meeting to follow it' };
        }
        return { ok: true, participant, principal, sessionTokenHash };
      }
      if (audience.kind === 'screen') {
        // The shared screen is the owner's: it carries every seat's private facts and unfinished
        // drafts. A participant follows the meeting through their own projection instead. A real
        // meeting's host is its owner or a workspace admin (a `user` session resolved to `host`).
        if (principal.kind !== 'host') {
          return { ok: false, message: 'Only the meeting owner can follow the shared screen' };
        }
        // An owner who also holds a seat reads that seat's private Wingman notes on this screen.
        return {
          ok: true,
          participant,
          principal,
          sessionTokenHash,
          ...(principal.seat === undefined ? {} : { seat: principal.seat }),
        };
      }
      if (audience.kind === 'participant') {
        // A participant projection is bound to one seat; the hub redacts every other seat's work.
        if (principal.kind === 'seat') {
          return { ok: true, participant, principal, sessionTokenHash, seat: principal.role };
        }
        if (principal.kind === 'host' && principal.seat !== undefined) {
          return { ok: true, participant, principal, sessionTokenHash, seat: principal.seat };
        }
        return { ok: false, message: 'Join this meeting with a role first' };
      }
      // A participant holds their seat; a host may also hold the seat they took, without losing host powers.
      const role = audience.kind === 'role' ? audience.role : undefined;
      const holdsSeat =
        role !== undefined &&
        (authorizeOptions.anyOfferedSeat === true || seatIsOffered(role)) &&
        ((principal.kind === 'seat' && principal.role === role) ||
          (principal.kind === 'host' && principal.seat === role));
      if (!holdsSeat) {
        return { ok: false, message: 'Join this meeting with that role first' };
      }
      return { ok: true, participant, principal, sessionTokenHash };
    },

    async close() {
      sessionEndedHandlers.clear();
      userEndedHandlers.clear();
      registerAttempts.clearAll();
      loginIpAttempts.clearAll();
      loginAccountAttempts.clearAll();
      await store.close();
    },
  };
}

/** Warn once at startup when the removed password host settings are still present. */
export function warnDeprecatedHostSettings(
  env: NodeJS.ProcessEnv,
  log: (message: string) => void = (message) => console.log(message),
): void {
  if (env.KAKI_HOST_EMAIL === undefined && env.KAKI_HOST_PASSWORD === undefined) return;
  log(
    'kaki auth: KAKI_HOST_EMAIL / KAKI_HOST_PASSWORD are no longer used (password sign-in was removed); delete them from .env',
  );
}

/** Session cookies need `Secure` whenever the public site is served over https. */
export function secureCookiesFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return publicUrlIsHttps(env);
}

/**
 * Resolve `KAKI_AUTH` from environment variables. Unset defaults to `'local'` so local development
 * gets a working owner account without OAuth setup; `'0'` turns auth off; `'1'` turns team auth on.
 */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): ConfiguredAuthMode {
  const raw = env.KAKI_AUTH?.trim();
  if (raw === undefined || raw === '' || raw === 'local') return 'local';
  if (raw === '1') return 'standard';
  if (raw === '0') return 'off';
  throw new Error(`kaki auth: invalid KAKI_AUTH="${raw}": expected "1", "local", or "0".`);
}

/** Build the auth feature from environment variables (`KAKI_AUTH=local` or `KAKI_AUTH=1`). */
export async function createAuthFromEnv({
  env = process.env,
  now = Date.now,
  store: injectedStore,
}: {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  store?: AuthStore;
} = {}): Promise<Auth> {
  const mode = resolveAuthMode(env);
  if (mode === 'off') {
    throw new Error('kaki auth: KAKI_AUTH=0 turns sign-in off; createAuthFromEnv cannot run.');
  }

  if (mode === 'local') {
    const ownerName = env.KAKI_LOCAL_USER_NAME?.trim() || DEFAULT_LOCAL_OWNER_NAME;
    const connectionString = env.POSTGRES_URL?.trim();
    if (injectedStore !== undefined) {
      await injectedStore.ensureLocalOwner({ email: LOCAL_OWNER_EMAIL, name: ownerName });
      return createAuth({
        store: injectedStore,
        mode: 'local',
        password: false,
        localOwnerName: ownerName,
        secureCookies: false,
        now,
        env,
      });
    }
    if (connectionString === undefined || connectionString === '') {
      const store = createMemoryAuthStore(now);
      await store.ensureLocalOwner({ email: LOCAL_OWNER_EMAIL, name: ownerName });
      return createAuth({
        store,
        mode: 'local',
        password: false,
        localOwnerName: ownerName,
        secureCookies: false,
        now,
        env,
      });
    }
    const pool = new Pool({ connectionString });
    pool.on('error', (error) => console.error('kaki auth: database error', error));
    try {
      await ensureAuthSchema(pool);
      const store = createPostgresAuthStore(pool);
      await store.ensureLocalOwner({ email: LOCAL_OWNER_EMAIL, name: ownerName });
      return createAuth({
        store,
        mode: 'local',
        password: false,
        localOwnerName: ownerName,
        secureCookies: false,
        now,
        env,
      });
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
  }

  // Standard multi-user auth (`KAKI_AUTH=1`)
  const connectionString = env.POSTGRES_URL?.trim();
  if (injectedStore === undefined && (connectionString === undefined || connectionString === '')) {
    throw new Error(
      'kaki auth: KAKI_AUTH=1 needs POSTGRES_URL set to the Postgres connection string.',
    );
  }
  const serviceToken = env.KAKI_SERVICE_TOKEN?.trim();
  if (serviceToken === undefined || serviceToken === '') {
    throw new Error(
      'kaki auth: KAKI_AUTH=1 needs KAKI_SERVICE_TOKEN (the same value for the server and npm run npc), or the AI colleagues cannot open the meeting.',
    );
  }
  validateGoogleEnv(env);
  const passwordEnabled = env.KAKI_PASSWORD_AUTH?.trim() !== '0';
  const hasGoogleCreds = Boolean(env.KAKI_GOOGLE_CLIENT_ID?.trim()) && Boolean(env.KAKI_GOOGLE_CLIENT_SECRET?.trim());
  if (!hasGoogleCreds && !passwordEnabled) {
    throw new Error(
      'kaki auth: KAKI_AUTH=1 has no sign-in method enabled. Keep password sign-in on or set KAKI_GOOGLE_CLIENT_ID and KAKI_GOOGLE_CLIENT_SECRET.',
    );
  }

  if (injectedStore !== undefined) {
    const secureCookies = secureCookiesFromEnv(env);
    const google = createGoogleFromEnv(env, { store: injectedStore, secureCookies, now });
    return createAuth({
      store: injectedStore,
      mode: 'standard',
      password: passwordEnabled,
      secureCookies,
      now,
      env,
      ...(google === undefined ? {} : { google }),
    });
  }

  const pool = new Pool({ connectionString });
  // An idle connection dying (database restart) must not crash the server.
  pool.on('error', (error) => console.error('kaki auth: database error', error));
  try {
    await ensureAuthSchema(pool);
    const store = createPostgresAuthStore(pool);
    const secureCookies = secureCookiesFromEnv(env);
    const google = createGoogleFromEnv(env, { store, secureCookies, now });
    if (google === undefined) {
      console.log(
        'kaki auth: Google sign-in is off (email and password sign-in is active). Set KAKI_GOOGLE_CLIENT_ID and KAKI_GOOGLE_CLIENT_SECRET to enable Google sign-in too.',
      );
    }
    return createAuth({
      store,
      mode: 'standard',
      password: passwordEnabled,
      secureCookies,
      now,
      env,
      ...(google === undefined ? {} : { google }),
    });
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

/** Reject half-configured Google OAuth variables loudly so typos never go unnoticed. */
function validateGoogleEnv(env: NodeJS.ProcessEnv): void {
  const hasId = Boolean(env.KAKI_GOOGLE_CLIENT_ID?.trim());
  const hasSecret = Boolean(env.KAKI_GOOGLE_CLIENT_SECRET?.trim());
  if (hasId !== hasSecret) {
    throw new Error(
      'kaki auth: KAKI_GOOGLE_CLIENT_ID and KAKI_GOOGLE_CLIENT_SECRET must both be set to enable Google sign-in, or both omitted.',
    );
  }
}

/** Build the Google flow when both OAuth credentials are present. */
function createGoogleFromEnv(
  env: NodeJS.ProcessEnv,
  deps: { store: AuthStore; secureCookies: boolean; now: () => number },
): GoogleSignIn | undefined {
  const clientId = env.KAKI_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.KAKI_GOOGLE_CLIENT_SECRET?.trim();
  if (clientId === undefined || clientId === '' || clientSecret === undefined || clientSecret === '') {
    return undefined;
  }
  const port = env.PORT?.trim() || '3001';
  const publicUrl = env.KAKI_PUBLIC_URL?.trim() || `http://localhost:${port}`;
  return createGoogleSignIn({
    store: deps.store,
    clientId,
    clientSecret,
    publicUrl,
    secureCookies: deps.secureCookies,
    now: deps.now,
  });
}
