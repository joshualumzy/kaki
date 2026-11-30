import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KakiEvent, Task } from '@kaki/shared';
import { createMcpActionModule } from '../../src/action/mcp';
import { roleAudience } from '../../src/core/audience';
import type { Hub } from '../../src/core/hub';
import type { KakiContext } from '../../src/core/modules';
import { createFakeMcpRuntime, type FakeMcpRuntime } from '../../src/mcp';
import { createTaskStore, type TaskStore } from '../../src/meeting/tasks';
import { createFakeLlm } from '../../src/services/llm';
import { testScenario } from '../fixtures/scenario';
import { waitFor } from '../helpers';

const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

function createTestHub(): Hub {
  const listeners = new Set<(event: KakiEvent) => void>();
  return {
    publish(event) {
      for (const listener of listeners) listener(event);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onCommand: () => {},
    clearRetained: () => {},
    close: () => listeners.clear(),
  };
}

function waitForStatus(tasks: TaskStore, id: string, status: Task['status']): Promise<Task> {
  return waitFor(
    () => {
      const task = tasks.get(id);
      return task?.status === status ? task : undefined;
    },
    `task ${id} to reach ${status}`,
  );
}

function setupMcpModule(options: {
  reply: () => string | Promise<string>;
  mcp?: FakeMcpRuntime;
  draftOnly?: boolean;
}) {
  const hub = createTestHub();
  const tasks = createTaskStore({ hub, scenario: testScenario });
  const llm = createFakeLlm(options.reply);
  const mcp =
    options.mcp ??
    createFakeMcpRuntime({
      tools: [
        {
          server: 'linear',
          name: 'create_issue',
          label: 'Linear: Create Issue',
          description: 'Create a Linear issue.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              notifyEmail: { type: 'string' },
            },
            required: ['title'],
          },
          annotations: { readOnlyHint: false },
          handler: async (args) => ({
            text: `Created POS-108: ${String(args.title)}`,
            artifactUrl: 'https://linear.app/kopitiam/issue/POS-108',
          }),
        },
        {
          server: 'ops',
          name: 'trigger_sync',
          label: 'Ops Sync',
          description: 'Trigger an internal sync without returning a URL.',
          inputSchema: {
            type: 'object',
            properties: { scope: { type: 'string' } },
            required: ['scope'],
          },
          annotations: { readOnlyHint: false },
          handler: async () => ({
            text: 'Sync completed with 0 warnings.',
          }),
        },
      ],
    });

  const ctx = {
    hub,
    tasks,
    activeScenario: () => testScenario,
    meetingId: () => 'meeting-mcp-1',
    workspaceId: () => 'ws-team-1',
    draftOnly: options.draftOnly,
    tools: async () => ({ readOnly: false }),
  } as KakiContext;

  const stop = createMcpActionModule({ llm, mcp }).start(ctx);
  if (stop !== undefined) stops.push(stop);

  return { hub, tasks, llm, mcp };
}

