import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIPv4 } from 'node:net';

/**
 * The one access vocabulary shared by HTTP routes and WebSocket audiences. Every route names one
 * of these before any handler runs; nothing else may decide who a request is.
 */
type Access =
  | 'public'
  | 'user'
  | 'session'
  | 'session-or-practice'
  | 'host'
  | 'host-or-practice'
  | 'seat'
  | 'service'
  | 'loopback'
  | 'dev';

/** The access levels a route may declare, as setup and tests enumerate them. */
export const ACCESS_LEVELS: readonly Access[] = [
  'public',
  'user',
  'session',
  'session-or-practice',
  'host',
  'host-or-practice',
  'seat',
  'service',
  'loopback',
  'dev',
];

/** Who a request belongs to, once the access layer has resolved it. */
export type Principal =
  | { kind: 'anonymous' }
  /** A host may also hold a seat they took; they keep every host power either way. */
  | { kind: 'host'; seat?: string; userId?: string; name?: string }
  /** A seat holder; `guest` marks a visitor with no signed-in account behind the seat. */
  | { kind: 'seat'; role: string; guest?: boolean; userId?: string; name?: string }
  /** A signed-in product user; only a meeting's owner or workspace admin becomes its host. */
  | { kind: 'user'; userId: string; name: string }
  /** A visitor bound to exactly one meeting; never a member of its workspace. */
  | { kind: 'guest'; meetingId: string; name: string; guestId?: string }
  /**
   * The one visitor in a practice meeting, holding nothing but the right to start that meeting.
   * It ends with the practice meeting and never opens setup, tools, owner routes or a real meeting.
   */
  | { kind: 'practice' }
  | { kind: 'service' };

/**
 * The account behind a request, if the person is signed in. Taking a meeting seat rewrites the
 * session to host or seat, but it is still the same account and keeps every account power.
 */
export function accountUserId(principal: Principal): string | undefined {
  return principal.kind === 'user' || principal.kind === 'host' || principal.kind === 'seat'
    ? principal.userId
    : undefined;
}

/** One HTTP route declaration: the method, path pattern and mandatory access level. */
export interface Route {
  method: string;
  /** Exact path, or a path with `:name` segments such as `/api/calendar/:id`. */
  path: string;
  access: Access;
}

interface RouteMatch<T extends Route> {
  route: T;
  params: Record<string, string>;
}

interface AccessContext {
  authEnabled: boolean;
  /** True when the server runs in loopback local-owner mode (`KAKI_AUTH=local`). */
  localAuth?: boolean;
  devRoutes: boolean;
  /** True when a service token is configured, so service routes must present it in every mode. */
  serviceTokenConfigured: boolean;
  /** True when the request came from this machine (not a phone). */
  loopback: boolean;
  /** True when a proxy forwarded the request (it adds X-Forwarded-For), so the peer is not the caller. */
  proxied: boolean;
  /** The raw request target, before URL normalisation, for the dev-route dot-segment guard. */
  rawPath: string;
}

interface AccessProblem {
  status: number;
  error: string;
  /**
   * True only when the refusal means the caller has no session to act with, so the app may send
   * them to sign in. A signed-in caller refused a permission is false, and must see the refusal.
   */
  signInEnded?: boolean;
}

function matchPath(pattern: string, pathname: string): Record<string, string> | undefined {
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  if (patternParts.length !== pathParts.length) return undefined;

  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index] ?? '';
    const actual = pathParts[index] ?? '';
    if (expected.startsWith(':')) {
      if (actual === '') return undefined;
      try {
        params[expected.slice(1)] = decodeURIComponent(actual);
      } catch {
        return undefined;
      }
      continue;
    }
    if (expected !== actual) return undefined;
  }
  return params;
}

/** Find the one route that owns this method and path; anything else is a 404. */
export function matchRoute<T extends Route>(
  routes: readonly T[],
  method: string,
  pathname: string,
): RouteMatch<T> | undefined {
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, pathname);
    if (params !== undefined) return { route, params };
  }
  return undefined;
}

/**
 * The one access check. It runs before any handler and returns the refusal to send, if any.
 * With auth off every route behaves as the trusted demo always did, except a service-only route
 * (which always needs the runner's token when one is configured) and the dev routes.
 */
