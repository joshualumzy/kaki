import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultMeetingSetup,
  type KakiCommand,
  type KakiEvent,
  type Role,
  type Scenario,
} from '@kaki/shared';
import type { ClientAudience } from '../../src/core/audience';
import { roleAudience } from '../../src/core/audience';
import type { Hub } from '../../src/core/hub';
import type { KakiContext } from '../../src/core/modules';
import type { TaskStore } from '../../src/meeting/tasks';
import { createMcpRuntime } from '../../src/mcp';
import type { SavedMeetingDetails } from '../../src/persist/state';
import { createFakeLlm } from '../../src/services/llm';
import type { WorkspaceTools } from '../../src/workspace/tools';
import { isoDay } from '../../src/wingman/knowledge/dates';
import { createWingmanModule } from '../../src/wingman/module';

const NOW = Date.parse('2026-11-30T02:00:00.000Z');
const TODAY = isoDay(new Date(NOW));

const scenario: Scenario = {
  id: 'test-mcp-wingman',
  organisation: 'Test Workspace',
  meetingTitle: 'Weekly chat',
  roles: [
    { id: 'chef', label: 'Chef' },
    { id: 'cashier', label: 'Cashier' },
  ],
  attendees: [
    { name: 'Ada', role: 'chef', displayName: 'Ada' },
    { name: 'Bao', role: 'cashier', displayName: 'Bao' },
  ],
  agenda: [{ title: 'Delivery', minutes: 5, canWait: false, deadline: 'today', ownerRole: 'chef' }],
};

const workspaceTools: WorkspaceTools = {
  readOnly: false,
  mcp: { name: 'kb', url: 'https://mcp.kaki.test/mcp', token: 'test-token' },
};

interface Counters {
  list: number;
  calls: Array<{ name: string; args: unknown }>;
}

