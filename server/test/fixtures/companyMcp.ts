import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpRuntime, type McpRuntime } from '../../src/mcp';

/** One tool call the in-process MCP server received. */
export interface TestMcpCall {
  name: string;
  args: Record<string, unknown>;
}

/** One tool exposed by the in-process MCP server used in Wingman and Action tests. */
export interface TestMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  /** The tool's text result, or a function that builds it from the received arguments. */
  result?: string | ((args: Record<string, unknown>) => string);
}

/** Build a real SDK MCP server with the given tools, recording every call it receives. */
export function buildTestMcpServer(
  tools: readonly TestMcpTool[],
  calls: TestMcpCall[],
): Server {
  const server = new Server(
    { name: 'company-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: tool.readOnly },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    calls.push({ name: request.params.name, args });
    const tool = tools.find((candidate) => candidate.name === request.params.name);
    if (tool === undefined) {
      return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
    }
    const output =
      typeof tool.result === 'function'
        ? tool.result(args)
        : (tool.result ?? `Found records for ${tool.name}`);
    return { content: [{ type: 'text', text: output }] };
  });

  return server;
}

/** A real MCP runtime talking to an in-process SDK server, one fresh pair per connection. */
export function createInProcessMcpRuntime(
  tools: readonly TestMcpTool[],
  calls: TestMcpCall[],
  env: NodeJS.ProcessEnv = { KAKI_AUTH: 'local' },
): McpRuntime {
  return createMcpRuntime({
    env,
    transportFactory: async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = buildTestMcpServer(tools, calls);
      await server.connect(serverTransport);
      return clientTransport;
    },
  });
}

/** Wrap a runtime so a test can count discovery and call attempts without changing behaviour. */
export function countingMcpRuntime(runtime: McpRuntime): {
  runtime: McpRuntime;
  counts: { list: number; call: number };
} {
  const counts = { list: 0, call: 0 };
  return {
    counts,
    runtime: {
      listTools(workspaceId, tools) {
        counts.list += 1;
        return runtime.listTools(workspaceId, tools);
      },
      callTool(workspaceId, call, options) {
        counts.call += 1;
        return runtime.callTool(workspaceId, call, options);
      },
      probeHttpServer(settings, token, signal) {
        return runtime.probeHttpServer(settings, token, signal);
      },
    },
  };
}