export function accessProblem(
  route: Route,
  principal: Principal,
  context: AccessContext,
): AccessProblem | undefined {
  switch (route.access) {
    case 'public':
      return undefined;

    case 'dev': {
      // The local dev routes answer only under one meeting's own prefix, so a dev tool names
      // exactly which meeting it is poking.
      const prefixedDev = /^\/api\/meetings\/[^/?#]+\/dev\//.test(context.rawPath);
      if (!context.devRoutes || !context.loopback || context.proxied || !prefixedDev) {
        return { status: 404, error: 'Not found' };
      }
      if (context.authEnabled && !context.localAuth) return { status: 404, error: 'Not found' };
      return undefined;
    }

    case 'service':
      // A configured service token always gates its routes, whether user sign-in is on or off.
      if (context.serviceTokenConfigured || (context.authEnabled && !context.localAuth)) {
        return principal.kind === 'service'
          ? undefined
          : { status: 401, error: 'Service sign-in required.', signInEnded: false };
      }
      // With no credentials configured, only the machine running Kaki may act as the runner.
      return context.loopback && !context.proxied
        ? undefined
        : { status: 401, error: 'Service sign-in required.', signInEnded: false };

    case 'loopback':
      // The VM's own idle checker: nothing arriving through the public proxy may read it, even if
      // the proxy is later widened to forward this path.
      return context.loopback && !context.proxied ? undefined : { status: 404, error: 'Not found' };

    case 'user':
      if (!context.authEnabled) return undefined;
      // Taking a meeting seat must never cost a signed-in person their account.
      if (accountUserId(principal) !== undefined) return undefined;
      return {
        status: principal.kind === 'anonymous' ? 401 : 403,
        error: 'Sign in to do that.',
        signInEnded: principal.kind === 'anonymous',
      };

    case 'session':
      if (!context.authEnabled) return undefined;
      if (principal.kind === 'host' || principal.kind === 'seat') return undefined;
      return {
        status: 401,
        error: 'Sign in required.',
        signInEnded: principal.kind === 'anonymous',
      };

    case 'session-or-practice':
      // The sample workspace's Mattermost opener is a meeting read a practice visitor may make
      // for their own meeting; its handler still refuses every workspace but the sample one.
      if (!context.authEnabled) return undefined;
      if (principal.kind === 'host' || principal.kind === 'seat' || principal.kind === 'practice') {
        return undefined;
      }
      return {
        status: 401,
        error: 'Sign in required.',
        signInEnded: principal.kind === 'anonymous',
      };

    case 'host':
      if (!context.authEnabled) return undefined;
      if (principal.kind === 'host') return undefined;
      return {
        status: principal.kind === 'anonymous' ? 401 : 403,
        error: 'Only the meeting owner can do that.',
        signInEnded: principal.kind === 'anonymous',
      };

    case 'host-or-practice':
      // Start: the owner starts their meeting; a practice visitor starts only theirs. The handler
      // re-checks that this is still the practice meeting the capability was granted for.
      if (!context.authEnabled) return undefined;
      if (principal.kind === 'host' || principal.kind === 'practice') return undefined;
      return {
        status: principal.kind === 'anonymous' ? 401 : 403,
        error: 'Only the meeting owner can start this meeting.',
        signInEnded: principal.kind === 'anonymous',
      };

    case 'seat':
      if (!context.authEnabled) return undefined;
      if (principal.kind === 'seat') return undefined;
      return {
        status: principal.kind === 'anonymous' ? 401 : 403,
        error: 'Join this meeting with a seat first.',
        signInEnded: principal.kind === 'anonymous',
      };
  }
}

function headerText(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = raw?.trim();
  return text === undefined || text === '' ? undefined : text;
}

/** The host browsers use for this site, from KAKI_PUBLIC_URL; undefined when it is unset or invalid. */
function configuredHost(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.KAKI_PUBLIC_URL?.trim();
  if (raw === undefined || raw === '') return undefined;
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Whether the browser's fetch metadata says this request came from another site. A non-browser
 * client sends neither header, so it is not refused; it also cannot carry a person's cookie by
 * accident. When Sec-Fetch-Site is absent, compare the Origin host with KAKI_PUBLIC_URL, or with
 * the Host this request arrived on when no public URL is configured.
 */
export function isCrossSiteRequest(
  request: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const fetchSite = headerText(request.headers['sec-fetch-site']);
  if (fetchSite !== undefined) {
    const site = fetchSite.toLowerCase();
    return site !== 'same-origin' && site !== 'none';
  }
  const origin = headerText(request.headers.origin);
  if (origin === undefined) return false;
  const expected = configuredHost(env) ?? headerText(request.headers.host)?.toLowerCase();
  if (expected === undefined) return true;
  try {
    return new URL(origin).host.toLowerCase() !== expected;
  } catch {
    return true;
  }
}

/**
 * The CSRF guard for sign-in mode: a state-changing request, or the Mattermost demo sign-in (a
 * GET that sets shared cookies), must come from this site. Reads stay open because the Google
 * OAuth callback is a cross-site top-level GET that must still work.
 */
export function crossSiteProblem(
  request: IncomingMessage,
  route: Pick<Route, 'method' | 'path'>,
  authEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): AccessProblem | undefined {
  if (!authEnabled) return undefined;
  const method = route.method.toUpperCase();
  const stateChanging = method !== 'GET' && method !== 'HEAD';
  const mattermostOpen = method === 'GET' && route.path === '/api/mattermost/open';
  if (!stateChanging && !mattermostOpen) return undefined;
  if (!isCrossSiteRequest(request, env)) return undefined;
  return {
    status: 403,
    error: 'This request came from another site, so Kaki refused it. Open Kaki directly and try again.',
  };
}

/** The service token a runner presented, from the Authorization header only. Never the URL. */
export function bearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const value = header.slice('Bearer '.length).trim();
  return value === '' ? undefined : value;
}

/** Compare two secrets without leaking their length or content through timing. */
export function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (presented === undefined || expected === '') return false;
  const given = Buffer.from(presented);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const MAX_ADDRESS_LENGTH = 200;

/**
 * The client's address for rate limiting. Behind the cloud proxy every request arrives from
 * 127.0.0.1, so when KAKI_TRUST_PROXY=1 and the direct peer is loopback, take the right-most
 * address in X-Forwarded-For that is not itself a trusted (loopback) proxy. A client can append
 * to the header, so the left-most value is never trusted.
 */
export function clientAddress(
  request: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const peer = request.socket.remoteAddress;
  if (env.KAKI_TRUST_PROXY === '1' && isLoopbackAddress(peer)) {
    const header = request.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    const chain = (raw ?? '')
      .split(',')
      .map((address) => address.trim())
      .filter((address) => address !== '');
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const address = chain[index]!;
      if (!isLoopbackHost(address)) return address.slice(0, MAX_ADDRESS_LENGTH);
    }
  }
  return peer ?? 'unknown';
}

