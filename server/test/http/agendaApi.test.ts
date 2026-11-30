import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type KakiApp } from '../../src/app';
import { createAuth } from '../../src/auth/module';
import { hashToken } from '../../src/auth/password';
import { createMemoryAuthStore, type AuthStore, type UserRecord } from '../../src/auth/store';
import { createMemoryMeetingStore, type MeetingStore } from '../../src/meeting/registry';
import { createFakeLlm, type LlmClient } from '../../src/services/llm';
import { testScenario } from '../fixtures/scenario';
import { portOf } from '../helpers';

const apps: KakiApp[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.close();
});

interface SignedIn {
  user: UserRecord;
  cookie: string;
}

async function signInAs(store: AuthStore, name: string): Promise<SignedIn> {
  const email = `${randomUUID()}@example.com`;
  const user = await store.createGoogleUser({ googleSub: randomUUID(), name, email });
  const token = randomUUID();
  await store.createSession({
    tokenHash: hashToken(token),
    kind: 'user',
    role: null,
    meetingCode: null,
    meetingId: null,
    displayName: name,
    userId: user.id,
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { user, cookie: `kaki_session=${token}` };
}

interface BuildOptions {
  llm?: LlmClient;
  llmRequestsPerMinute?: number;
}

async function buildApp(options: BuildOptions = {}): Promise<{
  base: string;
  store: AuthStore;
  meetings: MeetingStore;
}> {
  const store = createMemoryAuthStore();
  const auth = createAuth({ store});
  const meetings = createMemoryMeetingStore();
  const app = await createApp({
    scenario: testScenario,
    speechRecognition: 'browser',
    auth,
    meetings,
    ...options,
  });
  apps.push(app);
  return { base: `http://127.0.0.1:${portOf(app)}`, store, meetings };
}

function request(
  base: string,
  path: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const method = options.method ?? 'GET';
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

describe('meeting agenda', () => {
  it('stores a trimmed agenda and shows it only in the workspace summary', async () => {
    const { base, store, meetings } = await buildApp();
    const ada = await signInAs(store, 'Ada');
    const team = await store.createWorkspace({ name: 'Team', createdBy: ada.user.id });

    const created = await request(base, '/api/meetings', {
      method: 'POST',
      cookie: ada.cookie,
      body: {
        workspaceId: team.workspace.id,
        title: 'Planning',
        agenda: [
          { title: '  Budget  ', minutes: 15 },
          { title: 'Hiring' },
        ],
      },
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };

    expect((await meetings.get(id))?.agenda).toEqual([
      { title: 'Budget', minutes: 15 },
      { title: 'Hiring' },
    ]);

    const workspace = (await (
      await request(base, `/api/workspaces/${team.workspace.id}`, { cookie: ada.cookie })
    ).json()) as { meetings: Array<{ id: string; agenda: unknown }> };
    expect(workspace.meetings.find((meeting) => meeting.id === id)?.agenda).toEqual([
      { title: 'Budget', minutes: 15 },
      { title: 'Hiring' },
    ]);

    const info = (await (await request(base, `/api/meetings/${id}/info`)).json()) as Record<string, unknown>;
    expect(info).not.toHaveProperty('agenda');
  });

  it('defaults a meeting with no agenda to an empty list', async () => {
    const { base, store, meetings } = await buildApp();
    const ada = await signInAs(store, 'Ada');
    const team = await store.createWorkspace({ name: 'Team', createdBy: ada.user.id });

    const created = await request(base, '/api/meetings', {
      method: 'POST',
      cookie: ada.cookie,
      body: { workspaceId: team.workspace.id, title: 'Planning' },
    });
    const { id } = (await created.json()) as { id: string };
    expect((await meetings.get(id))?.agenda).toEqual([]);
  });

  it.each([
    ['not a list', 'Budget'],
    ['more than 20 items', Array.from({ length: 21 }, (_item, index) => ({ title: `Item ${index + 1}` }))],
    ['an empty title', [{ title: '   ' }]],
    ['an overlong title', [{ title: 'x'.repeat(121) }]],
    ['a zero duration', [{ title: 'Budget', minutes: 0 }]],
    ['an overlong duration', [{ title: 'Budget', minutes: 241 }]],
    ['a fractional duration', [{ title: 'Budget', minutes: 1.5 }]],
    ['a string duration', [{ title: 'Budget', minutes: '5' }]],
  ])('refuses %s', async (_label, agenda) => {
    const { base, store } = await buildApp();
    const ada = await signInAs(store, 'Ada');
    const team = await store.createWorkspace({ name: 'Team', createdBy: ada.user.id });

    const response = await request(base, '/api/meetings', {
      method: 'POST',
      cookie: ada.cookie,
      body: { workspaceId: team.workspace.id, title: 'Planning', agenda },
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error.length).toBeGreaterThan(1);
  });
});

describe('Tell Kaki API', () => {
  it('fills a title and agenda from the model reply', async () => {
    const llm = createFakeLlm(() =>
      JSON.stringify({
        title: '  Budget review  ',
        agenda: [{ title: '  Budget  ', minutes: 10 }, { title: 'Hiring', minutes: null }],
      }),
    );
    const { base, store } = await buildApp({ llm });
    const ada = await signInAs(store, 'Ada');

    const response = await request(base, '/api/tell-kaki', {
      method: 'POST',
      cookie: ada.cookie,
      body: { text: 'We need 10 minutes on the budget, then hiring.' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      title: 'Budget review',
      agenda: [{ title: 'Budget', minutes: 10 }, { title: 'Hiring' }],
    });
    expect(llm.callOptions[0]?.json).toBe(true);
    expect(llm.callOptions[0]?.schema?.name).toBe('tell_kaki');
    expect(llm.calls[0]?.[1]?.content).toBe('We need 10 minutes on the budget, then hiring.');
  });

  it('answers 502 and logs when the model reply is malformed', async () => {
    const reply = '{"title":"Budget","agenda":[{"title":"Budget","owner":"Ada"}]}';
    const llm = createFakeLlm(() => reply);
    const { base, store } = await buildApp({ llm });
    const ada = await signInAs(store, 'Ada');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await request(base, '/api/tell-kaki', {
        method: 'POST',
        cookie: ada.cookie,
        body: { text: 'Budget' },
      });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "Couldn't read that; fill it in yourself." });
      expect(error).toHaveBeenCalledWith(
        `kaki tell-kaki: could not read the model's reply: ${reply.slice(0, 300)}`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('answers 503 when the model fails or is not configured', async () => {
    const llm = createFakeLlm(() => {
      throw new Error('gateway down');
    });
    const failing = await buildApp({ llm });
    const failingUser = await signInAs(failing.store, 'Ada');
    const failed = await request(failing.base, '/api/tell-kaki', {
      method: 'POST',
      cookie: failingUser.cookie,
      body: { text: 'Budget' },
    });
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { error: string }).error).toContain('fill it in yourself');

    vi.stubEnv('SOCLAAS_LLM_API_KEY', '');
    vi.stubEnv('FEIFEI_DEEPSEEK_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    const missing = await buildApp();
    const missingUser = await signInAs(missing.store, 'Ben');
    const response = await request(missing.base, '/api/tell-kaki', {
      method: 'POST',
      cookie: missingUser.cookie,
      body: { text: 'Budget' },
    });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toContain('fill it in yourself');
  });

  it.each([
    ['empty text', ''],
    ['blank text', '   '],
    ['overlong text', 'x'.repeat(8_001)],
  ])('refuses %s', async (_label, text) => {
    const { base, store } = await buildApp({ llm: createFakeLlm(() => '{"title":null,"agenda":[]}') });
    const ada = await signInAs(store, 'Ada');
    const response = await request(base, '/api/tell-kaki', {
      method: 'POST',
      cookie: ada.cookie,
      body: { text },
    });
    expect(response.status).toBe(400);
  });

  it('rate-limits paid requests per account and per address', async () => {
    const llm = createFakeLlm(() => '{"title":null,"agenda":[]}');
    const { base, store } = await buildApp({ llm, llmRequestsPerMinute: 2 });
    const ada = await signInAs(store, 'Ada');
    const ben = await signInAs(store, 'Ben');
    const ask = (cookie: string) =>
      request(base, '/api/tell-kaki', { method: 'POST', cookie, body: { text: 'Budget' } });

    expect((await ask(ada.cookie)).status).toBe(200);
    expect((await ask(ada.cookie)).status).toBe(200);
    const overUser = await ask(ada.cookie);
    expect(overUser.status).toBe(429);
    expect(await overUser.json()).toEqual({ error: 'Too many requests, try again in a minute' });
    // The address key already used both its attempts, so even another account waits.
    expect((await ask(ben.cookie)).status).toBe(429);
  });

  it('needs a signed-in user', async () => {
    const { base } = await buildApp({ llm: createFakeLlm(() => '{"title":null,"agenda":[]}') });
    expect(
      (await request(base, '/api/tell-kaki', { method: 'POST', body: { text: 'Budget' } })).status,
    ).toBe(401);
  });
});
