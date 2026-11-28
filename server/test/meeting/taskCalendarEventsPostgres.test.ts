import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureAuthSchema, ensureMeetingsSchema } from '../../src/auth/schema';
import {
  createPostgresTaskCalendarEventStore,
  type TaskCalendarEventInput,
} from '../../src/meeting/taskCalendarEvents';
import { SAMPLE_WORKSPACE_ID } from '../../src/workspace/constants';
import { createPostgresTestSchema, type PostgresTestSchema } from '../postgresTestSchema';

const connectionString = process.env.POSTGRES_URL;

describe.skipIf(connectionString === undefined)('postgres follow-up calendar storage', () => {
  let postgres: PostgresTestSchema | undefined;
  let store: ReturnType<typeof createPostgresTaskCalendarEventStore>;

  beforeAll(async () => {
    if (connectionString === undefined) throw new Error('POSTGRES_URL is missing');
    postgres = await createPostgresTestSchema(connectionString);
    await ensureAuthSchema(postgres.pool);
    await ensureMeetingsSchema(postgres.pool);
    store = createPostgresTaskCalendarEventStore(postgres.pool);
  });

  afterAll(async () => {
    await postgres?.dispose();
  });

  function event(taskId: string, meetingId: string | null, workspaceId: string): TaskCalendarEventInput {
    return {
      taskId,
      meetingId,
      workspaceId,
      uid: `kaki-${taskId}@kaki.local`,
      sequence: 0,
      fileId: taskId,
      state: 'synced',
      error: null,
      syncedAt: '2026-11-01T00:00:00.000Z',
      title: 'Follow up',
      description: '',
      start: '2026-11-13 10:00',
      durationMinutes: 30,
      binding: { caldavUrl: 'http://cal.test', viewBaseUrl: 'http://kaki.test' },
      secret: null,
    };
  }

  async function workspace(id: string): Promise<void> {
    if (postgres === undefined) throw new Error('POSTGRES_URL is missing');
    await postgres.pool.query(
      "insert into workspaces (id, name, kind) values ($1, 'Test team', 'team')",
      [id],
    );
  }

  async function meeting(id: string, workspaceId: string): Promise<void> {
    if (postgres === undefined) throw new Error('POSTGRES_URL is missing');
    await postgres.pool.query(
      "insert into meetings (id, workspace_id, title, kind, status) values ($1, $2, 'Planning', 'real', 'ended')",
      [id, workspaceId],
    );
  }

  it('does not re-create a follow-up after its meeting is deleted', async () => {
    if (postgres === undefined) throw new Error('POSTGRES_URL is missing');
    await workspace('workspace-meeting');
    await meeting('meeting-deleted', 'workspace-meeting');
    const record = event('task-meeting', 'meeting-deleted', 'workspace-meeting');

    expect(await store.parentExists({ meetingId: record.meetingId, workspaceId: record.workspaceId })).toBe(true);
    await store.save(record, { parentWasPersisted: true });
    expect(await store.get(record.taskId)).toMatchObject({ title: 'Follow up' });

    // What account deletion did while the calendar call was still running.
    await store.delete(record.taskId);
    await postgres.pool.query('delete from meetings where id = $1', [record.meetingId]);

    expect(await store.parentExists({ meetingId: record.meetingId, workspaceId: record.workspaceId })).toBe(false);
    await store.save(record, { parentWasPersisted: true });
    expect(await store.get(record.taskId)).toBeUndefined();
  });

  it('does not re-create a workspace follow-up after the workspace is deleted', async () => {
    if (postgres === undefined) throw new Error('POSTGRES_URL is missing');
    await workspace('workspace-deleted');
    const record = event('task-workspace', null, 'workspace-deleted');

    await store.save(record, { parentWasPersisted: true });
    expect(await store.get(record.taskId)).toBeDefined();

    await store.delete(record.taskId);
    await postgres.pool.query('delete from workspaces where id = $1', [record.workspaceId]);

    await store.save(record, { parentWasPersisted: true });
    expect(await store.get(record.taskId)).toBeUndefined();
  });

  it('still saves a cookie-only practice follow-up into the sample workspace', async () => {
    const record = event('task-practice', 'practice-without-row', SAMPLE_WORKSPACE_ID);
    expect(await store.parentExists({ meetingId: record.meetingId, workspaceId: record.workspaceId })).toBe(false);

    await store.save(record, { parentWasPersisted: false });
    expect(await store.get(record.taskId)).toMatchObject({ workspaceId: SAMPLE_WORKSPACE_ID });
  });
});