/** Whether a host or IP literal names this machine only. */
function isLoopbackHost(host: string): boolean {
  const raw = host.trim().toLowerCase();
  const value = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (value === 'localhost' || value === '::1') return true;
  if (value.startsWith('127.')) return isIPv4(value);
  if (value.startsWith('::ffff:127.')) return isIPv4(value.slice('::ffff:'.length));
  return false;
}

/** Extract the hostname from an HTTP `Host` header (`host` or `host:port`), or undefined when malformed. */
function parseHostHeaderHostname(raw: string): string | undefined {
  const value = raw.trim();
  if (value === '' || /[\s/@\\?#]/.test(value)) return undefined;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) return undefined;
    const rest = value.slice(close + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return undefined;
    return value.slice(0, close + 1).toLowerCase();
  }
  const colon = value.indexOf(':');
  if (colon === -1) return value.toLowerCase();
  const port = value.slice(colon + 1);
  if (!/^\d+$/.test(port)) return undefined;
  return value.slice(0, colon).toLowerCase();
}

/** Whether a socket's remote address is this machine. */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address !== undefined && isLoopbackHost(address);
}

/**
 * Whether an HTTP or WebSocket request arrived from this machine with a loopback `Host` header and
 * without a non-loopback forwarded hop. Used for local-owner sign-in, dev routes, and tokenless
 * local runner sockets.
 */
export function isDirectLoopbackRequest(request: IncomingMessage): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false;

  const hostHeader = request.headers.host;
  if (hostHeader !== undefined) {
    if (Array.isArray(hostHeader) && hostHeader.length !== 1) return false;
    const rawHost = Array.isArray(hostHeader) ? (hostHeader[0] ?? '') : hostHeader;
    const hostname = parseHostHeaderHostname(rawHost);
    if (hostname === undefined || !isLoopbackHost(hostname)) return false;
  }

  const forwardedHost = request.headers['x-forwarded-host'];
  if (forwardedHost !== undefined) {
    const rawForwardedHost = Array.isArray(forwardedHost) ? forwardedHost.join(',') : forwardedHost;
    const hostHops = rawForwardedHost
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (
      hostHops.length === 0 ||
      !hostHops.every((hop) => {
        const hostname = parseHostHeaderHostname(hop);
        return hostname !== undefined && isLoopbackHost(hostname);
      })
    ) {
      return false;
    }
  }

  const forwarded = request.headers['x-forwarded-for'];
  if (forwarded === undefined) return true;
  const raw = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  const hops = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return hops.length > 0 && hops.every((hop) => isLoopbackHost(hop));
}

