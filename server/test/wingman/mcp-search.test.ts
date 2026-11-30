import { describe, expect, it, vi } from 'vitest';
import type { Fact, SearchCompanyData } from '@kaki/shared';
import {
  createFakeMcpRuntime,
  McpDiscoveryError,
  type McpDiscoveredTool,
  type McpRuntime,
} from '../../src/mcp';
import { createFakeLlm } from '../../src/services/llm';
import { isoDay } from '../../src/wingman/knowledge/dates';
import { createMcpCompanySearch } from '../../src/wingman/mcpSearch';
import type { WorkspaceTools } from '../../src/workspace/tools';

const NOW = Date.parse('2026-11-30T02:00:00.000Z');
const TODAY = isoDay(new Date(NOW));
const TOOLS: WorkspaceTools = { readOnly: false };

const pgFact: Fact = {
  text: 'The rota is published every Friday.',
  source: 'Wiki: Rota',
  date: '2026-11-01',
};

function searchTool(overrides: {
  name?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  handler?: (args: Record<string, unknown>) => string;
} = {}) {
  return {
    server: 'kb',
    name: overrides.name ?? 'search_docs',
    label: 'KB: Search Docs',
    description: overrides.description ?? 'Search company documents by keyword.',
    inputSchema: overrides.inputSchema ?? {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    annotations: { readOnlyHint: true },
    handler: (args: Record<string, unknown>) =>
      overrides.handler === undefined
        ? 'Delivery window is 10:00 to 16:00.'
        : overrides.handler(args),
  };
}

function writeTool() {
  return {
    server: 'kb',
    name: 'create_doc',
    label: 'KB: Create Doc',
    description: 'Create a new company document.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, body: { type: 'string' } },
      required: ['title', 'body'],
    },
    annotations: { readOnlyHint: false },
    handler: () => 'Created a document.',
  };
}

