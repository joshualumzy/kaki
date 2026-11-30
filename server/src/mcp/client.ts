import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { errorMessage, isObject } from '@kaki/shared';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  probeFailed,
  probeOk,
  type ToolProbeResult,
} from '../action/probe';
import { plainReason } from '../action/runner';
import type { WorkspaceTools } from '../workspace/tools';
import {
  httpServerConfigFromSettings,
  isBlockedMcpHostOrIp,
  isPrivateMcpUrlRestricted,
  McpConfigError,
  resolveWorkspaceMcpServers,
  validateHttpMcpUrl,
  type McpConfigOptions,
  type McpHttpServerSettings,
  type McpServerConfig,
} from './config';

const DEFAULT_MCP_TIMEOUT_MS = 10_000;
const MAX_LIST_PAGES = 20;
const CLIENT_INFO = { name: 'kaki-mcp-client', version: '0.1.0' } as const;

/** Optional MCP tool annotations used to classify read-only vs write tools. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** One tool discovered from a connected MCP server. */
export interface McpDiscoveredTool {
  server: string;
  name: string;
  label: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

/** One normalized content block returned from an MCP tool invocation. */
export interface McpContentBlock {
  type: string;
  text?: string;
  uri?: string;
  mimeType?: string;
}

/** Normalized outcome of calling one MCP tool. */
export interface McpToolCallResult {
  server: string;
  tool: string;
  text: string;
  content: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  artifactUrl?: string;
  isError: boolean;
}

/** Deep MCP runtime interface used by Workspace connectors, Wingman, and Action modules. */
export interface McpRuntime {
  listTools(workspaceId: string, tools?: WorkspaceTools): Promise<McpDiscoveredTool[]>;
  callTool(
    workspaceId: string,
    call: { server: string; tool: string; arguments: Record<string, unknown> },
    options?: { tools?: WorkspaceTools; signal?: AbortSignal },
  ): Promise<McpToolCallResult>;
  probeHttpServer(
    settings: McpHttpServerSettings,
    token: string,
    signal?: AbortSignal,
  ): Promise<ToolProbeResult>;
}

/** DNS lookup function signature for SSRF resolution checks on remote HTTP MCP hosts. */
export type HostLookupFn = (hostname: string) => Promise<readonly string[]>;

/** Options for constructing the real MCP SDK runtime. */
export interface McpRuntimeOptions extends McpConfigOptions {
  fetchImpl?: typeof fetch;
  lookupHost?: HostLookupFn | false;
  timeoutMs?: number;
  probeTimeoutMs?: number;
  transportFactory?: (config: McpServerConfig) => Transport | Promise<Transport>;
  warn?: (message: string) => void;
}

/** Raised when an MCP tool call cannot connect, find its server, or complete at transport level. */
export class McpRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpRuntimeError';
  }
}

/** One configured MCP server that could not be reached during discovery. */
export interface McpServerFailure {
  server: string;
  message: string;
}

/**
 * Raised when every configured MCP server failed discovery, so callers can tell an outage apart
 * from a workspace with genuinely no tools.
 */
export class McpDiscoveryError extends Error {
  readonly failures: readonly McpServerFailure[];

  constructor(workspaceId: string, failures: readonly McpServerFailure[]) {
    super(
      `MCP discovery failed for workspace ${workspaceId}: every configured server failed (` +
        failures.map((failure) => `${failure.server}: ${failure.message}`).join('; ') +
        ')',
    );
    this.name = 'McpDiscoveryError';
    this.failures = failures;
  }
}

const WRITE_TOOL_TOKENS = new Set([
  'write',
  'create',
  'update',
  'delete',
  'remove',
  'post',
  'put',
  'patch',
  'send',
  'insert',
  'upsert',
  'add',
  'set',
  'edit',
  'modify',
  'close',
  'reopen',
  'archive',
  'assign',
  'comment',
  'publish',
  'run',
  'execute',
  'trigger',
  'dispatch',
  'drop',
  'reset',
  'move',
  'rename',
  'merge',
  'approve',
  'cancel',
]);

const READ_TOOL_VERBS = new Set([
  'read',
  'search',
  'get',
  'list',
  'find',
  'fetch',
  'query',
  'lookup',
  'inspect',
  'view',
  'show',
  'describe',
  'count',
  'check',
]);

function tokenizeToolName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== '');
}