/** Whether the configured public URL uses https and so needs Secure cookies. */
export function publicUrlIsHttps(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KAKI_PUBLIC_URL ?? '').trim().toLowerCase().startsWith('https://');
}

/**
 * Whether this server is reachable by other machines: a non-loopback bind, or a loopback bind
 * published through a proxy at a public KAKI_PUBLIC_URL.
 */
function servesPublicly(host: string, env: NodeJS.ProcessEnv): boolean {
  if (!isLoopbackHost(host)) return true;
  const raw = env.KAKI_PUBLIC_URL?.trim();
  if (raw === undefined || raw === '') return false;
  try {
    return !isLoopbackHost(new URL(raw).hostname);
  } catch {
    return true;
  }
}

/**
 * Refuse a deployment whose https sign-in would redirect to an http Mattermost: Secure cookies
 * cannot authenticate that hop. A public base is accepted only when it is https, or can be derived
 * from an https MATTERMOST_URL; KAKI_ALLOW_OPEN=1 is the explicit trusted-demo escape hatch.
 */
export function assertSafeMattermost(
  authEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!authEnabled || !publicUrlIsHttps(env) || env.KAKI_ALLOW_OPEN === '1') return;
  const internal = env.MATTERMOST_URL?.trim();
  if (internal === undefined || internal === '') return;

  const explicit = env.MATTERMOST_PUBLIC_URL?.trim();
  if (explicit !== undefined && explicit !== '') {
    let publicUrl: URL;
    try {
      publicUrl = new URL(explicit);
    } catch {
      throw new Error(
        `kaki server: MATTERMOST_PUBLIC_URL "${explicit}" is not a valid URL. ` +
          'Set it to the https:// address browsers use for Mattermost, or KAKI_ALLOW_OPEN=1 to allow this trusted demo.',
      );
    }
    if (publicUrl.protocol === 'https:') return;
    throw new Error(
      'kaki server: refusing to start because KAKI_PUBLIC_URL is https but MATTERMOST_PUBLIC_URL is not. ' +
        'Secure session cookies cannot authenticate an http Mattermost redirect. ' +
        'Set MATTERMOST_PUBLIC_URL=https://…, or KAKI_ALLOW_OPEN=1 to allow this trusted demo.',
    );
  }

  let internalUrl: URL;
  try {
    internalUrl = new URL(internal);
  } catch {
    throw new Error(
      `kaki server: MATTERMOST_URL "${internal}" is not a valid URL, so its public https base cannot be derived. ` +
        'Fix MATTERMOST_URL, set MATTERMOST_PUBLIC_URL=https://…, or KAKI_ALLOW_OPEN=1 to allow this trusted demo.',
    );
  }
  if (internalUrl.protocol === 'https:') return;
  throw new Error(
    'kaki server: refusing to start because KAKI_PUBLIC_URL is https but MATTERMOST_URL is not, ' +
      'so the Mattermost public base would downgrade to http. ' +
      'Set MATTERMOST_PUBLIC_URL=https://…, or KAKI_ALLOW_OPEN=1 to allow this trusted demo.',
  );
}

/**
 * Refuse a deployment that would leak credentials:
 * - sign-in off on a public address needs the explicit KAKI_ALLOW_OPEN=1 trusted-demo opt-in;
 * - sign-in on over a public address needs KAKI_PUBLIC_URL=https so session cookies are Secure.
 */
export function assertSafeBind(
  host: string,
  authEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
  localAuth = false,
): void {
  const allowOpen = env.KAKI_ALLOW_OPEN === '1';
  const publicDeployment = servesPublicly(host, env);

  if (!authEnabled) {
    if (!publicDeployment || allowOpen) return;
    throw new Error(
      `kaki server: refusing to start with sign-in off on the public bind "${host}" or KAKI_PUBLIC_URL. ` +
        'Set KAKI_AUTH=1 for a public server, or KAKI_ALLOW_OPEN=1 to allow this trusted, open demo.',
    );
  }

  // Local loopback owner mode never requires an https KAKI_PUBLIC_URL; local sign-in itself is
  // gated to loopback sockets, while LAN devices can only join a meeting link as guests.
  if (localAuth) return;

  if (publicDeployment && !publicUrlIsHttps(env) && !allowOpen) {
    throw new Error(
      `kaki server: refusing to start with sign-in on over a public bind without an https KAKI_PUBLIC_URL. ` +
        'Set KAKI_PUBLIC_URL=https://… so session cookies are Secure, or KAKI_ALLOW_OPEN=1 to allow this trusted demo.',
    );
  }
}
