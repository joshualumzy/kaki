import type { MeetingEnded } from '@kaki/shared';
import { DID_NOT_WORK, plainServerText, SERVER_TROUBLE } from '../net/plainFailure';

/** Who a signed-in session says this browser belongs to. */
export interface MeUser {
  id: string;
  name: string;
  email: string;
}

/** Sign-in methods advertised by the server on GET /api/auth/me. */
export interface AuthProviders {
  google: boolean;
  password: boolean;
  local: boolean;
}

/** What GET /api/auth/me says about this browser's cookie. */
export type Me =
  | { authEnabled: false }
  | { authEnabled: true; kind: 'user'; user: MeUser; providers?: AuthProviders }
  | { authEnabled: true; kind: 'host' | 'participant'; role?: string; providers?: AuthProviders }
  | { authEnabled: true; kind: 'guest'; name: string; providers?: AuthProviders }
  | ({
      authEnabled: true;
      kind: null;
      reason?: string;
      providers?: AuthProviders;
    } & Partial<MeetingEnded>);

function meUser(value: unknown): MeUser | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.email !== 'string'
  ) {
    return undefined;
  }
  return { id: record.id, name: record.name, email: record.email };
}

function meProviders(value: unknown): AuthProviders | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.google !== 'boolean' ||
    typeof record.password !== 'boolean' ||
    typeof record.local !== 'boolean'
  ) {
    return undefined;
  }
  return {
    google: record.google,
    password: record.password,
    local: record.local,
  };
}

function authErrorMessage(status: number, body: Record<string, unknown> | null): string {
  const plain = plainServerText(body?.error);
  if (plain !== undefined) return plain;
  return status === 0 || status >= 500 ? SERVER_TROUBLE : DID_NOT_WORK;
}

/** Ask the server who this cookie belongs to, and whether auth is on at all. */
export async function fetchMe(signal?: AbortSignal): Promise<Me> {
  const response = await fetch('/api/auth/me', signal === undefined ? undefined : { signal });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;

  if (body?.authEnabled === false) return { authEnabled: false };
  if (body?.authEnabled === true) {
    const providers = meProviders(body.providers);
    const providersField = providers === undefined ? {} : { providers };
    if (response.ok) {
      if (body.kind === 'user') {
        const user = meUser(body.user);
        if (user === undefined) {
          throw new Error(`Could not read the signed-in user (${response.status}).`);
        }
        return { authEnabled: true, kind: 'user', user, ...providersField };
      }
      if (body.kind === 'host') return { authEnabled: true, kind: 'host', ...providersField };
      if (body.kind === 'guest') {
        return {
          authEnabled: true,
          kind: 'guest',
          name: typeof body.name === 'string' ? body.name : '',
          ...providersField,
        };
      }
      if (body.kind === 'participant') {
        return typeof body.role === 'string'
          ? { authEnabled: true, kind: 'participant', role: body.role, ...providersField }
          : { authEnabled: true, kind: 'participant', ...providersField };
      }
    }
    return {
      authEnabled: true,
      kind: null,
      ...(typeof body.error === 'string' ? { reason: body.error } : {}),
      ...(body.ended === true ? { ended: true as const } : {}),
      ...providersField,
    };
  }

  throw new Error(`Could not read the sign-in state (${response.status}).`);
}

/** Sign in on loopback as the local single-user owner (`POST /api/auth/local`). */
export async function signInLocal(signal?: AbortSignal): Promise<MeUser> {
  let response: Response;
  try {
    response = await fetch('/api/auth/local', {
      method: 'POST',
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    throw new Error(SERVER_TROUBLE);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new Error(authErrorMessage(response.status, body));
  }
  const user = meUser(body?.user);
  if (user === undefined) {
    throw new Error(SERVER_TROUBLE);
  }
  return user;
}

/** Sign in with email and password (`POST /api/auth/password/login`). */
export async function loginWithPassword(input: {
  email: string;
  password: string;
}): Promise<MeUser> {
  let response: Response;
  try {
    response = await fetch('/api/auth/password/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(SERVER_TROUBLE);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new Error(authErrorMessage(response.status, body));
  }
  const user = meUser(body?.user);
  if (user === undefined) {
    throw new Error(SERVER_TROUBLE);
  }
  return user;
}

/** Create a new self-hosted account with name, email and password (`POST /api/auth/password/register`). */
export async function registerWithPassword(input: {
  name: string;
  email: string;
  password: string;
}): Promise<MeUser> {
  let response: Response;
  try {
    response = await fetch('/api/auth/password/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error(SERVER_TROUBLE);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new Error(authErrorMessage(response.status, body));
  }
  const user = meUser(body?.user);
  if (user === undefined) {
    throw new Error(SERVER_TROUBLE);
  }
  return user;
}
