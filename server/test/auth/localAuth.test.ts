import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import viteConfig from '../../../web/vite.config';
import { createApp, type KakiApp } from '../../src/app';
import {
  createAuthFromEnv,
  LOCAL_OWNER_EMAIL,
  resolveAuthMode,
  type Auth,
} from '../../src/auth/module';
import { isDirectLoopbackRequest } from '../../src/http/access';
import { createRunnerClient } from '../../src/npc/runnerClient';
import { testScenario } from '../fixtures/scenario';
import { meetingPath, openRealMeeting, portOf, waitFor } from '../helpers';

function cookiePair(response: Response, name = 'kaki_session'): string | undefined {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : response.headers.get('set-cookie') === null
        ? []
        : [response.headers.get('set-cookie')!];
  return cookies.find((cookie) => cookie.startsWith(`${name}=`))?.split(';')[0];
}

function openSocket(
  url: string,
  options: { cookie?: string; origin?: string; headers?: Record<string, string> } = {},
): Promise<{ ok: true; ws: WebSocket; messages: unknown[] } | { ok: false; status: number }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  if (options.origin !== undefined) headers.origin = options.origin;
  const ws = new WebSocket(url, Object.keys(headers).length === 0 ? undefined : { headers });
  const messages: unknown[] = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(raw.toString()) as unknown);
  });
  return new Promise((resolve) => {
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, ws, messages });
    });
    ws.once('unexpected-response', (_request, response) => {
      if (settled) return;
      settled = true;
      response.resume();
      resolve({ ok: false, status: response.statusCode ?? 0 });
    });
    ws.once('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 0 });
    });
  });
}

const apps: KakiApp[] = [];
const auths: Auth[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const app of apps.splice(0)) await app.close();
  for (const auth of auths.splice(0)) await auth.close();
});