function buildKnowledgeServer(counters: Counters): Server {
  const server = new Server(
    { name: 'kb-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    counters.list += 1;
    return {
      tools: [
        {
          name: 'search_docs',
          description: 'Search company documents by keyword.',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
          annotations: { title: 'Search Docs', readOnlyHint: true },
        },
        {
          name: 'create_doc',
          description: 'Create a company document.',
          inputSchema: {
            type: 'object',
            properties: { title: { type: 'string' }, body: { type: 'string' } },
            required: ['title', 'body'],
          },
          annotations: { title: 'Create Doc', readOnlyHint: false },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    counters.calls.push({ name: request.params.name, args: request.params.arguments });
    if (request.params.name === 'search_docs') {
      return {
        content: [{ type: 'text', text: 'Delivery window is 10:00 to 16:00.' }],
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: 'A write tool must never run from Wingman.' }],
    };
  });

  return server;
}

function buildRuntime(counters: Counters) {
  return createMcpRuntime({
    env: { KAKI_AUTH: 'local' },
    transportFactory: async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = buildKnowledgeServer(counters);
      await server.connect(serverTransport);
      return clientTransport;
    },
  });
}

type CommandEffect = { commit(): void | Promise<void>; cancel?(): void };
type CommandHandler = (
  command: KakiCommand,
  sender: ClientAudience,
) => void | CommandEffect | Promise<void | CommandEffect>;

interface FakeHub {
  hub: Hub;
  published: KakiEvent[];
  emit: (event: KakiEvent) => void;
  runCommand: (command: KakiCommand, sender: ClientAudience) => Promise<void>;
}

function fakeHub(): FakeHub {
  const handlers = new Set<(event: KakiEvent) => void>();
  const commandHandlers: CommandHandler[] = [];
  const published: KakiEvent[] = [];
  const hub: Hub = {
    publish(event) {
      published.push(event);
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onCommand(handler) {
      commandHandlers.push(handler as CommandHandler);
    },
    clearRetained() {},
    close() {
      handlers.clear();
    },
  };
  return {
    hub,
    published,
    emit: (event) => {
      for (const handler of handlers) handler(event);
    },
    async runCommand(command, sender) {
      for (const handler of commandHandlers) {
        const effect = await handler(command, sender);
        if (effect !== undefined && typeof effect === 'object') await effect.commit();
      }
    },
  };
}

function meetingDetails(): SavedMeetingDetails {
  return {
    meetingId: 'meeting-mcp',
    phase: 'running',
    draft: defaultMeetingSetup(scenario),
    draftTouched: false,
    holders: [
      { name: 'Ada', seat: 'chef' },
      { name: 'Bao', seat: 'cashier' },
    ],
    meetingCode: 'AB12CD',
  };
}

function transcriptLine(text: string, role: Role): KakiEvent {
  return {
    type: 'TRANSCRIPT_CHUNK',
    audience: { kind: 'all' },
    payload: {
      speaker: role === 'chef' ? 'Ada' : 'Bao',
      text,
      timestamp: '2026-11-30T02:00:00.000Z',
      speakerRole: role,
    },
  };
}

function wingmanNotes(
  events: readonly KakiEvent[],
): Array<Extract<KakiEvent, { type: 'WINGMAN_NOTE' }>> {
  return events.filter(
    (event): event is Extract<KakiEvent, { type: 'WINGMAN_NOTE' }> =>
      event.type === 'WINGMAN_NOTE',
  );
}

const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('Wingman MCP search isolation', () => {
  it('answers a member from a real in-process MCP tool and gives a guest no MCP discovery or call', async () => {
    const counters: Counters = { list: 0, calls: [] };
    const runtime = buildRuntime(counters);
    const fake = fakeHub();
    const llm = createFakeLlm(() => JSON.stringify({ parts: [] }));
    const module = createWingmanModule({
      env: {},
      llm,
      mcp: runtime,
      now: () => NOW,
      askedCheckDelayMs: 60_000,
    });
    const ctx: KakiContext = {
      hub: fake.hub,
      tasks: { list: () => [] } as unknown as TaskStore,
      activeScenario: () => scenario,
      meetingId: () => 'meeting-mcp',
      workspaceId: () => 'ws-member',
      meetingDetails,
      meetingKind: () => 'real',
      seatIsGuest: (role) => role === 'cashier',
      tools: async () => workspaceTools,
    };
    const stop = module.start(ctx);
    if (typeof stop !== 'function') throw new Error('Expected a cleanup function');
    stops.push(stop);

    fake.emit(transcriptLine('Delivery comes up tomorrow.', 'chef'));

    await fake.runCommand(
      { type: 'ASK_WINGMAN', question: 'What is the delivery window?' },
      roleAudience('chef'),
    );

    const memberAnswer = wingmanNotes(fake.published)
      .filter((event) => event.payload.kind === 'answer')
      .find((event) => event.audience.kind === 'role' && event.audience.role === 'chef');
    expect(memberAnswer?.payload.facts).toEqual([
      {
        text: 'Delivery window is 10:00 to 16:00.',
        source: 'mcp:kb/search_docs',
        date: TODAY,
      },
    ]);
    expect(memberAnswer?.payload.sources).toEqual([`mcp:kb/search_docs (${TODAY})`]);
    expect(counters.calls).toHaveLength(1);
    expect(counters.calls[0]).toMatchObject({
      name: 'search_docs',
      args: { query: 'What is the delivery window?' },
    });
    expect(counters.list).toBeGreaterThan(0);

    const listBefore = counters.list;
    await fake.runCommand(
      { type: 'ASK_WINGMAN', question: 'What is the delivery window?' },
      roleAudience('cashier'),
    );

    const guestAnswer = wingmanNotes(fake.published)
      .filter((event) => event.payload.kind === 'answer')
      .find((event) => event.audience.kind === 'role' && event.audience.role === 'cashier');
    expect(guestAnswer?.payload.text).toBe('Nothing on that in this meeting or your workspace.');
    expect(guestAnswer?.payload.facts).toBeUndefined();
    expect(guestAnswer?.payload.sources).toBeUndefined();
    expect(counters.calls).toHaveLength(1);
    expect(counters.list).toBe(listBefore);
  });

  it('tells a member the search failed when every configured MCP server is down, not "nothing on that"', async () => {
    const warns: string[] = [];
    const runtime = createMcpRuntime({
      env: { KAKI_AUTH: 'local' },
      transportFactory: async () => {
        throw new Error('connection refused');
      },
      warn: (message) => warns.push(message),
    });
    const fake = fakeHub();
    const llm = createFakeLlm(() => JSON.stringify({ parts: [] }));
    const module = createWingmanModule({
      env: {},
      llm,
      mcp: runtime,
      now: () => NOW,
      askedCheckDelayMs: 60_000,
    });
    const ctx: KakiContext = {
      hub: fake.hub,
      tasks: { list: () => [] } as unknown as TaskStore,
      activeScenario: () => scenario,
      meetingId: () => 'meeting-mcp',
      workspaceId: () => 'ws-member',
      meetingDetails,
      meetingKind: () => 'real',
      seatIsGuest: (role) => role === 'cashier',
      tools: async () => workspaceTools,
    };
    const stop = module.start(ctx);
    if (typeof stop !== 'function') throw new Error('Expected a cleanup function');
    stops.push(stop);

    fake.emit(transcriptLine('Delivery comes up tomorrow.', 'chef'));

    await fake.runCommand(
      { type: 'ASK_WINGMAN', question: 'What is the delivery window?' },
      roleAudience('chef'),
    );

    const memberAnswer = wingmanNotes(fake.published)
      .filter((event) => event.payload.kind === 'answer')
      .find((event) => event.audience.kind === 'role' && event.audience.role === 'chef');
    expect(memberAnswer?.payload.text).toBe("Couldn't search your workspace just now.");
    expect(warns.join('\n')).toContain('connection refused');
  });
});
