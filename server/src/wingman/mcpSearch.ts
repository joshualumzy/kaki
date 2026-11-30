import { isObject, type Fact, type SearchCompanyData } from '@kaki/shared';
import {
  defaultMcpRuntime,
  type McpDiscoveredTool,
  type McpRuntime,
  type McpToolCallResult,
} from '../mcp';
import type { LlmClient } from '../services/llm';
import type { WorkspaceTools } from '../workspace/tools';
import { isoDay } from './knowledge/dates';

/** How long one tool's result for one normalised question is reused. */
const DEFAULT_CACHE_TTL_MS = 2 * 60_000;
/** At most this many read-only tools are tried for one question, best match first. */
const MAX_TOOLS_PER_QUERY = 3;
/** At most this many facts come from one tool result, so one long record cannot flood a dock. */
const MAX_MCP_FACTS = 5;
/** One fact stays short enough for a Wingman note; a longer tool line is cut here. */
const MAX_FACT_CHARS = 500;
/** The largest string argument a model may put into a tool call. */
const MAX_ARGUMENT_TEXT = 2_000;
/** Ignore absurd argument objects from a model instead of forwarding them to a tool. */
const MAX_ARGUMENT_KEYS = 32;

const QUERY_KEY_HINTS = [
  'query',
  'search',
  'term',
  'keyword',
  'text',
  'topic',
  'question',
  'prompt',
];
const SEARCH_TOOL_TOKENS = new Set([
  'search',
  'query',
  'find',
  'lookup',
  'list',
  'get',
  'read',
  'fetch',
  'inspect',
  'show',
]);
const DATE_KEYS = [
  'date',
  'publishedAt',
  'published_at',
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
];

/** Everything the read-only MCP search needs, injected so tests can use fakes. */
export interface McpCompanySearchOptions {
  /** The workspace every query is bound to; a search can never read another workspace. */
  workspaceId: string;
  /** The shared MCP runtime; tests inject an in-process one, the server uses the single default. */
  mcp?: McpRuntime;
  /** Reads the workspace's current tools on every search, so a connection change applies at once. */
  tools?: () => Promise<WorkspaceTools | undefined>;
  /** The fast model used only to fill arguments when a tool has no single search string. */
  llm?: LlmClient;
  /** The existing Postgres company search, when a database is configured. */
  postgres?: SearchCompanyData;
  /** Clock used for cache expiry and undated results; tests fix it. */
  now?: () => number;
  /** How long a tool result stays cached; defaults to two minutes. */
  cacheTtlMs?: number;
  /** Where tool discovery and call failures are reported; defaults to the console. */
  warn?: (message: string) => void;
}

type PostgresOutcome =
  | { state: 'absent' }
  | { state: 'ok'; facts: Fact[] }
  | { state: 'failed'; error: unknown };

type McpOutcome =
  | { state: 'ok'; facts: Fact[] }
  | { state: 'failed'; error: unknown; facts: Fact[] };

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word !== '');
}

/**
 * Cache identity for one question: the full Unicode question with only lossless normalization.
 * Never use the ASCII-only `words` split here — it would collapse non-ASCII questions and
 * punctuation-distinguished identifiers ("C++" vs "C#") onto one key.
 */
function normalizeCacheQuestion(question: string): string {
  return question.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function cacheKey(workspaceId: string, server: string, tool: string, question: string): string {
  return `${workspaceId}\u0000${server}\u0000${tool}\u0000${question}`;
}

function schemaParts(schema: Record<string, unknown>): {
  properties?: Record<string, unknown>;
  required: string[];
} {
  const properties =
    isObject(schema) && isObject(schema.properties) ? schema.properties : undefined;
  const required =
    isObject(schema) && Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === 'string')
      : [];
  return { ...(properties === undefined ? {} : { properties }), required };
}

function acceptsString(property: unknown): boolean {
  if (!isObject(property)) return false;
  const type = property.type;
  return type === 'string' || (Array.isArray(type) && type.includes('string'));
}

function acceptsValue(property: unknown, value: unknown): boolean {
  if (!isObject(property)) return true;
  const type = property.type;
  if (type === undefined) return true;
  const types = Array.isArray(type) ? type : [type];
  return types.some((entry) => {
    switch (entry) {
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number';
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value);
      case 'object':
        return isObject(value);
      default:
        return false;
    }
  });
}

function isQueryKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'q' || QUERY_KEY_HINTS.some((hint) => lower.includes(hint));
}

/**
 * The arguments for a tool that takes one search string, or `{}` for a tool with no parameters.
 * Undefined means the schema needs more than a single question, so only a model can fill it safely.
 */
function directArguments(
  tool: McpDiscoveredTool,
  question: string,
): Record<string, unknown> | undefined {
  const { properties, required } = schemaParts(tool.inputSchema);
  if (properties === undefined) return required.length === 0 ? {} : undefined;
  const keys = Object.keys(properties);
  if (keys.length === 0) return required.length === 0 ? {} : undefined;

  const queryKey = keys.find((key) => isQueryKey(key) && acceptsString(properties[key]));
  if (required.some((key) => key !== queryKey)) return undefined;
  if (queryKey !== undefined) return { [queryKey]: question };
  const onlyKey = keys[0]!;
  if (keys.length === 1 && acceptsString(properties[onlyKey])) return { [onlyKey]: question };
  return undefined;
}

