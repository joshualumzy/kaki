import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionDraft, KakiEvent, Task } from '@kaki/shared';
import { createActionModule, plainReason } from '../../src/action/runner';
import { roleAudience } from '../../src/core/audience';
import type { Hub } from '../../src/core/hub';
import { createTaskStore, type TaskStore } from '../../src/meeting/tasks';
import { testScenario } from '../fixtures/scenario';
import { waitFor } from '../helpers';

const stops: Array<() => void> = [];
const draft: ActionDraft = { target: 'Team wiki', subject: 'Launch notes', body: '- Build is due 20 Nov' };

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

function quietHub(): Hub {
  const listeners = new Set<(event: KakiEvent) => void>();
  return {
    publish: (event: KakiEvent) => {
      for (const listener of listeners) listener(event);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onCommand: () => {},
    clearRetained: () => {},
    close: () => {},
  };
}

function setup(draftOnly?: boolean, unconfiguredReason?: string) {
  const hub = quietHub();
  const tasks = createTaskStore({ hub, scenario: testScenario });
  const draftSpy = vi.fn(async () => draft);
  const runSpy = vi.fn(async () => 'http://artifact.test/page');
  const stop = createActionModule({
    name: 'action-test',
    kind: 'wiki_page',
    draft: draftSpy,
    run: runSpy,
    ...(unconfiguredReason === undefined ? {} : { unconfiguredReason }),
  }).start({ meetingId: () => 'meeting', workspaceId: () => 'sample-nanyang-kopi', hub, tasks, activeScenario: () => testScenario, draftOnly });
  if (stop !== undefined) stops.push(stop);
  return { tasks, draftSpy, runSpy };
}

function startTask(tasks: TaskStore): Task {
  const task = tasks.suggest({
    title: 'Fix the oven',
    context: 'The oven trips the fuse after ten minutes.',
    suggestedAssignee: 'chef',
    actionKind: 'wiki_page',
  });
  tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
  tasks.transition(task.id, 'CLAIMED', { mode: 'ACTION_AGENT' });
  return task;
}

function waitForStatus(tasks: TaskStore, id: string, status: Task['status']): Promise<Task> {
  return waitFor(
    () => {
      const task = tasks.get(id);
      return task?.status === status ? task : undefined;
    },
    `task ${id} to be ${status}`,
  );
}

describe('action runner draft-only guard', () => {
  it('still drafts a task in draftOnly mode', async () => {
    const { tasks, draftSpy, runSpy } = setup(true);
    const task = startTask(tasks);
    const ready = await waitForStatus(tasks, task.id, 'DRAFT_READY');
    expect(ready.draft).toEqual(draft);
    expect(draftSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('refuses a direct move to RUNNING before calling run, and records why', async () => {
    const { tasks, runSpy } = setup(true);
    const task = startTask(tasks);
    const ready = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.transition(ready.id, 'RUNNING');
    const failed = await waitForStatus(tasks, ready.id, 'FAILED');

    expect(failed.error).toContain('KAKI_DRAFT_ONLY');
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('refuses an approved draft before calling run', async () => {
    const { tasks, runSpy } = setup(true);
    const task = startTask(tasks);
    const ready = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.handleCommand({ type: 'APPROVE_ACTION', taskId: ready.id, draft: ready.draft! }, roleAudience('chef'));
    const failed = await waitForStatus(tasks, ready.id, 'FAILED');

    expect(failed.error).toContain('KAKI_DRAFT_ONLY');
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('refuses a retry that would move back to RUNNING with the existing draft', async () => {
    const { tasks, runSpy } = setup(true);
    const task = startTask(tasks);
    const ready = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.transition(ready.id, 'RUNNING');
    await waitForStatus(tasks, ready.id, 'FAILED');
    tasks.handleCommand({ type: 'RETRY_ACTION', taskId: ready.id, draft: ready.draft! }, roleAudience('chef'));
    await waitForStatus(tasks, ready.id, 'FAILED');

    expect(runSpy).not.toHaveBeenCalled();
  });

  it('runs normally when draftOnly is off', async () => {
    const { tasks, runSpy } = setup();
    const task = startTask(tasks);
    const ready = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.transition(ready.id, 'RUNNING');
    const done = await waitForStatus(tasks, ready.id, 'COMPLETED');

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(done.artifactUrl).toBe('http://artifact.test/page');
  });
});

describe('action runner prefilled draft guard', () => {
  it('never re-drafts a task that was claimed with a draft already filled in', async () => {
    const { tasks, draftSpy, runSpy } = setup();
    const task = tasks.suggestWithPurpose(
      {
        title: 'Publish meeting minutes to the team wiki',
        context: 'The end-of-meeting minutes, already written.',
        suggestedAssignee: 'chef',
        actionKind: 'wiki_page',
      },
      'meeting_minutes',
    );
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.transition(task.id, 'CLAIMED', {
      mode: 'ACTION_AGENT',
      draft: { target: 'Team wiki', subject: 'Meeting minutes', body: '# Minutes' },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(draftSpy).not.toHaveBeenCalled();
    expect(tasks.get(task.id)?.draft?.body).toBe('# Minutes');

    const ready = tasks.transition(task.id, 'DRAFT_READY');
    tasks.transition(ready.id, 'RUNNING');
    const done = await waitForStatus(tasks, ready.id, 'COMPLETED');
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(done.artifactUrl).toBe('http://artifact.test/page');
  });
});

describe('action runner unconfigured tool guard', () => {
  it('fails a claimed task before drafting when its tool is not configured', async () => {
    const reason = 'The wiki is not configured: set WIKI_URL, WIKI_ADMIN_EMAIL and WIKI_ADMIN_PASSWORD';
    const { tasks, draftSpy, runSpy } = setup(undefined, reason);
    const task = startTask(tasks);
    const failed = await waitForStatus(tasks, task.id, 'FAILED');

    expect(failed.error).toBe(reason);
    expect(draftSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });
});

describe('plainReason error categories', () => {
  it.each([
    ['ECONNREFUSED', new Error('connect ECONNREFUSED 127.0.0.1:1025')],
    ['ENOTFOUND', new Error('getaddrinfo ENOTFOUND mailpit.local')],
    [
      'EHOSTUNREACH in cause',
      new TypeError('fetch failed', { cause: new Error('connect EHOSTUNREACH 10.0.0.8:80') }),
    ],
  ])('claims nothing was sent only on definite pre-connection error (%s)', (_label, error) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(plainReason(error, 'The mail server')).toBe(
      "Couldn't reach the mail server. Nothing was sent. Press Retry.",
    );
  });

  it.each([
    ['ETIMEDOUT', new Error('connect ETIMEDOUT 10.0.0.8:1025')],
    ['ECONNRESET', new Error('read ECONNRESET')],
    [
      'UND_ERR_HEADERS_TIMEOUT code',
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
      }),
    ],
    ['TimeoutError', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['timed out message', new Error('Request timed out after 10000 ms')],
  ])('warns against duplicate sends on ambiguous timeout or reset (%s)', (_label, error) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(plainReason(error, 'Gitea')).toBe(
      "Lost contact with Gitea before it confirmed. Check Gitea before pressing Retry so it isn't sent twice.",
    );
  });

  it('asks the person to check the service on other errors instead of claiming nothing was sent', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(plainReason(new Error('550 mailbox unavailable'), 'the mail server')).toBe(
      'Something went wrong with the mail server. Check the mail server before pressing Retry.',
    );
    expect(plainReason(new TypeError('fetch failed'), 'Mattermost')).toBe(
      'Something went wrong with Mattermost. Check Mattermost before pressing Retry.',
    );
  });
});
