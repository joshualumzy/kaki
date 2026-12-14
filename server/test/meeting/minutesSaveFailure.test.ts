import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createWikiModule } from '../../src/action/wiki';
import { createAuth } from '../../src/auth/module';
import { hashToken } from '../../src/auth/password';
import { createMemoryAuthStore, type AuthStore } from '../../src/auth/store';
import { createMemoryMeetingStore } from '../../src/meeting/registry';
import { SAMPLE_WORKSPACE_ID } from '../../src/workspace/constants';
import { createTestApp, portOf, waitFor } from '../helpers';
import type { KakiApp } from '../../src/app';
import type { MeetingStore } from '../../src/meeting/registry';

const apps: KakiApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** A store whose minutes writes fail on demand, counting every attempt. */
function withFailingMinutesSave(meetings: ReturnType<typeof createMemoryMeetingStore>, mode: 'always' | 'once') {
  let calls = 0;
  const failure = new Error('connection refused while writing the minutes (test)');
  const store: MeetingStore = {
    ...meetings,
    async saveMinutes(id, archive) {
      calls += 1;
      if (mode === 'always' || calls === 1) throw failure;
      return meetings.saveMinutes?.(id, archive);
    },
  };
  return { store, calls: () => calls, failure };
}

async function signInCookie(store: AuthStore): Promise<string> {
  const user = await store.createGoogleUser({
    googleSub: randomUUID(),
    name: 'Ada',
    email: `${randomUUID()}@example.com`,
  });
  const token = randomUUID();
  await store.createSession({
    tokenHash: hashToken(token),
    kind: 'user',
    role: null,
    meetingCode: null,
    meetingId: null,
    displayName: 'Ada',
    userId: user.id,
    expiresAt: new Date(Date.now() + 60_000),
  });
  return `kaki_session=${token}`;
}

async function appWithWikiMinutes(store: MeetingStore, authStore: AuthStore): Promise<KakiApp> {
  const auth = createAuth({ store: authStore, offeredRoles: () => [] });
  const app = await createTestApp({
    auth,
    meetings: store,
    practiceModules: () => ({ modules: [createWikiModule({ minutesDelayMs: 5 })] }),
  });
  apps.push(app);
  return app;
}

/** End one signed-in visitor's practice meeting so the wiki module archives its minutes. */
async function endedSignedInPractice(app: KakiApp, authStore: AuthStore): Promise<{ meetingId: string; cookie: string }> {
  const cookie = await signInCookie(authStore);
  const created = await fetch(`http://127.0.0.1:${portOf(app)}/api/practice`, {
    method: 'POST',
    headers: { cookie },
  });
  expect(created.status).toBe(200);
  const body = (await created.json()) as { meetingId: string };
  const instance = app.registry.findPractice(body.meetingId);
  if (instance === undefined) throw new Error('practice instance is not loaded');
  instance.hub.publish({
    type: 'TRANSCRIPT_CHUNK',
    audience: { kind: 'all' },
    payload: {
      speaker: 'Wei Ling (Operations Director)',
      text: 'We agreed to open on Friday.',
      timestamp: new Date().toISOString(),
    },
  });
  instance.hub.publish({
    type: 'MEETING_RECORD_UPDATED',
    audience: { kind: 'all' },
    payload: {
      agendaIndex: 0,
      openQuestions: [],
      elapsedSeconds: 20,
      speakerTalkSeconds: {},
      ended: true,
    },
  });
  return { meetingId: body.meetingId, cookie };
}

describe('minutes save failure', () => {
  it('marks the history row as failed when every save attempt fails, without leaking the error', async () => {
    const authStore = createMemoryAuthStore();
    const meetings = createMemoryMeetingStore();
    const failing = withFailingMinutesSave(meetings, 'always');
    const app = await appWithWikiMinutes(failing.store, authStore);
    const { meetingId, cookie } = await endedSignedInPractice(app, authStore);

    await waitFor(() => (failing.calls() >= 3 ? true : undefined), 'the save retries to be exhausted');
    expect(meetings.rows.get(meetingId)?.minutesError).toBeTruthy();
    expect(meetings.rows.get(meetingId)?.minutesError).not.toContain('connection refused');

    const response = await fetch(
      `http://127.0.0.1:${portOf(app)}/api/workspaces/${SAMPLE_WORKSPACE_ID}/meetings/${meetingId}/minutes`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { minutes: string | null; minutesError: string | null };
    expect(body.minutes).toBeNull();
    expect(typeof body.minutesError).toBe('string');
    expect(body.minutesError).not.toContain('connection refused');
  });

  it('keeps the minutes when a save attempt succeeds after a transient failure', async () => {
    const authStore = createMemoryAuthStore();
    const meetings = createMemoryMeetingStore();
    const failing = withFailingMinutesSave(meetings, 'once');
    const app = await appWithWikiMinutes(failing.store, authStore);
    const { meetingId } = await endedSignedInPractice(app, authStore);

    const archived = await waitFor(
      () => {
        const meeting = meetings.rows.get(meetingId);
        return meeting?.minutes !== undefined && meeting.minutes !== null ? meeting : undefined;
      },
      'the minutes to be saved on a later attempt',
    );
    expect(archived.minutes?.minutes).toContain('Meeting Minutes');
    expect(meetings.rows.get(meetingId)?.minutesError ?? null).toBeNull();
  });
});