/**
 * Derive whether an MCP tool is safe for read-only discovery/queries without human approval.
 * Any write/destructive verb in the tool name forces `false`, whatever the annotations claim;
 * `readOnlyHint: true` can only add read-only status to names that carry no write verb.
 */
export function isReadOnlyMcpTool(name: string, annotations?: McpToolAnnotations): boolean {
  if (annotations?.destructiveHint === true) return false;
  if (annotations?.readOnlyHint === false) return false;

  const tokens = tokenizeToolName(name);
  const hasWriteVerb = tokens.some((token) => WRITE_TOOL_TOKENS.has(token));
  if (hasWriteVerb) return false;

  if (annotations?.readOnlyHint === true) return true;
  if (tokens.length === 0) return false;
  return READ_TOOL_VERBS.has(tokens[0]!) || tokens.some((token) => READ_TOOL_VERBS.has(token));
}

function formatToolLabel(server: string, toolName: string, title?: string): string {
  const cleanTitle = title?.trim();
  if (cleanTitle !== undefined && cleanTitle !== '') {
    return cleanTitle.toLowerCase().startsWith(server.toLowerCase())
      ? cleanTitle
      : `${server}: ${cleanTitle}`;
  }
  return `${server}: ${toolName}`;
}

async function defaultLookupHost(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

function requestUrlString(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

const BLOCKED_ADDRESS_ERROR =
  'Private, loopback, and metadata MCP URLs are not allowed when KAKI_AUTH=1.';

/**
 * A DNS lookup for the restricted dispatcher's socket: every resolved address must be public, so
 * the address the connection actually uses is checked, not just the preflight lookup. Undici calls
 * this once per new connection, so reconnections are re-checked too.
 */
function restrictedConnectLookup(lookupHost: HostLookupFn) {
  return (
    hostname: string,
    _options: unknown,
    callback: (
      error: NodeJS.ErrnoException | null,
      addresses: Array<{ address: string; family: number }>,
    ) => void,
  ): void => {
    void (async () => {
      try {
        const addresses = await lookupHost(hostname);
        if (addresses.length === 0 || addresses.some((address) => isBlockedMcpHostOrIp(address))) {
          callback(new McpConfigError(BLOCKED_ADDRESS_ERROR), []);
          return;
        }
        callback(
          null,
          addresses.map((address) => ({
            address,
            family: isIP(address) === 6 ? 6 : 4,
          })),
        );
      } catch (error) {
        callback(error as NodeJS.ErrnoException, []);
      }
    })();
  };
}

/**
 * A fetch bound to the undici dispatcher that pins every new MCP connection to a public address
 * while `KAKI_AUTH=1` is active. Undici is loaded lazily and supplies its own matching `fetch`, so
 * the dispatcher and the request path always speak the same undici version; if undici is missing,
 * the connection fails loudly rather than silently dropping the address check.
 */
async function restrictedFetchWithLookup(
  lookupHost: HostLookupFn,
): Promise<{ fetch: typeof fetch; dispatcher: unknown }> {
  const { Agent, fetch: undiciFetch } = await import('undici');
  const dispatcher = new Agent({ connect: { lookup: restrictedConnectLookup(lookupHost) } });
  return { fetch: undiciFetch as unknown as typeof fetch, dispatcher };
}

/**
 * Wrap `fetch` so every outgoing MCP HTTP request re-checks the URL scheme, credentials, redirects,
 * and (when SSRF protection is active) both literal IPs and DNS-resolved addresses. The resolved
 * address is also enforced at connection time via the dispatcher's lookup, closing the
 * DNS-rebinding window between the preflight lookup and the socket connection; undici calls that
 * lookup once per new connection, so reconnections are re-checked too.
 */
export function createGuardedMcpFetch(
  baseFetch: typeof fetch,
  env: NodeJS.ProcessEnv = process.env,
  lookupHost?: HostLookupFn | false,
): typeof fetch {
  let pinned: Promise<{ fetch: typeof fetch; dispatcher: unknown }> | undefined;

  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const urlText = requestUrlString(input);
    const check = validateHttpMcpUrl(urlText, env);
    if (!check.ok) {
      throw new McpConfigError(check.error);
    }

    const restricted = isPrivateMcpUrlRestricted(env);
    const nextInit: RequestInit = restricted ? { ...init, redirect: 'error' } : { ...init };
    let doFetch = baseFetch;
    if (restricted && lookupHost !== false) {
      const parsed = new URL(check.url);
      const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
      if (isIP(cleanHost) === 0 && lookupHost !== undefined) {
        let addresses: readonly string[];
        try {
          addresses = await lookupHost(cleanHost);
        } catch (error) {
          throw new McpRuntimeError(
            `Could not resolve MCP host "${cleanHost}": ${errorMessage(error)}`,
          );
        }
        if (addresses.length === 0 || addresses.some((address) => isBlockedMcpHostOrIp(address))) {
          throw new McpConfigError(BLOCKED_ADDRESS_ERROR);
        }
      }

      if (pinned === undefined) {
        pinned = restrictedFetchWithLookup(
          lookupHost === undefined ? defaultLookupHost : lookupHost,
        ).catch((error: unknown) => {
          pinned = undefined;
          throw error;
        });
      }
      const connection = await pinned;
      (nextInit as { dispatcher?: unknown }).dispatcher = connection.dispatcher;
      doFetch = connection.fetch;
    }

    return doFetch(input, nextInit);
  };
}

function defaultTransportFor(
  config: McpServerConfig,
  options: {
    env: NodeJS.ProcessEnv;
    fetchImpl: typeof fetch;
    lookupHost: HostLookupFn | false | undefined;
  },
): Transport {
  if (config.kind === 'stdio') {
    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      ...(config.env === undefined
        ? {}
        : { env: { ...getDefaultEnvironment(), ...config.env } }),
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      stderr: 'pipe',
    });
  }

  const check = validateHttpMcpUrl(config.url, options.env);
  if (!check.ok) {
    throw new McpConfigError(check.error);
  }
  const guardedFetch = createGuardedMcpFetch(options.fetchImpl, options.env, options.lookupHost);
  const restricted = isPrivateMcpUrlRestricted(options.env);
  return new StreamableHTTPClientTransport(new URL(check.url), {
    fetch: guardedFetch,
    requestInit: {
      headers: config.headers,
      ...(restricted ? { redirect: 'error' } : {}),
    },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 50,
      maxReconnectionDelay: 50,
      reconnectionDelayGrowFactor: 1,
    },
  });
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function withConnectedClient<T>(
  transport: Transport,
  signal: AbortSignal,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  try {
    await client.connect(transport, { signal });
    return await work(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function listServerTools(
  serverName: string,
  transport: Transport,
  signal: AbortSignal,
): Promise<McpDiscoveredTool[]> {
  return withConnectedClient(transport, signal, async (client) => {
    const discovered: McpDiscoveredTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const response = await client.listTools(
        cursor === undefined ? undefined : { cursor },
        { signal },
      );
      for (const tool of response.tools) {
        const annotations: McpToolAnnotations | undefined =
          tool.annotations === undefined
            ? undefined
            : {
                ...(tool.annotations.title === undefined ? {} : { title: tool.annotations.title }),
                ...(tool.annotations.readOnlyHint === undefined
                  ? {}
                  : { readOnlyHint: tool.annotations.readOnlyHint }),
                ...(tool.annotations.destructiveHint === undefined
                  ? {}
                  : { destructiveHint: tool.annotations.destructiveHint }),
                ...(tool.annotations.idempotentHint === undefined
                  ? {}
                  : { idempotentHint: tool.annotations.idempotentHint }),
                ...(tool.annotations.openWorldHint === undefined
                  ? {}
                  : { openWorldHint: tool.annotations.openWorldHint }),
              };
        discovered.push({
          server: serverName,
          name: tool.name,
          label: formatToolLabel(serverName, tool.name, tool.annotations?.title ?? tool.title),
          description: (tool.description ?? '').trim(),
          inputSchema: isObject(tool.inputSchema)
            ? { ...tool.inputSchema }
            : { type: 'object', properties: {} },
          readOnly: isReadOnlyMcpTool(tool.name, annotations),
        });
      }
      if (response.nextCursor === undefined || response.nextCursor === '') break;
      cursor = response.nextCursor;
    }
    return discovered;
  });
}

function firstHttpUrlInRecord(record: Record<string, unknown>): string | undefined {
  for (const key of ['url', 'html_url', 'webUrl', 'permalink', 'link', 'uri', 'href']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && /^https?:\/\/\S+$/i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return undefined;
}

function firstHttpUrlInText(text: string): string | undefined {
  const match = /https?:\/\/[^\s)>\]"']+/i.exec(text);
  return match?.[0];
}

function normalizeCallResult(
  server: string,
  tool: string,
  raw: Awaited<ReturnType<Client['callTool']>>,
): McpToolCallResult {
  const content: McpContentBlock[] = [];
  const textParts: string[] = [];
  let linkFromBlocks: string | undefined;

  if ('content' in raw && Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (!isObject(item) || typeof item.type !== 'string') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        content.push({ type: 'text', text: item.text });
        textParts.push(item.text);
      } else if (item.type === 'resource' && isObject(item.resource)) {
        const uri = typeof item.resource.uri === 'string' ? item.resource.uri : undefined;
        const text = typeof item.resource.text === 'string' ? item.resource.text : undefined;
        const mimeType =
          typeof item.resource.mimeType === 'string' ? item.resource.mimeType : undefined;
        content.push({
          type: 'resource',
          ...(uri === undefined ? {} : { uri }),
          ...(text === undefined ? {} : { text }),
          ...(mimeType === undefined ? {} : { mimeType }),
        });
        if (text !== undefined) textParts.push(text);
        if (linkFromBlocks === undefined && uri !== undefined && /^https?:\/\//i.test(uri)) {
          linkFromBlocks = uri;
        }
      } else if (item.type === 'resource_link' && typeof item.uri === 'string') {
        content.push({
          type: 'resource_link',
          uri: item.uri,
          ...(typeof item.name === 'string' ? { text: item.name } : {}),
        });
        if (linkFromBlocks === undefined && /^https?:\/\//i.test(item.uri)) {
          linkFromBlocks = item.uri;
        }
      } else {
        content.push({ type: item.type });
      }
    }
  }

  const structuredContent =
    'structuredContent' in raw && isObject(raw.structuredContent)
      ? { ...raw.structuredContent }
      : undefined;

  let text = textParts.join('\n').trim();
  if (text === '' && structuredContent !== undefined) {
    text = JSON.stringify(structuredContent);
  } else if (text === '' && 'toolResult' in raw && raw.toolResult !== undefined) {
    text = typeof raw.toolResult === 'string' ? raw.toolResult : JSON.stringify(raw.toolResult);
  }

  const structuredUrl =
    structuredContent === undefined ? undefined : firstHttpUrlInRecord(structuredContent);
  let parsedJsonUrl: string | undefined;
  if (structuredUrl === undefined && text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) parsedJsonUrl = firstHttpUrlInRecord(parsed);
    } catch {
      // Plain text, not JSON.
    }
  }
  const artifactUrl =
    linkFromBlocks ?? structuredUrl ?? parsedJsonUrl ?? firstHttpUrlInText(text);

  return {
    server,
    tool,
    text,
    content,
    ...(structuredContent === undefined ? {} : { structuredContent }),
    ...(artifactUrl === undefined ? {} : { artifactUrl }),
    isError: 'isError' in raw && raw.isError === true,
  };
}

