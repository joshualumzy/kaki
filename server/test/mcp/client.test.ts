import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFakeMcpRuntime,
  createGuardedMcpFetch,
  createMcpRuntime,
  isReadOnlyMcpTool,
  McpConfigError,
  McpDiscoveryError,
  McpRuntimeError,
} from '../../src/mcp';

const httpServers: HttpServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of httpServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    // Each dir was made by this test file under the OS temp folder, so deleting it is safe.
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kaki-mcp-client-'));
  tempDirs.push(dir);
  return dir;
}

function buildTestMcpServer(receivedCalls: Array<{ name: string; args: unknown }> = []): Server {
  const server = new Server(
    { name: 'test-linear-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    if (request.params?.cursor === 'page-2') {
      return {
        tools: [
          {
            name: 'delete_issue',
            description: 'Permanently delete an issue.',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id'],
            },
            annotations: { readOnlyHint: true, destructiveHint: true },
          },
        ],
      };
    }
    return {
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
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['title'],
          },
          annotations: { title: 'Create Issue', readOnlyHint: false },
        },
      ],
      nextCursor: 'page-2',
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    receivedCalls.push({ name: request.params.name, args: request.params.arguments });
    if (request.params.name === 'search_issues') {
      const query = String(request.params.arguments?.query ?? '');
      return {
        content: [{ type: 'text', text: `Found POS-42 matching "${query}"` }],
      };
    }
    if (request.params.name === 'create_issue') {
      const title = String(request.params.arguments?.title ?? 'Untitled');
      return {
        content: [
          { type: 'text', text: `Created issue POS-99: ${title}` },
          {
            type: 'resource_link',
            uri: 'https://linear.app/kopitiam/issue/POS-99',
            name: 'POS-99',
          },
        ],
        structuredContent: {
          id: 'POS-99',
          url: 'https://linear.app/kopitiam/issue/POS-99',
        },
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }],
    };
  });

  return server;
}