describe('MCP action module', () => {
  it('drafts grounded JSON arguments from transcript + decision and executes tools/call only after approval', async () => {
    const { hub, tasks, llm, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Create a Linear issue for the 9 AM receipt printer jam',
          arguments: {
            title: 'Fix receipt printer jam before 9 AM rush',
            description: 'Thermal printer jams at roll end during the 9 AM rush.',
          },
        }),
    });

    hub.publish({
      type: 'TRANSCRIPT_CHUNK',
      audience: { kind: 'all' },
      payload: {
        speaker: 'Ada',
        text: 'The thermal printer jams at roll end during the 9 AM rush.',
        timestamp: '2026-11-30T07:00:00.000Z',
      },
    });

    const task = tasks.suggest({
      title: 'File issue for receipt printer jam',
      context: 'Track the thermal printer jam.',
      decisionSource: 'We will file an issue for the receipt printer jam.',
      suggestedAssignee: 'chef',
    });
    tasks.setActionFit(task.id, {
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'linear',
      mcpTool: 'create_issue',
      mcpLabel: 'Linear: Create Issue',
      reason: 'Tracks work items in Linear.',
    });
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand({ type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' }, roleAudience('chef'));

    const drafted = await waitForStatus(tasks, task.id, 'DRAFT_READY');
    expect(mcp.calls).toHaveLength(0);
    expect(drafted.draft).toEqual({
      target: 'linear/create_issue',
      subject: 'Create a Linear issue for the 9 AM receipt printer jam',
      body: JSON.stringify(
        {
          title: 'Fix receipt printer jam before 9 AM rush',
          description: 'Thermal printer jams at roll end during the 9 AM rush.',
        },
        null,
        2,
      ),
    });
    expect(llm.calls[0]?.map((m) => m.content).join('\n')).toContain('"notifyEmail"');

    tasks.handleCommand(
      { type: 'APPROVE_ACTION', taskId: task.id, draft: drafted.draft! },
      roleAudience('chef'),
    );

    const completed = await waitForStatus(tasks, task.id, 'COMPLETED');
    expect(completed.artifactUrl).toBe('https://linear.app/kopitiam/issue/POS-108');
    expect(mcp.calls).toEqual([
      {
        workspaceId: 'ws-team-1',
        server: 'linear',
        tool: 'create_issue',
        arguments: {
          title: 'Fix receipt printer jam before 9 AM rush',
          description: 'Thermal printer jams at roll end during the 9 AM rush.',
        },
      },
    ]);
  });

  it('rejects ungrounded clock times or invented emails in MCP string arguments', async () => {
    const { tasks, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Create Linear issue',
          arguments: {
            title: 'Fix oven before 4:30 PM',
            notifyEmail: 'invented@vendor.example',
          },
        }),
    });

    const task = tasks.suggest({
      title: 'Fix oven',
      context: 'The oven trips the fuse.',
      suggestedAssignee: 'chef',
    });
    tasks.setActionFit(task.id, {
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'linear',
      mcpTool: 'create_issue',
      reason: 'Issue.',
    });
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand({ type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' }, roleAudience('chef'));

    const failed = await waitForStatus(tasks, task.id, 'FAILED');
    expect(failed.error).toContain('4:30 PM');
    expect(failed.error).toContain('invented@vendor.example');
    expect(mcp.calls).toHaveLength(0);
  });

  it('fails with "The tool arguments must be valid JSON." if the user edits invalid JSON before approving', async () => {
    const { tasks, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Create Linear issue',
          arguments: { title: 'Fix oven' },
        }),
    });

    const task = tasks.suggest({
      title: 'Fix oven',
      context: 'The oven trips the fuse.',
      suggestedAssignee: 'chef',
    });
    tasks.setActionFit(task.id, {
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'linear',
      mcpTool: 'create_issue',
      reason: 'Issue.',
    });
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand({ type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' }, roleAudience('chef'));
    const drafted = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.handleCommand(
      {
        type: 'APPROVE_ACTION',
        taskId: task.id,
        draft: { ...drafted.draft!, body: '{broken json' },
      },
      roleAudience('chef'),
    );

    const failed = await waitForStatus(tasks, task.id, 'FAILED');
    expect(failed.error).toBe('The tool arguments must be valid JSON.');
    expect(mcp.calls).toHaveLength(0);
  });

  it('completes cleanly with empty artifactUrl when the MCP tool returns no URL', async () => {
    const { tasks, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Trigger menu sync',
          arguments: { scope: 'menu' },
        }),
    });

    const task = tasks.suggest({
      title: 'Trigger menu sync',
      context: 'Sync the menu items.',
      suggestedAssignee: 'chef',
    });
    tasks.setActionFit(task.id, {
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'ops',
      mcpTool: 'trigger_sync',
      mcpLabel: 'Ops Sync',
      reason: 'Runs the sync.',
    });
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand({ type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' }, roleAudience('chef'));
    const drafted = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.handleCommand(
      { type: 'APPROVE_ACTION', taskId: task.id, draft: drafted.draft! },
      roleAudience('chef'),
    );

    const completed = await waitForStatus(tasks, task.id, 'COMPLETED');
    expect(completed.artifactUrl).toBe('');
    expect(mcp.calls).toHaveLength(1);
  });

  it('refuses to call mcp.callTool when draftOnly (KAKI_DRAFT_ONLY=1) is enabled', async () => {
    const { tasks, mcp } = setupMcpModule({
      draftOnly: true,
      reply: () =>
        JSON.stringify({
          summary: 'Create Linear issue',
          arguments: { title: 'Fix oven' },
        }),
    });

    const task = tasks.suggest({
      title: 'Fix oven',
      context: 'The oven trips the fuse.',
      suggestedAssignee: 'chef',
    });
    tasks.setActionFit(task.id, {
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'linear',
      mcpTool: 'create_issue',
      reason: 'Issue.',
    });
    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand({ type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' }, roleAudience('chef'));
    const drafted = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    tasks.handleCommand(
      { type: 'APPROVE_ACTION', taskId: task.id, draft: drafted.draft! },
      roleAudience('chef'),
    );

    const failed = await waitForStatus(tasks, task.id, 'FAILED');
    expect(failed.error).toContain('KAKI_DRAFT_ONLY=1');
    expect(mcp.calls).toHaveLength(0);
  });
});