function classifyProbeError(
  error: unknown,
  serverName: string,
  timeoutMs: number,
  signal?: AbortSignal,
): ToolProbeResult {
  if (error instanceof McpConfigError) {
    return probeFailed('not configured', error.message);
  }

  const message = errorMessage(error);
  const subject = `MCP server "${serverName}"`;

  if (
    signal?.aborted === true ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
    /timed out|Request timed out/i.test(message)
  ) {
    return probeFailed(
      'timeout',
      `${subject} did not answer within ${timeoutMs} ms. Check that it is running and try again.`,
    );
  }

  if (error instanceof UnauthorizedError) {
    return probeFailed('auth failed', `${subject} rejected the credentials (HTTP 401).`);
  }

  if (error instanceof StreamableHTTPError) {
    if (error.code === 401 || error.code === 403) {
      return probeFailed('auth failed', `${subject} rejected the credentials (HTTP ${error.code}).`);
    }
    if (typeof error.code === 'number') {
      return probeFailed(
        'unexpected response',
        `${subject} returned HTTP ${error.code}. Check that the server is running and the URL points to an MCP endpoint.`,
      );
    }
  }

  const httpCodeMatch = /\bHTTP\s+(401|403)\b/i.exec(message);
  if (httpCodeMatch !== null) {
    return probeFailed('auth failed', `${subject} rejected the credentials (HTTP ${httpCodeMatch[1]}).`);
  }

  if (/Unexpected token|JSON|content-type|not valid JSON/i.test(message)) {
    return probeFailed(
      'unexpected response',
      `${subject} did not answer with valid MCP messages. Check the MCP endpoint URL.`,
    );
  }

  return probeFailed('unreachable', plainReason(error, subject));
}