/** Keep only plain, schema-named values from a model reply, so nothing odd reaches a tool. */
function safeArguments(
  raw: unknown,
  tool: McpDiscoveredTool,
): Record<string, unknown> | undefined {
  if (!isObject(raw)) return undefined;
  const { properties, required } = schemaParts(tool.inputSchema);
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_ARGUMENT_KEYS) break;
    if (properties !== undefined && !(key in properties)) continue;
    if (properties !== undefined && !acceptsValue(properties[key], value)) continue;
    if (typeof value === 'string') {
      if (value.length === 0 || value.length > MAX_ARGUMENT_TEXT) continue;
      out[key] = value;
      count += 1;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
      count += 1;
    } else if (
      Array.isArray(value) &&
      value.every(
        (item) =>
          typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
      ) &&
      value.every((item) => typeof item !== 'string' || item.length <= MAX_ARGUMENT_TEXT)
    ) {
      out[key] = value;
      count += 1;
    }
  }
  for (const key of required) {
    if (!(key in out)) return undefined;
  }
  return count === 0 ? undefined : out;
}

async function plannedArguments(
  tool: McpDiscoveredTool,
  question: string,
  llm: LlmClient,
): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await llm.complete(
      [
        {
          role: 'system',
          content:
            'You fill the arguments for one read-only company-records search tool. ' +
            'Reply with only a JSON object that matches its input schema. ' +
            'Use the question as the search text. Never invent ids, dates, names or numbers that the question does not contain. ' +
            'Omit optional fields you cannot fill.',
        },
        {
          role: 'user',
          content:
            `Tool: ${tool.server}/${tool.name}\n` +
            `Description: ${tool.description || tool.label}\n` +
            `Input schema:\n${JSON.stringify(tool.inputSchema)}\n\n` +
            `Question: ${question}`,
        },
      ],
      { json: true },
    );
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return undefined;
  }
  return safeArguments(parsed, tool);
}

function toolScore(tool: McpDiscoveredTool, questionWords: ReadonlySet<string>): number {
  const nameWords = words(tool.name);
  const allWords = new Set([...nameWords, ...words(tool.label), ...words(tool.description)]);
  let score = 0;
  for (const word of questionWords) {
    if (allWords.has(word)) score += 1;
  }
  if (nameWords.some((word) => SEARCH_TOOL_TOKENS.has(word))) score += 2;
  if (nameWords.includes('search') || nameWords.includes('query')) score += 2;
  return score;
}

function factDate(result: McpToolCallResult, now: number): string {
  const structured = result.structuredContent;
  if (isObject(structured)) {
    for (const key of DATE_KEYS) {
      const value = structured[key];
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        try {
          return isoDay(value);
        } catch {
          // Not a usable date; fall through to today.
        }
      }
    }
  }
  return isoDay(new Date(now));
}

function jsonLeaves(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return [];
    return [prefix === '' ? text : `${prefix}: ${text}`];
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return [prefix === '' ? String(value) : `${prefix}: ${String(value)}`];
  }
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => jsonLeaves(item, prefix))
      .filter((text) => text !== '')
      .slice(0, MAX_MCP_FACTS);
  }
  if (isObject(value)) {
    return Object.entries(value)
      .flatMap(([key, item]) => jsonLeaves(item, prefix === '' ? key : `${prefix}.${key}`))
      .filter((text) => text !== '')
      .slice(0, MAX_MCP_FACTS);
  }
  return [];
}

function resultTexts(result: McpToolCallResult): string[] {
  const text = result.text.trim();
  if (text === '') return [];
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const leaves = jsonLeaves(JSON.parse(text) as unknown);
      if (leaves.length > 0) return leaves;
    } catch {
      // Plain text that happens to start with a brace; use the lines below.
    }
  }
  return text
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*[-*\u2022]\s*/, '').trim())
    .filter((line) => line !== '' && line.toLowerCase() !== 'null');
}

function factsFromResult(result: McpToolCallResult, now: number): Fact[] {
  const source = `mcp:${result.server}/${result.tool}`;
  const date = factDate(result, now);
  const texts = resultTexts(result)
    .map((text) => (text.length > MAX_FACT_CHARS ? `${text.slice(0, MAX_FACT_CHARS)}\u2026` : text))
    .slice(0, MAX_MCP_FACTS);
  if (texts.length === 0 && result.structuredContent !== undefined) {
    texts.push(JSON.stringify(result.structuredContent).slice(0, MAX_FACT_CHARS));
  }
  return texts.map((text) => ({ text, source, date }));
}

