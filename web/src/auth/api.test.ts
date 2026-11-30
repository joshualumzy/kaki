import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchMe,
  loginWithPassword,
  registerWithPassword,
  signInLocal,
} from './api';

afterEach(() => {
  vi.unstubAllGlobals();
});

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetchMe', () => {
  it('tells a Google-signed-in browser who it is', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({
          kind: 'user',
          user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
          authEnabled: true,
        }),
      ),
    );

    await expect(fetchMe()).resolves.toEqual({
      authEnabled: true,
      kind: 'user',
      user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
    });
  });

  it('includes provider capabilities when the server advertises them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({
          authEnabled: true,
          kind: null,
          providers: { google: false, password: true, local: false },
        }),
      ),
    );

    await expect(fetchMe()).resolves.toEqual({
      authEnabled: true,
      kind: null,
      providers: { google: false, password: true, local: false },
    });
  });

  it('rejects a user reply without a readable user', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply({ kind: 'user', user: { id: 'user-1' }, authEnabled: true })),
    );

    await expect(fetchMe()).rejects.toThrow(/Could not read the signed-in user/);
  });
});

describe('local and password auth requests', () => {
  it('signs in locally and surfaces loopback refusals plainly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        reply({
          ok: true,
          user: { id: 'local-1', name: 'Local Owner', email: 'owner@kaki.local' },
        }),
      )
      .mockResolvedValueOnce(
        reply({ error: 'Local sign-in is only available from this machine.' }, 403),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(signInLocal()).resolves.toEqual({
      id: 'local-1',
      name: 'Local Owner',
      email: 'owner@kaki.local',
    });
    await expect(signInLocal()).rejects.toThrow(
      'Local sign-in is only available from this machine.',
    );
  });

  it('registers and logs in with email and password, preserving wrong-password errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        reply({
          user: { id: 'user-2', name: 'Grace Hopper', email: 'grace@example.com' },
        }),
      )
      .mockResolvedValueOnce(reply({ error: 'Wrong email or password.' }, 401));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      registerWithPassword({
        name: 'Grace Hopper',
        email: 'grace@example.com',
        password: 'cobol-compiler-1959',
      }),
    ).resolves.toEqual({
      id: 'user-2',
      name: 'Grace Hopper',
      email: 'grace@example.com',
    });

    await expect(
      loginWithPassword({ email: 'grace@example.com', password: 'wrong' }),
    ).rejects.toThrow('Wrong email or password.');
  });
});