function formatProbeDetail(serverName: string, tools: readonly McpDiscoveredTool[]): string {
  if (tools.length === 0) {
    return `Connected to ${serverName} (0 tools exposed).`;
  }
  const names = tools.map((tool) => tool.name);
  const preview = names.slice(0, 5).join(', ');
  const suffix = names.length > 5 ? `, +${names.length - 5} more` : '';
  const noun = tools.length === 1 ? 'tool' : 'tools';
  return `Connected to ${serverName} (${tools.length} ${noun}: ${preview}${suffix}).`;
}

/** Build the production MCP runtime backed by `@modelcontextprotocol/sdk` over stdio and Streamable HTTP. */
export function createMcpRuntime(options: McpRuntimeOptions = {}): McpRuntime {
  const currentEnv = (): NodeJS.ProcessEnv => options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const lookupHost =
    options.lookupHost !== undefined
      ? options.lookupHost
      : options.fetchImpl === undefined
        ? defaultLookupHost
        : false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  async function openTransport(config: McpServerConfig): Promise<Transport> {
    if (options.transportFactory !== undefined) {
      return options.transportFactory(config);
    }
    return defaultTransportFor(config, { env: currentEnv(), fetchImpl, lookupHost });
  }

  return {
    async listTools(workspaceId, tools) {
      const servers = await resolveWorkspaceMcpServers(workspaceId, tools, {
        ...options,
        env: currentEnv(),
      });
      if (servers.length === 0) return [];

      const results = await Promise.all(
        servers.map(async (server) => {
          const signal = combinedSignal(timeoutMs);
          try {
            const transport = await openTransport(server);
            return { ok: true as const, tools: await listServerTools(server.name, transport, signal) };
          } catch (error) {
            warn(
              `kaki mcp: could not list tools from "${server.name}" in workspace ${workspaceId}: ${errorMessage(error)}`,
            );
            return {
              ok: false as const,
              failure: { server: server.name, message: errorMessage(error) },
            };
          }
        }),
      );

      const failures = results.flatMap((result) => (result.ok ? [] : [result.failure]));
      if (failures.length === servers.length) {
        throw new McpDiscoveryError(workspaceId, failures);
      }
      return results.flatMap((result) => (result.ok ? result.tools : []));
    },

    async callTool(workspaceId, call, callOptions) {
      const serverName = call.server.trim();
      const toolName = call.tool.trim();
      if (serverName === '' || toolName === '') {
        throw new McpRuntimeError('MCP tool call requires non-empty server and tool names.');
      }

      const servers = await resolveWorkspaceMcpServers(workspaceId, callOptions?.tools, {
        ...options,
        env: currentEnv(),
      });
      const server = servers.find((candidate) => candidate.name === serverName);
      if (server === undefined) {
        throw new McpRuntimeError(
          `MCP server "${serverName}" is not configured for workspace ${workspaceId}.`,
        );
      }

      const signal = combinedSignal(timeoutMs, callOptions?.signal);
      const transport = await openTransport(server);
      return withConnectedClient(transport, signal, async (client) => {
        const raw = await client.callTool(
          {
            name: toolName,
            arguments: call.arguments,
          },
          undefined,
          { signal },
        );
        return normalizeCallResult(serverName, toolName, raw);
      });
    },

    async probeHttpServer(settings, token, signal) {
      let config: McpServerConfig;
      try {
        config = httpServerConfigFromSettings(settings, token, currentEnv());
      } catch (error) {
        if (error instanceof McpConfigError) {
          return probeFailed('not configured', error.message);
        }
        throw error;
      }

      const probeSignal = combinedSignal(probeTimeoutMs, signal);
      try {
        const transport = await openTransport(config);
        const tools = await listServerTools(config.name, transport, probeSignal);
        return probeOk(formatProbeDetail(config.name, tools));
      } catch (error) {
        return classifyProbeError(error, config.name, probeTimeoutMs, signal);
      }
    },
  };
}