function dedupeFacts(facts: readonly Fact[]): Fact[] {
  const seen = new Set<string>();
  const out: Fact[] = [];
  for (const fact of facts) {
    const key = `${fact.source}\u0000${fact.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fact);
  }
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create Wingman's company search from Postgres records plus on-demand read-only MCP tools.
 * Only tools marked `readOnly === true` are discovered and called; every result is cached for two
 * minutes per workspace, server, tool and normalised question. The caller is responsible for never
 * running this search for a guest seat.
 */
export function createMcpCompanySearch(options: McpCompanySearchOptions): SearchCompanyData {
  const {
    workspaceId,
    mcp = defaultMcpRuntime,
    tools,
    llm,
    postgres,
  } = options;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const cache = new Map<string, { at: number; facts: Fact[] }>();
  let toolsSignature: string | undefined;

  async function searchPostgres(question: string, role: string): Promise<PostgresOutcome> {
    if (postgres === undefined) return { state: 'absent' };
    try {
      return { state: 'ok', facts: await postgres(question, role) };
    } catch (error) {
      return { state: 'failed', error };
    }
  }

  async function searchMcp(question: string): Promise<McpOutcome> {
    let workspaceTools: WorkspaceTools | undefined;
    if (tools !== undefined) {
      try {
        workspaceTools = await tools();
      } catch (error) {
        warn(
          `kaki wingman: could not read workspace tools for ${workspaceId}; continuing with local MCP servers only: ${errorText(error)}`,
        );
      }
    }

    let discovered: McpDiscoveredTool[];
    try {
      discovered = await mcp.listTools(workspaceId, workspaceTools);
    } catch (error) {
      return { state: 'failed', error, facts: [] };
    }

    // A connect or disconnect replaces the tool set; cached answers from another set are stale.
    const signature = discovered
      .map(
        (tool) =>
          `${tool.server}/${tool.name}:${tool.readOnly ? 'read' : 'write'}:${JSON.stringify(tool.inputSchema)}`,
      )
      .sort()
      .join('|');
    if (toolsSignature !== undefined && toolsSignature !== signature) cache.clear();
    toolsSignature = signature;

    const candidates = discovered.filter((tool) => tool.readOnly === true);
    if (candidates.length === 0) return { state: 'ok', facts: [] };

    const questionWords = new Set(words(question));
    const ranked = candidates
      .map((tool) => ({ tool, score: toolScore(tool, questionWords) }))
      .filter((entry) => entry.score > 0 || candidates.length === 1)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, MAX_TOOLS_PER_QUERY);

    const normalized = normalizeCacheQuestion(question);
    const facts: Fact[] = [];
    let attempted = 0;
    let failed = 0;
    let lastError: unknown;

    for (const { tool } of ranked) {
      const key = cacheKey(workspaceId, tool.server, tool.name, normalized);
      const cached = cache.get(key);
      if (cached !== undefined) {
        if (now() - cached.at < cacheTtlMs) {
          facts.push(...cached.facts);
          continue;
        }
        cache.delete(key);
      }

      const args =
        directArguments(tool, question) ??
        (llm === undefined ? undefined : await plannedArguments(tool, question, llm));
      if (args === undefined) continue;

      attempted += 1;
      try {
        const result = await mcp.callTool(
          workspaceId,
          { server: tool.server, tool: tool.name, arguments: args },
          workspaceTools === undefined ? undefined : { tools: workspaceTools },
        );
        if (result.isError) {
          failed += 1;
          lastError = new Error(
            result.text.trim() === ''
              ? `MCP tool "${tool.server}/${tool.name}" reported an error.`
              : result.text.trim().slice(0, 200),
          );
          warn(
            `kaki wingman: MCP tool "${tool.server}/${tool.name}" failed for ${workspaceId}: ${errorText(lastError)}`,
          );
          continue;
        }
        const toolFacts = factsFromResult(result, now());
        cache.set(key, { at: now(), facts: toolFacts });
        facts.push(...toolFacts);
      } catch (error) {
        failed += 1;
        lastError = error;
        warn(
          `kaki wingman: MCP tool "${tool.server}/${tool.name}" failed for ${workspaceId}: ${errorText(error)}`,
        );
      }
    }

    if (attempted > 0 && failed === attempted) {
      return { state: 'failed', error: lastError, facts };
    }
    return { state: 'ok', facts };
  }

  return async (question, role) => {
    const [pg, mcpOutcome] = await Promise.all([
      searchPostgres(question, role),
      searchMcp(question),
    ]);

    if (mcpOutcome.state === 'failed') {
      if (pg.state === 'ok') {
        warn(
          `kaki wingman: MCP search failed for ${workspaceId}; using Postgres records only: ${errorText(mcpOutcome.error)}`,
        );
        return pg.facts;
      }
      throw pg.state === 'failed' ? pg.error : mcpOutcome.error;
    }

    if (pg.state === 'failed') {
      warn(
        `kaki wingman: Postgres workspace search failed for ${workspaceId}; using MCP records only: ${errorText(pg.error)}`,
      );
      return mcpOutcome.facts;
    }

    return dedupeFacts([
      ...(pg.state === 'ok' ? pg.facts : []),
      ...mcpOutcome.facts,
    ]);
  };
}
