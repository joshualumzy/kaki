import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type KakiApp } from '../../src/app';
import { createAuth, createAuthFromEnv, type Auth } from '../../src/auth/module';
import { hashPassword, hashToken, verifyPassword } from '../../src/auth/password';
import { createMemoryAuthStore, type AuthStore } from '../../src/auth/store';
import { createMemoryMeetingStore } from '../../src/meeting/registry';
import { testScenario } from '../fixtures/scenario';
import { portOf } from '../helpers';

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

const apps: KakiApp[] = [];
const auths: Auth[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const auth of auths.splice(0)) await auth.close();
});

async function buildPasswordApp(options: {
  allowSignup?: boolean | (() => boolean);
  registerAttemptLimit?: number;
  loginAccountAttemptLimit?: number;
  loginIpAttemptLimit?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{ app: KakiApp; store: AuthStore; base: string }> {
  const store = createMemoryAuthStore();
  const auth = createAuth({
    store,
    mode: 'standard',
    password: true,
    ...options,
  });
  const app = await createApp({
    scenario: testScenario,
    speechRecognition: 'browser',
    auth,
    serviceToken: 'runner-secret',
    meetings: createMemoryMeetingStore(),
  });
  apps.push(app);
  return { app, store, base: `http://127.0.0.1:${portOf(app)}` };
}

describe('password hashing and verification', () => {
  it('hashes with a random 16-byte salt and verifies matching passwords only', async () => {
    const first = await hashPassword('correct horse battery staple');
    const second = await hashPassword('correct horse battery staple');
    expect(first).not.toBe(second);
    expect(first.startsWith('scrypt$')).toBe(true);

    const [, saltHex] = first.split('$');
    expect(saltHex).toHaveLength(32);

    expect(await verifyPassword('correct horse battery staple', first)).toBe(true);
    expect(await verifyPassword('correct horse battery staplE', first)).toBe(false);
    expect(await verifyPassword('wrong-password', first)).toBe(false);
    expect(await verifyPassword('correct horse battery staple', 'not-a-valid-hash')).toBe(false);
    expect(await verifyPassword('correct horse battery staple', 'scrypt$abcd$1234')).toBe(false);
    expect(hashToken('sample-token')).toHaveLength(64);
  });
});

describe('self-hosted email and password auth', () => {
  it('registers an account with normalized email, creates its personal workspace, and signs in', async () => {
    const { base, store } = await buildPasswordApp();

    const registered = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '  Ada Lovelace  ',
        email: '  Ada.Lovelace@Example.COM ',
        password: 'analytical-engine-1843',
      }),
    });
    expect(registered.status).toBe(200);
    const cookie = cookiePair(registered);
    expect(cookie).toBeDefined();
    const registeredBody = (await registered.json()) as {
      user: { id: string; name: string; email: string };
    };
    expect(registeredBody.user).toEqual({
      id: expect.any(String),
      name: 'Ada Lovelace',
      email: 'ada.lovelace@example.com',
    });

    const workspaces = await store.listWorkspacesForUser(registeredBody.user.id);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({
      workspace: { name: 'My workspace', kind: 'personal' },
      role: 'admin',
    });

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookie! } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      authEnabled: true,
      kind: 'user',
      user: registeredBody.user,
      providers: { google: false, password: true, local: false },
    });

    // Sign out and sign back in with uppercase email and the same password.
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: cookie! } });

    const loggedIn = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ADA.LOVELACE@EXAMPLE.COM',
        password: 'analytical-engine-1843',
      }),
    });
    expect(loggedIn.status).toBe(200);
    expect(cookiePair(loggedIn)).toBeDefined();
    expect(await loggedIn.json()).toEqual({ user: registeredBody.user });
  });

  it('validates registration fields and refuses duplicate emails without overwriting accounts', async () => {
    const { base, store } = await buildPasswordApp();

    for (const bad of [
      { name: '', email: 'ada@example.com', password: 'valid-password-123' },
      { name: 'x'.repeat(61), email: 'ada@example.com', password: 'valid-password-123' },
      { name: 'Ada', email: 'not-an-email', password: 'valid-password-123' },
      { name: 'Ada', email: 'ada@example.com', password: 'short' },
      { name: 'Ada', email: 'ada@example.com', password: 'p'.repeat(129) },
    ]) {
      const response = await fetch(`${base}/api/auth/password/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bad),
      });
      expect(response.status).toBe(400);
    }

    // Even an existing Google-only account cannot have a password attached through open signup.
    await store.createGoogleUser({
      googleSub: `google-${randomUUID()}`,
      name: 'Existing Google User',
      email: 'taken@example.com',
    });

    const duplicate = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Impostor',
        email: 'TAKEN@example.com',
        password: 'valid-password-123',
      }),
    });
    expect(duplicate.status).toBe(409);
  });

  it('refuses wrong passwords and unknown emails with the same generic message', async () => {
    const { base } = await buildPasswordApp();

    await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'right-password-123',
      }),
    });

    const wrongPassword = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'wrong-password-123' }),
    });
    expect(wrongPassword.status).toBe(401);
    const wrongBody = await wrongPassword.json();
    expect(wrongBody).toEqual({ error: 'Wrong email or password.' });

    const unknownEmail = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password-123' }),
    });
    expect(unknownEmail.status).toBe(401);
    expect(await unknownEmail.json()).toEqual(wrongBody);
  });

  it('honours KAKI_ALLOW_SIGNUP=0 while still letting existing accounts sign in', async () => {
    const env: NodeJS.ProcessEnv = { KAKI_ALLOW_SIGNUP: '1' };
    const { base, store } = await buildPasswordApp({ env });

    const first = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin',
        email: 'admin@example.com',
        password: 'admin-password-123',
      }),
    });
    expect(first.status).toBe(200);

    // Admin closes open signup after creating accounts.
    env.KAKI_ALLOW_SIGNUP = '0';

    const closedSignup = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Stranger',
        email: 'stranger@example.com',
        password: 'stranger-password-123',
      }),
    });
    expect(closedSignup.status).toBe(403);
    expect(await store.findUserByEmail('stranger@example.com')).toBeUndefined();

    // Existing account can still sign in and update password via store.
    const login = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@example.com',
        password: 'admin-password-123',
      }),
    });
    expect(login.status).toBe(200);
  });

  it('rate-limits password signup and login attempts', async () => {
    const { base } = await buildPasswordApp({
      registerAttemptLimit: 2,
      loginAccountAttemptLimit: 2,
      loginIpAttemptLimit: 5,
    });

    expect(
      (
        await fetch(`${base}/api/auth/password/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'First',
            email: 'first@example.com',
            password: 'first-password-123',
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/api/auth/password/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Second',
            email: 'second@example.com',
            password: 'second-password-123',
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/api/auth/password/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Third',
            email: 'third@example.com',
            password: 'third-password-123',
          }),
        })
      ).status,
    ).toBe(429);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await fetch(`${base}/api/auth/password/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'first@example.com', password: 'wrong-password' }),
      });
      expect(failed.status).toBe(401);
    }

    const limitedLogin = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'first@example.com', password: 'first-password-123' }),
    });
    expect(limitedLogin.status).toBe(429);
  });

  it('admits only one of many concurrent password guesses past the rate limits', async () => {
    const { base } = await buildPasswordApp({
      loginAccountAttemptLimit: 1,
      loginIpAttemptLimit: 1,
    });
    const registered = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'analytical-engine-1843',
      }),
    });
    expect(registered.status).toBe(200);

    const guesses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${base}/api/auth/password/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'ada@example.com', password: 'wrong-guess' }),
        }),
      ),
    );
    const statuses = guesses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([401, 429, 429, 429, 429, 429, 429, 429]);

    // The one admitted guess spent the window: even the right password is refused now.
    const after = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'analytical-engine-1843' }),
    });
    expect(after.status).toBe(429);
  });

  it('releases a reserved login attempt on success so a successful sign-in spends no budget', async () => {
    const { base } = await buildPasswordApp({
      loginAccountAttemptLimit: 1,
      loginIpAttemptLimit: 1,
    });
    const registered = await fetch(`${base}/api/auth/password/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'analytical-engine-1843',
      }),
    });
    expect(registered.status).toBe(200);

    const right = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'analytical-engine-1843' }),
    });
    expect(right.status).toBe(200);

    // The successful sign-in released its reservation, so this wrong guess is the first
    // spent attempt and is answered 401, not 429.
    const wrong = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'wrong-guess' }),
    });
    expect(wrong.status).toBe(401);

    // The failed guess spent the one allowed attempt for the window.
    const limited = await fetch(`${base}/api/auth/password/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'analytical-engine-1843' }),
    });
    expect(limited.status).toBe(429);
  });

  it('boots KAKI_AUTH=1 without Google OAuth credentials and still catches partial Google config', async () => {
    const store = createMemoryAuthStore();
    const passwordOnlyAuth = await createAuthFromEnv({
      store,
      env: {
        KAKI_AUTH: '1',
        KAKI_SERVICE_TOKEN: 'runner-secret',
      },
    });
    auths.push(passwordOnlyAuth);
    expect(passwordOnlyAuth.mode).toBe('standard');
    expect(passwordOnlyAuth.providers).toEqual({
      google: false,
      password: true,
      local: false,
    });

    const app = await createApp({
      scenario: testScenario,
      speechRecognition: 'browser',
      auth: passwordOnlyAuth,
      serviceToken: 'runner-secret',
    });
    apps.push(app);
    const me = await fetch(`http://127.0.0.1:${portOf(app)}/api/auth/me`);
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      authEnabled: true,
      kind: null,
      providers: { google: false, password: true, local: false },
    });

    const bothAuth = await createAuthFromEnv({
      store: createMemoryAuthStore(),
      env: {
        KAKI_AUTH: '1',
        KAKI_SERVICE_TOKEN: 'runner-secret',
        KAKI_GOOGLE_CLIENT_ID: 'client-id',
        KAKI_GOOGLE_CLIENT_SECRET: 'client-secret',
        KAKI_PUBLIC_URL: 'https://kaki.example.com',
      },
    });
    auths.push(bothAuth);
    expect(bothAuth.providers).toEqual({
      google: true,
      password: true,
      local: false,
    });

    await expect(
      createAuthFromEnv({
        store: createMemoryAuthStore(),
        env: {
          KAKI_AUTH: '1',
          KAKI_SERVICE_TOKEN: 'runner-secret',
          KAKI_GOOGLE_CLIENT_ID: 'client-id-without-secret',
        },
      }),
    ).rejects.toThrow(/KAKI_GOOGLE_CLIENT_ID and KAKI_GOOGLE_CLIENT_SECRET/);

    await expect(
      createAuthFromEnv({
        store: createMemoryAuthStore(),
        env: {
          KAKI_AUTH: '1',
          KAKI_SERVICE_TOKEN: 'runner-secret',
          KAKI_GOOGLE_CLIENT_SECRET: 'secret-without-client-id',
        },
      }),
    ).rejects.toThrow(/KAKI_GOOGLE_CLIENT_ID and KAKI_GOOGLE_CLIENT_SECRET/);

    await expect(
      createAuthFromEnv({
        store: createMemoryAuthStore(),
        env: {
          KAKI_AUTH: '1',
          KAKI_SERVICE_TOKEN: 'runner-secret',
          KAKI_PASSWORD_AUTH: '0',
        },
      }),
    ).rejects.toThrow(/no sign-in method enabled/);
  });
});