describe('local single-user loopback auth (KAKI_AUTH=local)', () => {
  it('defaults KAKI_AUTH to local when unset, honours 0 and 1, and rejects invalid values', () => {
    expect(resolveAuthMode({})).toBe('local');
    expect(resolveAuthMode({ KAKI_AUTH: '' })).toBe('local');
    expect(resolveAuthMode({ KAKI_AUTH: 'local' })).toBe('local');
    expect(resolveAuthMode({ KAKI_AUTH: '1' })).toBe('standard');
    expect(resolveAuthMode({ KAKI_AUTH: '0' })).toBe('off');
    expect(() => resolveAuthMode({ KAKI_AUTH: 'mystery' })).toThrow(/invalid KAKI_AUTH/);
  });

  it('creates a persistent local owner with personal workspace, signs in on loopback, and supports /local/start', async () => {
    const auth = await createAuthFromEnv({
      env: { KAKI_LOCAL_USER_NAME: 'Kopitiam Owner' },
    });
    auths.push(auth);
    expect(auth.mode).toBe('local');
    expect(auth.providers).toEqual({ google: false, password: false, local: true });

    const app = await createApp({
      scenario: testScenario,
      speechRecognition: 'browser',
      auth,
      devRoutes: true,
      serviceToken: '',
    });
    apps.push(app);
    const base = `http://127.0.0.1:${portOf(app)}`;

    // Fresh visitor has no session yet, and sees local provider capability.
    const before = await fetch(`${base}/api/auth/me`);
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({
      authEnabled: true,
      kind: null,
      providers: { google: false, password: false, local: true },
    });

    // Loopback POST /api/auth/local signs in as the local owner.
    const signedIn = await fetch(`${base}/api/auth/local`, { method: 'POST' });
    expect(signedIn.status).toBe(200);
    const cookie = cookiePair(signedIn);
    expect(cookie).toBeDefined();
    const body = (await signedIn.json()) as {
      ok: boolean;
      user: { id: string; name: string; email: string };
    };
    expect(body).toEqual({
      ok: true,
      user: {
        id: expect.any(String),
        name: 'Kopitiam Owner',
        email: LOCAL_OWNER_EMAIL,
      },
    });

    // Personal workspace was created automatically.
    const workspacesResponse = await fetch(`${base}/api/workspaces`, {
      headers: { cookie: cookie! },
    });
    expect(workspacesResponse.status).toBe(200);
    const workspacesList = (await workspacesResponse.json()) as Array<{
      id: string;
      name: string;
      kind: string;
    }>;
    expect(
      workspacesList.some(
        (workspace) => workspace.kind === 'personal' && workspace.name === 'My workspace',
      ),
    ).toBe(true);

    // GET /api/auth/local/start sets cookie and redirects safely.
    const startRedirect = await fetch(`${base}/api/auth/local/start?next=%2Fnew`, {
      redirect: 'manual',
    });
    expect(startRedirect.status).toBe(302);
    expect(startRedirect.headers.get('location')).toBe('/new');
    expect(cookiePair(startRedirect)).toBeDefined();
  });

  it('refuses cross-site and non-loopback requests to /api/auth/local', async () => {
    const auth = await createAuthFromEnv({ env: { KAKI_AUTH: 'local' } });
    auths.push(auth);
    const app = await createApp({
      scenario: testScenario,
      speechRecognition: 'browser',
      auth,
      serviceToken: '',
    });
    apps.push(app);
    const base = `http://127.0.0.1:${portOf(app)}`;

    // Cross-site Origin header is refused.
    const crossSite = await fetch(`${base}/api/auth/local`, {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
    });
    expect(crossSite.status).toBe(403);

    // Cross-site Sec-Fetch-Site on GET /api/auth/local/start is refused.
    const crossSiteStart = await fetch(`${base}/api/auth/local/start?next=%2Fnew`, {
      redirect: 'manual',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSiteStart.status).toBe(403);
    expect(cookiePair(crossSiteStart)).toBeUndefined();

    // Proxied external X-Forwarded-For is refused.
    const proxied = await fetch(`${base}/api/auth/local`, {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.42' },
    });
    expect(proxied.status).toBe(403);
    expect(cookiePair(proxied)).toBeUndefined();

    // Direct non-loopback remoteAddress on socket is refused.
    let statusCode = 0;
    let payload = '';
    const fakeRequest = {
      method: 'POST',
      url: '/api/auth/local',
      headers: {},
      socket: { remoteAddress: '192.168.1.25' },
    } as unknown as IncomingMessage;
    const fakeResponse = {
      writableEnded: false,
      setHeader() {},
      writeHead(status: number) {
        statusCode = status;
      },
      end(chunk?: string) {
        payload = chunk ?? '';
        (this as { writableEnded: boolean }).writableEnded = true;
      },
    } as unknown as ServerResponse;
    expect(await auth.handleHttp(fakeRequest, fakeResponse)).toBe(true);
    expect(statusCode).toBe(403);
    expect(JSON.parse(payload)).toEqual({
      error: 'Local sign-in is only available from this machine.',
    });
  });

  it('connects loopback runner sockets and dev routes without KAKI_SERVICE_TOKEN while keeping fresh guest tabs unauthenticated', async () => {
    const auth = await createAuthFromEnv({ env: { KAKI_AUTH: 'local' } });
    auths.push(auth);
    const app = await createApp({
      scenario: testScenario,
      speechRecognition: 'browser',
      auth,
      devRoutes: true,
      serviceToken: '',
      roomRoster: async () => [],
    });
    apps.push(app);
    const port = portOf(app);
    const base = `http://127.0.0.1:${port}`;

    // Sign in as local owner in Tab 1 and open a real meeting.
    const ownerSignIn = await fetch(`${base}/api/auth/local`, { method: 'POST' });
    const ownerCookie = cookiePair(ownerSignIn)!;
    const ownerUser = ((await ownerSignIn.json()) as { user: { id: string } }).user;
    const meeting = await openRealMeeting(app, {
      ownerUserId: ownerUser.id,
      title: 'Two-tab local check',
    });

    // Loopback runner connects to service-control, meeting service socket, and HTTP service routes without KAKI_SERVICE_TOKEN.
    const controlSocket = await openSocket(`ws://127.0.0.1:${port}/ws?audience=service-control`);
    expect(controlSocket.ok).toBe(true);
    if (!controlSocket.ok) throw new Error('Expected loopback runner control socket to open');
    sockets.push(controlSocket.ws);
    await waitFor(
      () =>
        controlSocket.messages.find(
          (event) => (event as { meetingId?: string }).meetingId === meeting.id,
        ),
      'MEETING_OPENED on tokenless local runner control channel',
    );

    const serviceSocket = await openSocket(
      `ws://127.0.0.1:${port}/ws?meeting=${encodeURIComponent(meeting.id)}&audience=service`,
    );
    expect(serviceSocket.ok).toBe(true);
    if (serviceSocket.ok) sockets.push(serviceSocket.ws);

    const runner = createRunnerClient({ baseUrl: base, apiPrefix: `/api/meetings/${meeting.id}` });
    const state = await runner.fetchMeetingState();
    expect(state.meetingId).toBe(meeting.id);

    // Dev routes also work on loopback in local mode.
    const devMemory = await fetch(`${base}${meetingPath(meeting, '/dev/meeting-memory')}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([]),
    });
    expect(devMemory.status).toBe(200);

    // Tab 2 (fresh context with no cookie, e.g. Incognito opening /m/:id) stays unauthenticated and joins as a guest.
    const incognitoMe = await fetch(`${base}/api/auth/me`);
    expect(await incognitoMe.json()).toEqual({
      authEnabled: true,
      kind: null,
      providers: { google: false, password: false, local: true },
    });
    const incognitoScreen = await openSocket(
      `ws://127.0.0.1:${port}/ws?meeting=${encodeURIComponent(meeting.id)}&audience=screen`,
      { origin: base },
    );
    expect(incognitoScreen).toEqual({ ok: false, status: 401 });

    const info = await fetch(`${base}/api/meetings/${encodeURIComponent(meeting.id)}/info`);
    expect(info.status).toBe(200);

    const guestJoin = await fetch(`${base}/api/meetings/${encodeURIComponent(meeting.id)}/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Visiting Colleague' }),
    });
    expect(guestJoin.status).toBe(200);
    const guestCookie = cookiePair(guestJoin)!;
    const guestMe = await fetch(`${base}/api/auth/me`, { headers: { cookie: guestCookie } });
    expect(await guestMe.json()).toEqual({
      authEnabled: true,
      kind: 'guest',
      name: 'Visiting Colleague',
      providers: { google: false, password: false, local: true },
    });

    // Meanwhile Tab 1 is still the signed-in local owner.
    const ownerMe = await fetch(`${base}/api/auth/me`, { headers: { cookie: ownerCookie } });
    expect(await ownerMe.json()).toMatchObject({
      authEnabled: true,
      kind: 'user',
      user: { id: ownerUser.id, email: LOCAL_OWNER_EMAIL },
    });
  });

  it('sets xfwd on Vite proxies and enforces loopback Host and X-Forwarded-For across auth, runner, service, and dev routes', async () => {
    const proxy = viteConfig.server?.proxy ?? {};
    expect(proxy['/api']).toMatchObject({ xfwd: true });
    expect(proxy['/health']).toMatchObject({ xfwd: true });
    expect(proxy['/ws']).toMatchObject({ xfwd: true });

    const mockReq = (
      remoteAddress: string,
      headers: Record<string, string | string[] | undefined>,
    ): IncomingMessage =>
      ({
        socket: { remoteAddress },
        headers,
      }) as unknown as IncomingMessage;

    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: 'localhost:3001' }))).toBe(true);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: '127.0.0.1:5173', 'x-forwarded-for': '127.0.0.1' }))).toBe(true);
    expect(isDirectLoopbackRequest(mockReq('::1', { host: '[::1]:5173', 'x-forwarded-for': '::1', 'x-forwarded-host': '[::1]:5173' }))).toBe(true);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: 'attacker.example:3001' }))).toBe(false);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: '127.0.0.1.nip.io:3001' }))).toBe(false);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: '192.168.1.25:5173' }))).toBe(false);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: 'attacker.example@localhost:3001' }))).toBe(false);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: 'localhost:5173', 'x-forwarded-for': '127.0.0.1, 192.168.1.25' }))).toBe(false);
    expect(isDirectLoopbackRequest(mockReq('127.0.0.1', { host: 'localhost:3001', 'x-forwarded-host': '192.168.1.25:5173' }))).toBe(false);

    const auth = await createAuthFromEnv({ env: { KAKI_AUTH: 'local' } });
    auths.push(auth);
    const app = await createApp({
      scenario: testScenario,
      speechRecognition: 'browser',
      auth,
      devRoutes: true,
      serviceToken: '',
      roomRoster: async () => [],
    });
    apps.push(app);
    const port = portOf(app);

    const sendRawHttp = (options: {
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: string;
    }): Promise<{ status: number; setCookie: string | string[] | undefined; body: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            method: options.method,
            path: options.path,
            headers: options.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                setCookie: res.headers['set-cookie'],
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        if (options.body !== undefined) req.write(options.body);
        req.end();
      });

    // Local Vite :5173 hop (127.0.0.1 / ::1) passes for local sign-in, dev routes, service routes, and WS.
    const localProxiedSignIn = await sendRawHttp({
      method: 'POST',
      path: '/api/auth/local',
      headers: {
        host: 'localhost:5173',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '::1',
        'x-forwarded-host': 'localhost:5173',
      },
    });
    expect(localProxiedSignIn.status).toBe(200);
    const ownerUser = (JSON.parse(localProxiedSignIn.body) as { user: { id: string } }).user;
    const meeting = await openRealMeeting(app, {
      ownerUserId: ownerUser.id,
      title: 'Proxy & DNS rebinding check',
    });

    const localProxiedDev = await sendRawHttp({
      method: 'POST',
      path: meetingPath(meeting, '/dev/meeting-memory'),
      headers: {
        host: 'localhost:5173',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '127.0.0.1',
        'content-type': 'application/json',
      },
      body: '[]',
    });
    expect(localProxiedDev.status).toBe(200);

    const localProxiedService = await sendRawHttp({
      method: 'GET',
      path: meetingPath(meeting, '/api/scenario/full'),
      headers: {
        host: '127.0.0.1:5173',
        'x-forwarded-for': '127.0.0.1',
      },
    });
    expect(localProxiedService.status).toBe(200);

    const localProxiedWs = await openSocket(`ws://127.0.0.1:${port}/ws?audience=service-control`, {
      headers: {
        Host: 'localhost:5173',
        'X-Forwarded-For': '127.0.0.1',
      },
    });
    expect(localProxiedWs.ok).toBe(true);
    if (localProxiedWs.ok) sockets.push(localProxiedWs.ws);

    // LAN peer proxied through Vite (0.0.0.0:5173) is refused everywhere, even with same-origin fetch metadata.
    const lanHeaders = {
      host: '192.168.1.25:5173',
      origin: 'http://192.168.1.25:5173',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-for': '192.168.1.25',
      'x-forwarded-host': '192.168.1.25:5173',
    };
    const lanSignIn = await sendRawHttp({
      method: 'POST',
      path: '/api/auth/local',
      headers: lanHeaders,
    });
    expect(lanSignIn.status).toBe(403);
    expect(lanSignIn.setCookie).toBeUndefined();

    const lanStart = await sendRawHttp({
      method: 'GET',
      path: '/api/auth/local/start?next=%2Fnew',
      headers: lanHeaders,
    });
    expect(lanStart.status).toBe(403);
    expect(lanStart.setCookie).toBeUndefined();

    const lanDev = await sendRawHttp({
      method: 'POST',
      path: meetingPath(meeting, '/dev/meeting-memory'),
      headers: { ...lanHeaders, 'content-type': 'application/json' },
      body: '[]',
    });
    expect(lanDev.status).toBe(404);

    const lanServiceHttp = await sendRawHttp({
      method: 'GET',
      path: meetingPath(meeting, '/api/scenario/full'),
      headers: lanHeaders,
    });
    expect(lanServiceHttp.status).toBe(401);

    const lanControlWs = await openSocket(`ws://127.0.0.1:${port}/ws?audience=service-control`, {
      headers: {
        Host: '192.168.1.25:5173',
        Origin: 'http://192.168.1.25:5173',
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-For': '192.168.1.25',
      },
    });
    expect(lanControlWs).toEqual({ ok: false, status: 401 });

    const lanServiceWs = await openSocket(
      `ws://127.0.0.1:${port}/ws?meeting=${encodeURIComponent(meeting.id)}&audience=service`,
      {
        headers: {
          Host: '192.168.1.25:5173',
          Origin: 'http://192.168.1.25:5173',
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-For': '192.168.1.25',
        },
      },
    );
    expect(lanServiceWs).toEqual({ ok: false, status: 401 });

    // DNS rebinding directly against loopback socket (no X-Forwarded-For, non-loopback Host) is also refused everywhere.
    const rebindHost = `attacker.example:${port}`;
    const rebindHeaders = {
      host: rebindHost,
      origin: `http://${rebindHost}`,
      'sec-fetch-site': 'same-origin',
    };
    const rebindSignIn = await sendRawHttp({
      method: 'POST',
      path: '/api/auth/local',
      headers: rebindHeaders,
    });
    expect(rebindSignIn.status).toBe(403);
    expect(rebindSignIn.setCookie).toBeUndefined();

    const rebindDev = await sendRawHttp({
      method: 'POST',
      path: meetingPath(meeting, '/dev/meeting-memory'),
      headers: { ...rebindHeaders, 'content-type': 'application/json' },
      body: '[]',
    });
    expect(rebindDev.status).toBe(404);

    const rebindServiceHttp = await sendRawHttp({
      method: 'GET',
      path: meetingPath(meeting, '/api/scenario/full'),
      headers: rebindHeaders,
    });
    expect(rebindServiceHttp.status).toBe(401);

    const rebindIdle = await sendRawHttp({
      method: 'GET',
      path: '/api/idle',
      headers: rebindHeaders,
    });
    expect(rebindIdle.status).toBe(404);

    const rebindControlWs = await openSocket(`ws://127.0.0.1:${port}/ws?audience=service-control`, {
      headers: {
        Host: rebindHost,
        Origin: `http://${rebindHost}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(rebindControlWs).toEqual({ ok: false, status: 401 });

    const rebindServiceWs = await openSocket(
      `ws://127.0.0.1:${port}/ws?meeting=${encodeURIComponent(meeting.id)}&audience=service`,
      {
        headers: {
          Host: rebindHost,
          Origin: `http://${rebindHost}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      },
    );
    expect(rebindServiceWs).toEqual({ ok: false, status: 401 });
  });
});