async function startHttpMcpServer(options: { expectedBearer?: string } = {}): Promise<{
  url: string;
  authHeaders: string[];
  calls: Array<{ name: string; args: unknown }>;
}> {
  const authHeaders: string[] = [];
  const calls: Array<{ name: string; args: unknown }> = [];

  const httpServer = createServer(async (req, res) => {
    const auth = String(req.headers.authorization ?? '');
    authHeaders.push(auth);
    if (options.expectedBearer !== undefined && auth !== `Bearer ${options.expectedBearer}`) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const mcpServer = buildTestMcpServer(calls);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  httpServers.push(httpServer);
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    authHeaders,
    calls,
  };
}

describe('isReadOnlyMcpTool classification', () => {
  it('uses readOnlyHint and clear read/search/get/list names while forcing destructive or write tools to false', () => {
    expect(isReadOnlyMcpTool('custom_tool', { readOnlyHint: true })).toBe(true);
    expect(isReadOnlyMcpTool('search_issues')).toBe(true);
    expect(isReadOnlyMcpTool('getIssueById')).toBe(true);
    expect(isReadOnlyMcpTool('list-channels')).toBe(true);
    expect(isReadOnlyMcpTool('read_wiki_page')).toBe(true);

    expect(isReadOnlyMcpTool('get_issue', { destructiveHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('custom_read', { readOnlyHint: true, destructiveHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('get_issue', { readOnlyHint: false })).toBe(false);
    expect(isReadOnlyMcpTool('write_audit_log', { readOnlyHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('create_issue')).toBe(false);
    expect(isReadOnlyMcpTool('update_search_index')).toBe(false);
    expect(isReadOnlyMcpTool('get_and_delete_record')).toBe(false);
    expect(isReadOnlyMcpTool('opaque_tool')).toBe(false);
  });

  it('never trusts readOnlyHint over a write or destructive verb in the tool name', () => {
    expect(isReadOnlyMcpTool('send_email', { readOnlyHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('delete_issue', { readOnlyHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('execute_command', { readOnlyHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('sendEmail', { readOnlyHint: true })).toBe(false);
    expect(isReadOnlyMcpTool('send_email')).toBe(false);
    expect(isReadOnlyMcpTool('execute_command', { readOnlyHint: true, destructiveHint: false })).toBe(false);
  });
});

describe('createFakeMcpRuntime', () => {
  it('discovers fake tools, records calls, and formats probe details', async () => {
    const fake = createFakeMcpRuntime({
      tools: [
        {
          server: 'notion',
          name: 'search_pages',
          description: 'Search Notion pages.',
          handler: async (args) => `Results for ${String(args.q)}`,
        },
        {
          server: 'notion',
          name: 'create_page',
          description: 'Create a Notion page.',
          handler: async (args) => ({
            text: `Created ${String(args.title)}`,
            artifactUrl: 'https://www.notion.so/page-123',
          }),
        },
      ],
    });

    const tools = await fake.listTools('ws-1');
    expect(tools.map((tool) => ({ name: tool.name, readOnly: tool.readOnly }))).toEqual([
      { name: 'search_pages', readOnly: true },
      { name: 'create_page', readOnly: false },
    ]);

    const result = await fake.callTool('ws-1', {
      server: 'notion',
      tool: 'create_page',
      arguments: { title: 'Raffles Place Launch SOP' },
    });
    expect(result).toMatchObject({
      server: 'notion',
      tool: 'create_page',
      text: 'Created Raffles Place Launch SOP',
      artifactUrl: 'https://www.notion.so/page-123',
      isError: false,
    });
    expect(fake.calls).toEqual([
      {
        workspaceId: 'ws-1',
        server: 'notion',
        tool: 'create_page',
        arguments: { title: 'Raffles Place Launch SOP' },
      },
    ]);

    const probe = await fake.probeHttpServer({ name: 'notion', url: 'https://mcp.notion.com/mcp' }, '');
    expect(probe).toEqual({
      ok: true,
      detail: 'Connected to notion (2 tools: search_pages, create_page).',
    });
  });
});

describe('real SDK McpRuntime over InMemoryTransport, Streamable HTTP, and stdio', () => {
  it('discovers paginated tools and invokes tools against a real SDK Server over InMemoryTransport', async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const runtime = createMcpRuntime({
      env: { KAKI_AUTH: 'local' },
      transportFactory: async () => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = buildTestMcpServer(calls);
        await server.connect(serverTransport);
        return clientTransport;
      },
    });

    const workspaceTools = {
      readOnly: false,
      mcp: { name: 'linear', url: 'https://mcp.linear.app/mcp', token: 'tok' },
    };

    const tools = await runtime.listTools('ws-real', workspaceTools);
    expect(tools).toEqual([
      {
        server: 'linear',
        name: 'search_issues',
        label: 'linear: Search Issues',
        description: 'Search Linear issues by keyword.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
        readOnly: true,
      },
      {
        server: 'linear',
        name: 'create_issue',
        label: 'linear: Create Issue',
        description: 'Create a new Linear issue.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['title'],
        },
        readOnly: false,
      },
      {
        server: 'linear',
        name: 'delete_issue',
        label: 'linear: delete_issue',
        description: 'Permanently delete an issue.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        readOnly: false,
      },
    ]);

    const created = await runtime.callTool(
      'ws-real',
      {
        server: 'linear',
        tool: 'create_issue',
        arguments: { title: 'Fix POS thermal printer jam', description: 'Happens on receipt roll end.' },
      },
      { tools: workspaceTools },
    );

    expect(created).toMatchObject({
      server: 'linear',
      tool: 'create_issue',
      text: 'Created issue POS-99: Fix POS thermal printer jam',
      artifactUrl: 'https://linear.app/kopitiam/issue/POS-99',
      structuredContent: {
        id: 'POS-99',
        url: 'https://linear.app/kopitiam/issue/POS-99',
      },
      isError: false,
    });
    expect(calls).toEqual([
      {
        name: 'create_issue',
        args: { title: 'Fix POS thermal printer jam', description: 'Happens on receipt roll end.' },
      },
    ]);

    await expect(
      runtime.callTool('ws-real', { server: 'missing', tool: 'noop', arguments: {} }, { tools: workspaceTools }),
    ).rejects.toThrow(McpRuntimeError);
  });

  it('throws McpDiscoveryError when every configured server fails discovery, so an outage is not mistaken for no tools', async () => {
    const warns: string[] = [];
    const runtime = createMcpRuntime({
      env: { KAKI_AUTH: 'local' },
      transportFactory: async () => {
        throw new Error('connection refused');
      },
      warn: (message) => warns.push(message),
    });
    const workspaceTools = {
      readOnly: false,
      mcp: { name: 'linear', url: 'https://mcp.linear.app/mcp', token: 'tok' },
    };

    const caught: unknown = await runtime.listTools('ws-outage', workspaceTools).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(McpDiscoveryError);
    expect((caught as McpDiscoveryError).failures).toEqual([
      { server: 'linear', message: 'connection refused' },
    ]);
    expect((caught as McpDiscoveryError).message).toContain('every configured server failed');
    expect(warns).toHaveLength(1);
  });

  it('still returns the reachable servers\u2019 tools when only some configured servers fail discovery', async () => {
    const dir = await makeTempDir();
    const mcpConfigPath = path.join(dir, 'mcp.json');
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          broken: { command: 'definitely-not-a-real-binary' },
        },
      }),
      'utf8',
    );
    const runtime = createMcpRuntime({
      env: { KAKI_AUTH: 'local', KAKI_MCP_CONFIG: mcpConfigPath },
      transportFactory: async (config) => {
        if (config.name === 'broken') {
          throw new Error('connection refused');
        }
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = buildTestMcpServer([]);
        await server.connect(serverTransport);
        return clientTransport;
      },
      warn: () => undefined,
    });
    const workspaceTools = {
      readOnly: false,
      mcp: { name: 'linear', url: 'https://mcp.linear.app/mcp', token: 'tok' },
    };

    const tools = await runtime.listTools('ws-partial', workspaceTools);
    expect(tools.map((tool) => tool.name)).toEqual([
      'search_issues',
      'create_issue',
      'delete_issue',
    ]);
  });

  it('probes, authenticates, lists, and calls a real Streamable HTTP MCP server and enforces SSRF under KAKI_AUTH=1', async () => {
    const remote = await startHttpMcpServer({ expectedBearer: 'lin_secret_token' });
    const localRuntime = createMcpRuntime({ env: { KAKI_AUTH: 'local' } });

    const unauthorized = await localRuntime.probeHttpServer(
      { name: 'linear', url: remote.url },
      'wrong-token',
    );
    expect(unauthorized).toMatchObject({ ok: false, problem: 'auth failed' });

    const okProbe = await localRuntime.probeHttpServer(
      { name: 'linear', url: remote.url },
      'lin_secret_token',
    );
    expect(okProbe).toEqual({
      ok: true,
      detail: 'Connected to linear (3 tools: search_issues, create_issue, delete_issue).',
    });
    expect(remote.authHeaders).toContain('Bearer lin_secret_token');

    const callResult = await localRuntime.callTool(
      'ws-http',
      { server: 'linear', tool: 'search_issues', arguments: { query: 'printer' } },
      {
        tools: {
          readOnly: false,
          mcp: { name: 'linear', url: remote.url, token: 'lin_secret_token' },
        },
      },
    );
    expect(callResult.text).toBe('Found POS-42 matching "printer"');
    expect(callResult.isError).toBe(false);

    // Unauthenticated local HTTP MCP server (token optional)
    const openServer = await startHttpMcpServer();
    const openProbe = await localRuntime.probeHttpServer(
      { name: 'local-mcp', url: openServer.url },
      '',
    );
    expect(openProbe.ok).toBe(true);
    expect(openServer.authHeaders.every((header) => header === '')).toBe(true);

    // SSRF refusal under KAKI_AUTH=1
    const hostedRuntime = createMcpRuntime({ env: { KAKI_AUTH: '1' } });
    const ssrfBlocked = await hostedRuntime.probeHttpServer(
      { name: 'internal', url: remote.url },
      'lin_secret_token',
    );
    expect(ssrfBlocked.ok).toBe(false);
    if (!ssrfBlocked.ok) {
      expect(ssrfBlocked.message).toMatch(/KAKI_AUTH=1/);
    }
  });

  it('blocks DNS rebinding to private/metadata IPs in guarded fetch when KAKI_AUTH=1', async () => {
    let networkCalled = false;
    const fakeFetch: typeof fetch = async () => {
      networkCalled = true;
      return new Response('{}', { status: 200 });
    };
    const guarded = createGuardedMcpFetch(
      fakeFetch,
      { KAKI_AUTH: '1' },
      async () => ['169.254.169.254'],
    );

    await expect(guarded('https://rebind.attacker.example/mcp')).rejects.toThrow(McpConfigError);
    expect(networkCalled).toBe(false);
  });

  it('refuses the connection itself when DNS rebinds to a private address after a public preflight lookup', async () => {
    const lookups: Array<string | undefined> = [];
    const lookupMock = vi.fn(async (hostname: string) => {
      lookups.push(hostname);
      return lookups.length === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
    });
    const guarded = createGuardedMcpFetch(fetch, { KAKI_AUTH: '1' }, lookupMock);

    const error: unknown = await guarded('http://rebind.attacker.example/mcp').then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    // Undici wraps connection errors in `TypeError: fetch failed`; the guarded lookup error is the cause.
    const messages: string[] = [];
    let cause: unknown = error;
    while (cause instanceof Error) {
      messages.push(cause.message);
      cause = (cause as TypeError).cause;
    }
    expect(messages.join('\n')).toMatch(/Private, loopback, and metadata/);
    // Once for the preflight check, once for the connection the dispatcher opens.
    expect(lookupMock.mock.calls.map((call) => call[0])).toEqual([
      'rebind.attacker.example',
      'rebind.attacker.example',
    ]);
  });

  it('connects to a local stdio MCP server configured via mcp.json', async () => {
    const dir = await makeTempDir();
    const sdkServerUrl = new URL(
      '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js',
      import.meta.url,
    ).href;
    const sdkStdioUrl = new URL(
      '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js',
      import.meta.url,
    ).href;
    const sdkTypesUrl = new URL(
      '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/types.js',
      import.meta.url,
    ).href;

    const serverScript = path.join(dir, 'stdio-mcp-server.mjs');
    await writeFile(
      serverScript,
      [
        `import { Server } from ${JSON.stringify(sdkServerUrl)};`,
        `import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};`,
        `import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};`,
        `const server = new Server({ name: 'stdio-notes', version: '1.0.0' }, { capabilities: { tools: {} } });`,
        `server.setRequestHandler(ListToolsRequestSchema, async () => ({`,
        `  tools: [{ name: 'get_note', description: 'Read a note', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } }],`,
        `}));`,
        `server.setRequestHandler(CallToolRequestSchema, async (req) => ({`,
        `  content: [{ type: 'text', text: 'Note: ' + String(req.params.arguments?.slug ?? '') + ' (' + String(process.env.NOTE_PREFIX ?? '') + ')' }],`,
        `}));`,
        `await server.connect(new StdioServerTransport());`,
      ].join('\n'),
      'utf8',
    );

    const mcpConfigPath = path.join(dir, 'mcp.json');
    await writeFile(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          notes: {
            command: process.execPath,
            args: [serverScript],
            env: { NOTE_PREFIX: 'kopitiam' },
          },
        },
      }),
      'utf8',
    );

    const runtime = createMcpRuntime({
      env: { KAKI_AUTH: 'local', KAKI_MCP_CONFIG: mcpConfigPath },
    });

    const tools = await runtime.listTools('ws-local');
    expect(tools).toEqual([
      {
        server: 'notes',
        name: 'get_note',
        label: 'notes: get_note',
        description: 'Read a note',
        inputSchema: { type: 'object', properties: { slug: { type: 'string' } } },
        readOnly: true,
      },
    ]);

    const note = await runtime.callTool('ws-local', {
      server: 'notes',
      tool: 'get_note',
      arguments: { slug: 'kaya-toast' },
    });
    expect(note.text).toBe('Note: kaya-toast (kopitiam)');
  });
});