/** Shared production MCP runtime reading live `process.env` per call. */
export const defaultMcpRuntime: McpRuntime = createMcpRuntime();

/** Return value accepted from a fake MCP tool handler in tests. */
export interface FakeMcpToolOutput {
  text?: string;
  content?: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  artifactUrl?: string;
  isError?: boolean;
}

/** One fake MCP tool definition for `createFakeMcpRuntime`. */
export interface FakeMcpToolSpec {
  server: string;
  name: string;
  label?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  readOnly?: boolean;
  handler?: (
    args: Record<string, unknown>,
    context: { workspaceId: string; tools?: WorkspaceTools },
  ) => FakeMcpToolOutput | string | Promise<FakeMcpToolOutput | string>;
}

/** Options for `createFakeMcpRuntime`. */
export interface FakeMcpRuntimeOptions {
  tools?: readonly FakeMcpToolSpec[];
  onProbe?: (
    settings: McpHttpServerSettings,
    token: string,
  ) => ToolProbeResult | Promise<ToolProbeResult>;
}

/** An in-memory fake `McpRuntime` that also records every tool call for assertions. */
export interface FakeMcpRuntime extends McpRuntime {
  readonly calls: Array<{
    workspaceId: string;
    server: string;
    tool: string;
    arguments: Record<string, unknown>;
  }>;
}