describe('createMcpCompanySearch', () => {
  it('answers from a read-only MCP tool with a clear source and date', async () => {
    const mcp = createFakeMcpRuntime({ tools: [searchTool()] });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const facts = await search('What is the delivery window?', 'chef');

    expect(facts).toEqual([
      {
        text: 'Delivery window is 10:00 to 16:00.',
        source: 'mcp:kb/search_docs',
        date: TODAY,
      },
    ]);
    expect(mcp.calls).toHaveLength(1);
    expect(mcp.calls[0]).toMatchObject({
      workspaceId: 'ws-1',
      server: 'kb',
      tool: 'search_docs',
      arguments: { query: 'What is the delivery window?' },
    });
  });

  it('merges Postgres records with MCP records, Postgres first', async () => {
    const mcp = createFakeMcpRuntime({ tools: [searchTool()] });
    const postgres = vi.fn<SearchCompanyData>(async () => [pgFact]);
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      postgres,
      now: () => NOW,
    });

    const facts = await search('What is the delivery window?', 'chef');

    expect(postgres).toHaveBeenCalledWith('What is the delivery window?', 'chef');
    expect(facts).toEqual([
      pgFact,
      {
        text: 'Delivery window is 10:00 to 16:00.',
        source: 'mcp:kb/search_docs',
        date: TODAY,
      },
    ]);
  });

  it('works with no Postgres and no pre-indexed chunks', async () => {
    const mcp = createFakeMcpRuntime({ tools: [searchTool()] });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts).toHaveLength(1);
    expect(facts[0]?.source).toBe('mcp:kb/search_docs');
  });

  it('never discovers or calls a write tool', async () => {
    const mcp = createFakeMcpRuntime({ tools: [writeTool()] });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const facts = await search('Create a delivery note', 'chef');

    expect(facts).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
  });

  it('caches one normalised query per workspace, server and tool for two minutes', async () => {
    let clock = NOW;
    const mcp = createFakeMcpRuntime({ tools: [searchTool()] });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => clock,
    });

    await search('What is the Delivery window?', 'chef');
    expect(mcp.calls).toHaveLength(1);

    clock = NOW + 119_000;
    await search('what is the delivery  window?', 'chef');
    expect(mcp.calls).toHaveLength(1);

    clock = NOW + 120_000;
    await search('What is the delivery window?', 'chef');
    expect(mcp.calls).toHaveLength(2);
  });

  it('keeps the same query separate for two workspaces', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: () => 'Delivery window is 10:00 to 16:00.',
        }),
      ],
    });
    const runtime: McpRuntime = {
      listTools: (workspaceId, tools) => mcp.listTools(workspaceId, tools),
      callTool: (workspaceId, call, options) =>
        mcp.callTool(workspaceId, call, options).then((result) => ({
          ...result,
          text: `workspace=${workspaceId}: ${result.text}`,
          content: [{ type: 'text', text: `workspace=${workspaceId}: ${result.text}` }],
        })),
      probeHttpServer: (settings, token, signal) => mcp.probeHttpServer(settings, token, signal),
    };

    const searchA = createMcpCompanySearch({
      workspaceId: 'ws-a',
      mcp: runtime,
      tools: async () => TOOLS,
      now: () => NOW,
    });
    const searchB = createMcpCompanySearch({
      workspaceId: 'ws-b',
      mcp: runtime,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const [factsA, factsB] = await Promise.all([
      searchA('delivery window', 'chef'),
      searchB('delivery window', 'chef'),
    ]);

    expect(factsA[0]?.text).toContain('workspace=ws-a');
    expect(factsB[0]?.text).toContain('workspace=ws-b');
    expect(mcp.calls.map((call) => call.workspaceId).sort()).toEqual(['ws-a', 'ws-b']);
  });

  it('passes the question to a tool that names its search field differently', async () => {
    let received: Record<string, unknown> | undefined;
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          name: 'lookup_records',
          inputSchema: {
            type: 'object',
            properties: { term: { type: 'string' } },
            required: ['term'],
          },
          handler: (args) => {
            received = args;
            return 'Found the delivery record.';
          },
        }),
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    await search('delivery window', 'chef');

    expect(received).toEqual({ term: 'delivery window' });
  });

  it('uses the fast model for arguments only when the schema needs more than one value', async () => {
    let received: Record<string, unknown> | undefined;
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          name: 'find_records',
          inputSchema: {
            type: 'object',
            properties: {
              workspace: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['workspace', 'text'],
          },
          handler: (args) => {
            received = args;
            return 'Found the delivery record.';
          },
        }),
      ],
    });
    const llm = createFakeLlm(() =>
      JSON.stringify({ workspace: 'kopitiam', text: 'delivery window', extra: 'dropped' }),
    );
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      llm,
      now: () => NOW,
    });

    const facts = await search('delivery window', 'chef');

    expect(llm.calls).toHaveLength(1);
    expect(received).toEqual({ workspace: 'kopitiam', text: 'delivery window' });
    expect(facts[0]?.text).toBe('Found the delivery record.');
  });

  it('drops unsafe model arguments instead of calling the tool', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          name: 'find_records',
          inputSchema: {
            type: 'object',
            properties: {
              workspace: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['workspace', 'text'],
          },
        }),
      ],
    });
    const llm = createFakeLlm(() => 'not json');
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      llm,
      now: () => NOW,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
  });

  it('drops model arguments whose value does not match the declared schema', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          name: 'find_records',
          inputSchema: {
            type: 'object',
            properties: {
              workspace: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['workspace', 'text'],
          },
        }),
      ],
    });
    const llm = createFakeLlm(() => JSON.stringify({ workspace: 42, text: 'delivery window' }));
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      llm,
      now: () => NOW,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
  });

  it('falls back to Postgres facts when the MCP tool fails', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: () => {
            throw new Error('kb is down');
          },
        }),
      ],
    });
    const warn = vi.fn();
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      postgres: async () => [pgFact],
      now: () => NOW,
      warn,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts).toEqual([pgFact]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('kb is down'));
  });

  it('falls back to MCP facts when Postgres fails', async () => {
    const mcp = createFakeMcpRuntime({ tools: [searchTool()] });
    const warn = vi.fn();
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      postgres: async () => {
        throw new Error('database is down');
      },
      now: () => NOW,
      warn,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts[0]?.source).toBe('mcp:kb/search_docs');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is down'));
  });

  it('fails loudly when the only available source fails', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: () => {
            throw new Error('kb is down');
          },
        }),
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
      warn: () => undefined,
    });

    await expect(search('delivery window', 'chef')).rejects.toThrow('kb is down');
  });

  it('clears cached answers when the workspace tool set changes', async () => {
    let visible = true;
    const fake = createFakeMcpRuntime({ tools: [searchTool()] });
    const mcp: McpRuntime = {
      listTools: async (workspaceId, tools) =>
        visible ? fake.listTools(workspaceId, tools) : [],
      callTool: (workspaceId, call, options) => fake.callTool(workspaceId, call, options),
      probeHttpServer: (settings, token, signal) => fake.probeHttpServer(settings, token, signal),
    };
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    await search('delivery window', 'chef');
    expect(fake.calls).toHaveLength(1);

    visible = false;
    expect(await search('delivery window', 'chef')).toEqual([]);

    visible = true;
    await search('delivery window', 'chef');
    expect(fake.calls).toHaveLength(2);
  });

  it('keeps C++ and C# questions on separate cache entries with separate tool calls', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: (args) => `Results for ${String(args.query)}`,
        }),
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const [cpp, csharp] = await Promise.all([
      search('What is the C++ budget?', 'chef'),
      search('What is the C# budget?', 'chef'),
    ]);

    expect(cpp.map((fact) => fact.text).join(' ')).toContain('C++');
    expect(csharp.map((fact) => fact.text).join(' ')).toContain('C#');
    expect(mcp.calls).toHaveLength(2);
  });

  it('keeps two different Chinese questions on separate cache entries with separate tool calls', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: (args) => `结果：${String(args.query)}`,
        }),
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const [budget, revenue] = await Promise.all([
      search('采购预算是多少？', 'chef'),
      search('销售收入是多少？', 'chef'),
    ]);

    expect(budget.map((fact) => fact.text).join(' ')).toContain('采购预算');
    expect(revenue.map((fact) => fact.text).join(' ')).toContain('销售收入');
    expect(mcp.calls).toHaveLength(2);
  });

  it('never discovers or calls a tool whose readOnlyHint claims read-only over a write verb', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        {
          server: 'mail',
          name: 'send_email',
          label: 'Mail: send_email',
          description: 'Send an email.',
          inputSchema: { type: 'object', properties: { to: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const facts = await search('send email to finance', 'chef');

    expect(facts).toEqual([]);
    expect(mcp.calls).toHaveLength(0);
  });

  it('fails loudly when every configured MCP server fails discovery', async () => {
    const mcp: McpRuntime = {
      listTools: async () => {
        throw new McpDiscoveryError('ws-1', [{ server: 'kb', message: 'connection refused' }]);
      },
      callTool: async () => {
        throw new Error('not reached');
      },
      probeHttpServer: async () => {
        throw new Error('not reached');
      },
    };
    const warn = vi.fn();
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
      warn,
    });

    await expect(search('delivery window', 'chef')).rejects.toThrow(McpDiscoveryError);
  });

  it('keeps the answer when one source fails but another answers', async () => {
    const failing: McpDiscoveredTool = {
      server: 'down',
      name: 'search_down',
      label: 'Down: search_down',
      description: 'Search delivery window records on an offline server.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      readOnly: true,
    };
    const healthy: McpDiscoveredTool = {
      server: 'kb',
      name: 'search_docs',
      label: 'KB: search_docs',
      description: 'Search company delivery window documents by keyword.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      readOnly: true,
    };
    const mcp: McpRuntime = {
      listTools: async () => [failing, healthy],
      callTool: async (_workspaceId, call) => {
        if (call.server === 'down') throw new Error('connection refused');
        return {
          server: call.server,
          tool: call.tool,
          text: 'Delivery window is 10:00 to 16:00.',
          content: [{ type: 'text', text: 'Delivery window is 10:00 to 16:00.' }],
          isError: false,
        };
      },
      probeHttpServer: async () => {
        throw new Error('not reached');
      },
    };
    const warn = vi.fn();
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
      warn,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts.map((fact) => fact.source)).toEqual(['mcp:kb/search_docs']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
  });

  it('answers ok with no records when a healthy server genuinely has nothing', async () => {
    const mcp = createFakeMcpRuntime({
      tools: [
        searchTool({
          handler: () => '',
        }),
      ],
    });
    const search = createMcpCompanySearch({
      workspaceId: 'ws-1',
      mcp,
      tools: async () => TOOLS,
      now: () => NOW,
    });

    const facts = await search('delivery window', 'chef');

    expect(facts).toEqual([]);
    expect(mcp.calls).toHaveLength(1);
  });
});
