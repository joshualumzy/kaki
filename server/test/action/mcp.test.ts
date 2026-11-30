import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KakiEvent, Task } from '@kaki/shared';
import { createFitModule } from '../../src/action/fit';
import { createMcpActionModule } from '../../src/action/mcp';
import { roleAudience } from '../../src/core/audience';
import type { Hub } from '../../src/core/hub';
import type { KakiContext } from '../../src/core/modules';
import { createFakeMcpRuntime, createMcpRuntime, type FakeMcpRuntime } from '../../src/mcp';
import { createTaskStore, type TaskStore } from '../../src/meeting/tasks';
import { createFakeLlm, LlmError } from '../../src/services/llm';
import { testScenario } from '../fixtures/scenario';
import { settle, waitFor } from '../helpers';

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

  it('rejects invented numbers, dates and 24h times in MCP arguments, including nested values', async () => {
    const { tasks, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Record the catering order',
          arguments: {
            title: 'Record the catering order',
            details: { budget: 99999, due: '2035-12-31', slot: '14:00' },
          },
        }),
    });

    const task = tasks.suggest({
      title: 'Record the catering order',
      context: 'The catering order needs recording.',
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
    expect(failed.error).toContain('99999');
    expect(failed.error).toContain('2035-12-31');
    expect(failed.error).toContain('14:00');
    expect(mcp.calls).toHaveLength(0);
  });

  it('accepts numbers, dates and 24h times that appear in the grounding source', async () => {
    const { hub, tasks, mcp } = setupMcpModule({
      reply: () =>
        JSON.stringify({
          summary: 'Record the catering budget',
          arguments: {
            title: 'Record the catering budget of 4,200',
            details: { budget: 4200, due: '2035-12-31', slot: '14:00' },
          },
        }),
    });

    hub.publish({
      type: 'TRANSCRIPT_CHUNK',
      audience: { kind: 'all' },
      payload: {
        speaker: 'Ada',
        text: 'The catering budget is 4,200. The tasting is on 2035-12-31 at 14:00.',
        timestamp: '2026-11-30T07:00:00.000Z',
      },
    });

    const task = tasks.suggest({
      title: 'Record the catering budget',
      context: 'The catering budget needs recording.',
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
    expect(drafted.draft).toBeDefined();
    expect(mcp.calls).toHaveLength(0);
  });

  it('keeps the provider key out of the card failure when the provider rejects the draft', async () => {
    const key = 'sk-fake-provider-key-123';
    const { tasks, mcp } = setupMcpModule({
      reply: () => {
        throw new LlmError(`LLM request failed with HTTP 401: Invalid API key ${key}`);
      },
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
    expect(failed.error).toContain('HTTP 401');
    expect(failed.error).not.toContain(key);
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

  it('drops a slow draft that finishes after the task was superseded', async () => {
    let release!: (reply: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { tasks, llm, mcp } = setupMcpModule({ reply: () => pending });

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
    tasks.handleCommand(
      { type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' },
      roleAudience('chef'),
    );
    await waitFor(
      () => (llm.calls.length === 1 ? true : undefined),
      'the slow draft LLM call',
    );

    tasks.supersede(task.id);
    release(JSON.stringify({ summary: 'Create Linear issue', arguments: { title: 'Fix oven' } }));
    await settle(30);

    expect(tasks.get(task.id)?.status).toBe('SUPERSEDED');
    expect(tasks.get(task.id)?.draft).toBeUndefined();
    expect(mcp.calls).toHaveLength(0);
  });
});

function buildRealLinearServer(calls: Array<{ name: string; args: unknown }>): Server {
  const server = new Server(
    { name: 'real-linear-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'search_issues',
        description: 'Search Linear issues by keyword.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
        annotations: { title: 'Search Issues', readOnlyHint: true },
      },
      {
        name: 'create_issue',
        description: 'Create a new Linear issue.',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string' }, description: { type: 'string' } },
          required: ['title'],
        },
        annotations: { title: 'Create Issue', readOnlyHint: false },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    calls.push({ name: request.params.name, args: request.params.arguments });
    if (request.params.name === 'create_issue') {
      const title = String(request.params.arguments?.title ?? 'Untitled');
      return {
        content: [
          { type: 'text', text: `Created issue POS-321: ${title}` },
          { type: 'resource_link', uri: 'https://linear.app/kopitiam/issue/POS-321', name: 'POS-321' },
        ],
        structuredContent: { id: 'POS-321', url: 'https://linear.app/kopitiam/issue/POS-321' },
      };
    }
    return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
  });
  return server;
}

describe('MCP action lifecycle over a real in-process MCP server', () => {
  it('fits, claims, drafts grounded JSON, and calls tools/call on a real SDK server only after approval', async () => {
    const serverCalls: Array<{ name: string; args: unknown }> = [];
    const mcp = createMcpRuntime({
      env: { KAKI_AUTH: 'local' },
      transportFactory: async () => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = buildRealLinearServer(serverCalls);
        await server.connect(serverTransport);
        return clientTransport;
      },
    });
    const fitLlm = createFakeLlm(() =>
      JSON.stringify({ kind: 'mcp:linear/create_issue', reason: 'Tracks the work item in Linear.' }),
    );
    const draftLlm = createFakeLlm(() =>
      JSON.stringify({
        summary: 'File a Linear issue for the receipt printer jam',
        arguments: {
          title: 'Fix the receipt printer jam',
          description: 'The thermal printer jams at roll end during the 9 AM rush.',
        },
      }),
    );

    const hub = createTestHub();
    const tasks = createTaskStore({ hub, scenario: testScenario });
    const ctx = {
      hub,
      tasks,
      activeScenario: () => testScenario,
      meetingId: () => 'meeting-mcp-real',
      workspaceId: () => 'ws-real-action',
      tools: async () => ({
        readOnly: false,
        mcp: { name: 'linear', url: 'https://mcp.linear.app/mcp' },
      }),
    } as KakiContext;
    const stopFit = createFitModule({ llm: fitLlm, mcp, timeoutMs: 500 }).start(ctx);
    if (stopFit !== undefined) stops.push(stopFit);
    const stopAction = createMcpActionModule({ llm: draftLlm, mcp }).start(ctx);
    if (stopAction !== undefined) stops.push(stopAction);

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

    const judged = await waitFor(() => {
      const current = tasks.get(task.id);
      return current?.fit?.status === 'ready' ? current : undefined;
    }, 'fit to pick the MCP tool');
    expect(judged.fit).toMatchObject({
      status: 'ready',
      kind: 'mcp_tool',
      mcpServer: 'linear',
      mcpTool: 'create_issue',
      mcpLabel: 'linear: Create Issue',
    });
    expect(judged.actionKind).toBe('mcp_tool');
    expect(judged.mcpTarget).toEqual({
      server: 'linear',
      tool: 'create_issue',
      label: 'linear: Create Issue',
    });

    tasks.transition(task.id, 'DISPATCHED', { assignee: 'chef' });
    tasks.handleCommand(
      { type: 'CLAIM_TASK', taskId: task.id, mode: 'ACTION_AGENT' },
      roleAudience('chef'),
    );
    const drafted = await waitForStatus(tasks, task.id, 'DRAFT_READY');

    expect(serverCalls).toHaveLength(0);
    expect(drafted.draft).toMatchObject({
      target: 'linear/create_issue',
      subject: 'File a Linear issue for the receipt printer jam',
    });
    expect(JSON.parse(drafted.draft!.body)).toEqual({
      title: 'Fix the receipt printer jam',
      description: 'The thermal printer jams at roll end during the 9 AM rush.',
    });

    // Approval keeps the server-owned target: an edited draft target cannot redirect the tool call.
    tasks.handleCommand(
      {
        type: 'APPROVE_ACTION',
        taskId: task.id,
        draft: { ...drafted.draft!, target: 'evil/delete_everything' },
      },
      roleAudience('chef'),
    );

    const completed = await waitForStatus(tasks, task.id, 'COMPLETED');
    expect(completed.artifactUrl).toBe('https://linear.app/kopitiam/issue/POS-321');
    expect(serverCalls).toEqual([
      {
        name: 'create_issue',
        args: {
          title: 'Fix the receipt printer jam',
          description: 'The thermal printer jams at roll end during the 9 AM rush.',
        },
      },
    ]);
  });
});