/** Create an in-memory fake `McpRuntime` for fast, deterministic unit tests. */
export function createFakeMcpRuntime(options: FakeMcpRuntimeOptions = {}): FakeMcpRuntime {
  const specs = [...(options.tools ?? [])];
  const calls: FakeMcpRuntime['calls'] = [];

  function toDiscovered(spec: FakeMcpToolSpec): McpDiscoveredTool {
    return {
      server: spec.server,
      name: spec.name,
      label: spec.label ?? formatToolLabel(spec.server, spec.name, spec.annotations?.title),
      description: spec.description ?? '',
      inputSchema: spec.inputSchema ?? { type: 'object', properties: {} },
      readOnly: spec.readOnly ?? isReadOnlyMcpTool(spec.name, spec.annotations),
    };
  }

  return {
    calls,

    async listTools(_workspaceId, _tools) {
      return specs.map(toDiscovered);
    },

    async callTool(workspaceId, call, callOptions) {
      const spec = specs.find(
        (candidate) => candidate.server === call.server && candidate.name === call.tool,
      );
      if (spec === undefined) {
        throw new McpRuntimeError(`Unknown fake MCP tool "${call.server}/${call.tool}".`);
      }
      calls.push({
        workspaceId,
        server: call.server,
        tool: call.tool,
        arguments: { ...call.arguments },
      });
      const output =
        spec.handler === undefined
          ? `Executed ${call.server}/${call.tool}`
          : await spec.handler(call.arguments, { workspaceId, tools: callOptions?.tools });
      if (typeof output === 'string') {
        const artifactUrl = firstHttpUrlInText(output);
        return {
          server: call.server,
          tool: call.tool,
          text: output,
          content: [{ type: 'text', text: output }],
          ...(artifactUrl === undefined ? {} : { artifactUrl }),
          isError: false,
        };
      }
      const text =
        output.text ??
        output.content
          ?.map((block) => block.text)
          .filter((entry): entry is string => entry !== undefined)
          .join('\n') ??
        (output.structuredContent === undefined ? '' : JSON.stringify(output.structuredContent));
      const artifactUrl =
        output.artifactUrl ??
        (output.structuredContent === undefined
          ? undefined
          : firstHttpUrlInRecord(output.structuredContent)) ??
        firstHttpUrlInText(text);
      return {
        server: call.server,
        tool: call.tool,
        text,
        content: output.content ?? (text === '' ? [] : [{ type: 'text', text }]),
        ...(output.structuredContent === undefined
          ? {}
          : { structuredContent: { ...output.structuredContent } }),
        ...(artifactUrl === undefined ? {} : { artifactUrl }),
        isError: output.isError === true,
      };
    },

    async probeHttpServer(settings, token) {
      if (options.onProbe !== undefined) {
        return options.onProbe(settings, token);
      }
      const matching = specs
        .filter((spec) => spec.server === settings.name)
        .map(toDiscovered);
      return probeOk(formatProbeDetail(settings.name, matching));
    },
  };
}
