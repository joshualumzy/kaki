import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isObject } from '@kaki/shared';
import { credentialsInUrlMessage, urlHasCredentials } from '../action/basicAuth';
import { SAMPLE_WORKSPACE_ID } from '../workspace/constants';
import type { WorkspaceTools } from '../workspace/tools';

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const MAX_SERVER_NAME_LENGTH = 64;

/** Saved settings for a workspace's remote HTTP MCP server. */
export interface McpHttpServerSettings {
  name: string;
  url: string;
  token?: string;
}

/** A local stdio MCP server configured in trusted `mcp.json`. */
export interface McpStdioServerConfig {
  kind: 'stdio';
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Workspace ids this entry serves; absent means "per deployment mode" (see loadLocalMcpServers). */
  workspaces?: string[];
}

/** A remote HTTP MCP server configured in `mcp.json` or workspace tools. */
export interface McpHttpServerConfig {
  kind: 'http';
  name: string;
  url: string;
  headers: Record<string, string>;
  source: 'local_file' | 'workspace';
  /** Workspace ids this entry serves; absent means "per deployment mode" (see loadLocalMcpServers). */
  workspaces?: string[];
}

/** One resolved MCP server ready for the runtime to connect to. */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/** Options for reading and merging MCP server configuration. */
export interface McpConfigOptions {
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  cwd?: string;
  /** Where unbound-entry warnings go; defaults to console.warn. */
  warn?: (message: string) => void;
}

/** Raised when an MCP configuration or remote HTTP URL fails validation or security checks. */
export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

/** True when the URL carries its credential material in the query string (`?api_key=...`). */
export function mcpUrlHasQueryString(url: string): boolean {
  try {
    return new URL(url).search !== '';
  } catch {
    return false;
  }
}

/**
 * The display form of a workspace MCP URL: origin and path only, with any query string replaced
 * by `?…`, so credential material in the query never leaves the encrypted secret store.
 */
export function redactMcpUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.search === '') return url;
  return `${parsed.origin}${parsed.pathname}?…`;
}

/**
 * The encrypted secret for a saved workspace MCP row. A URL whose credentials ride in its query
 * string is secret material itself, so the full URL is folded into the secret next to the
 * optional Bearer token; `undefined` means "no query credentials, store the plain token".
 */
export function encodeMcpSecret(url: string, token: string): string | undefined {
  if (!mcpUrlHasQueryString(url)) return undefined;
  const payload: Record<string, string> = { url };
  const bearer = token.trim();
  if (bearer !== '') payload.token = bearer;
  return JSON.stringify(payload);
}

/** The pieces a workspace MCP row's decrypted secret can carry. */
export interface McpSecretValues {
  /** The full credential-bearing URL, when it was too sensitive for plaintext settings. */
  url?: string;
  /** The Bearer token. */
  token?: string;
}

/**
 * Decode a workspace MCP row's decrypted secret: either the plain bearer token (older rows) or,
 * for a URL with query credentials, a JSON `{ url, token }` blob.
 */
export function decodeMcpSecret(secret: string): McpSecretValues {
  const trimmed = secret.trim();
  if (trimmed === '') return {};
  if (!trimmed.startsWith('{')) return { token: trimmed };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isObject(parsed)) return { token: trimmed };
    const values: McpSecretValues = {};
    if (typeof parsed.url === 'string' && parsed.url !== '') values.url = parsed.url;
    if (typeof parsed.token === 'string' && parsed.token !== '') values.token = parsed.token;
    return values;
  } catch {
    return { token: trimmed };
  }
}

/**
 * True when remote HTTP MCP URLs must block private, loopback, link-local, and metadata hosts.
 * Multi-user mode (`KAKI_AUTH=1`) blocks internal addresses unless `KAKI_ALLOW_PRIVATE_MCP_URLS=1`;
 * local mode (`KAKI_AUTH=local` or unset) allows localhost MCP servers for local workflows.
 */
export function isPrivateMcpUrlRestricted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KAKI_AUTH?.trim() === '1' && env.KAKI_ALLOW_PRIVATE_MCP_URLS?.trim() !== '1';
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  if (isIP(host) !== 4) return undefined;
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function isBlockedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918 private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale / cloud metadata)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & 169.254.169.254 metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF reserved)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918 private)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Groups(host: string): number[] | undefined {
  if (isIP(host) !== 6) return undefined;
  let normalized = host.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (ipv4Tail === undefined) return undefined;
    const high = ((ipv4Tail[0] << 8) | ipv4Tail[1]).toString(16);
    const low = ((ipv4Tail[2] << 8) | ipv4Tail[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] === '' ? [] : (halves[0]?.split(':') ?? []);
  const right = halves.length === 2 && halves[1] !== '' ? (halves[1]?.split(':') ?? []) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return undefined;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => '0'),
    ...right,
  ];
  if (groups.length !== 8) return undefined;
  const parsed = groups.map((group) => Number.parseInt(group, 16));
  if (parsed.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff)) {
    return undefined;
  }
  return parsed;
}

function isBlockedIpv6(host: string): boolean {
  const groups = expandIpv6Groups(host);
  if (groups === undefined) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;

  // Unspecified :: and loopback ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and NAT64 well-known prefix (64:ff9b::/96)
  const isV4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isV4Compat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (isV4Mapped || isV4Compat || isNat64) {
    const octets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    if (isBlockedIpv4Octets(octets)) return true;
  }

  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (includes fd00:ec2::254 AWS IMDS)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** True when a hostname or IP literal resolves to loopback, private, link-local, or metadata space. */
export function isBlockedMcpHostOrIp(rawHost: string): boolean {
  const unbracketed = rawHost.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (unbracketed === '') return true;
  if (unbracketed.includes('%')) return true; // IPv6 scoped zone identifier

  if (
    unbracketed === 'localhost' ||
    unbracketed.endsWith('.localhost') ||
    unbracketed === 'metadata' ||
    unbracketed === 'instance-data' ||
    unbracketed === 'metadata.goog' ||
    unbracketed === 'metadata.google.internal' ||
    unbracketed.endsWith('.local') ||
    unbracketed.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(unbracketed);
  if (ipv4 !== undefined) return isBlockedIpv4Octets(ipv4);
  if (isIP(unbracketed) === 6) return isBlockedIpv6(unbracketed);
  return false;
}

/**
 * Validate an HTTP(S) MCP endpoint URL, rejecting non-HTTP schemes, embedded credentials, and
 * private/loopback/metadata hosts when `KAKI_AUTH=1` SSRF protection is active.
 */
export function validateHttpMcpUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (trimmed === '') {
    return { ok: false, error: 'The MCP server needs its URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid http:// or https:// MCP server URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'MCP server URL must start with http:// or https://.' };
  }
  if (urlHasCredentials(trimmed)) {
    return { ok: false, error: credentialsInUrlMessage('MCP server') };
  }
  if (isPrivateMcpUrlRestricted(env) && isBlockedMcpHostOrIp(parsed.hostname)) {
    return {
      ok: false,
      error:
        'Private, loopback, and metadata MCP URLs are not allowed when KAKI_AUTH=1. Use a public https:// endpoint or set KAKI_ALLOW_PRIVATE_MCP_URLS=1 for trusted internal hosts.',
    };
  }
  return { ok: true, url: trimmed };
}

function normalizeServerName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'The MCP server needs a name.' };
  }
  const name = raw.trim();
  if (name.length > MAX_SERVER_NAME_LENGTH) {
    return { ok: false, error: `MCP server name must be ${MAX_SERVER_NAME_LENGTH} characters or fewer.` };
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: 'MCP server name contains invalid control characters.' };
  }
  return { ok: true, name };
}

const FORBIDDEN_HTTP_STDIO_KEYS = ['command', 'args', 'env', 'cwd'] as const;

/**
 * The optional `workspaces` list of one mcp.json entry: the workspace ids the server is bound to.
 * Absent means the entry follows the deployment mode when it is loaded (see loadLocalMcpServers).
 */
function parseWorkspacesField(spec: Record<string, unknown>, name: string): string[] | undefined {
  if (spec.workspaces === undefined) return undefined;
  if (
    !Array.isArray(spec.workspaces) ||
    spec.workspaces.some((entry) => typeof entry !== 'string' || entry.trim() === '')
  ) {
    throw new McpConfigError(
      `MCP server "${name}" workspaces must be an array of non-empty workspace ids.`,
    );
  }
  return spec.workspaces.map((entry) => (entry as string).trim());
}

/**
 * Validate and normalize workspace-stored MCP settings from an HTTP API request.
 * Never accepts `command`/`stdio` fields over HTTP so workspace admins cannot configure RCE vectors.
 */
export function normalizeWorkspaceMcpSettings(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; settings: { name: string; url: string } } | { ok: false; error: string } {
  if (!isObject(value)) {
    return { ok: false, error: 'Settings must be a JSON object.' };
  }
  for (const forbidden of FORBIDDEN_HTTP_STDIO_KEYS) {
    if (forbidden in value && value[forbidden] !== undefined) {
      return {
        ok: false,
        error:
          'Local stdio commands cannot be configured over the workspace API. Enter an http:// or https:// MCP server URL, or configure stdio servers in local mcp.json.',
      };
    }
  }
  if (value.transport === 'stdio' || value.type === 'stdio') {
    return {
      ok: false,
      error:
        'Local stdio commands cannot be configured over the workspace API. Enter an http:// or https:// MCP server URL, or configure stdio servers in local mcp.json.',
    };
  }
  const name = normalizeServerName(value.name);
  if (!name.ok) return name;
  const rawUrl = typeof value.url === 'string' ? value.url : '';
  const url = validateHttpMcpUrl(rawUrl, env);
  if (!url.ok) return url;
  return {
    ok: true,
    settings: {
      name: name.name,
      url: url.url,
    },
  };
}

function parseStringRecord(value: unknown, label: string): Record<string, string> {
  if (!isObject(value)) {
    throw new McpConfigError(`${label} must be a JSON object of string values.`);
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new McpConfigError(`${label}.${key} must be a string.`);
    }
    out[key] = entry;
  }
  return out;
}

/** Parse a `{ mcpServers: { ... } }` JSON value into validated server configs. */
export function parseMcpConfigObject(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): McpServerConfig[] {
  if (!isObject(raw)) {
    throw new McpConfigError('mcp.json must contain a JSON object.');
  }
  if (raw.mcpServers === undefined) return [];
  if (!isObject(raw.mcpServers)) {
    throw new McpConfigError('mcp.json "mcpServers" must be a JSON object.');
  }

  const servers: McpServerConfig[] = [];
  for (const [rawName, spec] of Object.entries(raw.mcpServers)) {
    const normalizedName = normalizeServerName(rawName);
    if (!normalizedName.ok) {
      throw new McpConfigError(normalizedName.error);
    }
    const name = normalizedName.name;
    if (!isObject(spec)) {
      throw new McpConfigError(`MCP server "${name}" must be a JSON object.`);
    }
    if (spec.disabled === true) continue;

    const hasCommand = typeof spec.command === 'string' && spec.command.trim() !== '';
    const hasUrl = typeof spec.url === 'string' && spec.url.trim() !== '';
    if (hasCommand && hasUrl) {
      throw new McpConfigError(`MCP server "${name}" cannot specify both "command" and "url".`);
    }

    if (hasCommand) {
      const command = (spec.command as string).trim();
      let args: string[] = [];
      if (spec.args !== undefined) {
        if (!Array.isArray(spec.args) || spec.args.some((arg) => typeof arg !== 'string')) {
          throw new McpConfigError(`MCP server "${name}" args must be an array of strings.`);
        }
        args = [...spec.args];
      }
      const serverEnv =
        spec.env === undefined ? undefined : parseStringRecord(spec.env, `MCP server "${name}" env`);
      if (spec.cwd !== undefined && (typeof spec.cwd !== 'string' || spec.cwd.trim() === '')) {
        throw new McpConfigError(`MCP server "${name}" cwd must be a non-empty string.`);
      }
      const workspaces = parseWorkspacesField(spec, name);
      servers.push({
        kind: 'stdio',
        name,
        command,
        args,
        ...(serverEnv === undefined ? {} : { env: serverEnv }),
        ...(typeof spec.cwd === 'string' ? { cwd: spec.cwd.trim() } : {}),
        ...(workspaces === undefined ? {} : { workspaces }),
      });
      continue;
    }

    if (hasUrl) {
      const validated = validateHttpMcpUrl(spec.url as string, env);
      if (!validated.ok) {
        throw new McpConfigError(`MCP server "${name}": ${validated.error}`);
      }
      const headers =
        spec.headers === undefined
          ? {}
          : parseStringRecord(spec.headers, `MCP server "${name}" headers`);
      const workspaces = parseWorkspacesField(spec, name);
      servers.push({
        kind: 'http',
        name,
        url: validated.url,
        headers,
        source: 'local_file',
        ...(workspaces === undefined ? {} : { workspaces }),
      });
      continue;
    }

    throw new McpConfigError(`MCP server "${name}" must define a non-empty "command" or "url".`);
  }

  return servers;
}

/** Workspace ids already warned about, so an unbound mcp.json entry is named once per process. */
const unboundServersWarned = new Set<string>();

/**
 * Whether this deployment runs in multi-user mode (`KAKI_AUTH=1`, password or Google sign-in),
 * the same detection the auth module uses. Everything else is the local-owner mode: one person
 * on loopback who owns every workspace.
 */
function isMultiUserMode(env: NodeJS.ProcessEnv): boolean {
  return env.KAKI_AUTH?.trim() === '1';
}

/**
 * Whether one parsed mcp.json entry serves this workspace. An entry bound by its `workspaces`
 * list serves only those ids. An unbound entry follows the deployment mode: the local owner's
 * workspaces in local mode, and no workspace at all in multi-user mode.
 */
function serverAppliesToWorkspace(
  server: McpServerConfig,
  workspaceId: string,
  multiUser: boolean,
): boolean {
  if (server.workspaces !== undefined) return server.workspaces.includes(workspaceId);
  return !multiUser;
}

/**
 * Load local `mcp.json` servers for a workspace. The built-in sample workspace never receives
 * any of them, even when `KAKI_MCP_CONFIG` is explicitly set, so practice visitors can never
 * reach the operator's private connections.
 *
 * Each entry may bind itself with `"workspaces": ["<workspaceId>", ...]`. An entry without a
 * list applies to the local owner's workspaces in local-owner mode (`KAKI_AUTH` unset or
 * `local`); in multi-user mode (`KAKI_AUTH=1`) it applies to no workspace, and each unbound
 * entry is named once with a console warning.
 */
export async function loadLocalMcpServers(
  workspaceId: string,
  options: McpConfigOptions = {},
): Promise<McpServerConfig[]> {
  const env = options.env ?? process.env;
  if (workspaceId === SAMPLE_WORKSPACE_ID) {
    return [];
  }

  const explicitPath = env.KAKI_MCP_CONFIG?.trim();
  const hasExplicitPath = explicitPath !== undefined && explicitPath !== '';
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const cwd = options.cwd ?? process.cwd();
  const filePath = hasExplicitPath ? path.resolve(cwd, explicitPath) : path.join(repoRoot, 'mcp.json');

  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (!hasExplicitPath && code === 'ENOENT') {
      return [];
    }
    throw new McpConfigError(
      `Could not read MCP config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new McpConfigError(`MCP config at ${filePath} is not valid JSON.`);
  }

  const servers = parseMcpConfigObject(parsed, env);
  const multiUser = isMultiUserMode(env);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  return servers.filter((server) => {
    if (serverAppliesToWorkspace(server, workspaceId, multiUser)) return true;
    if (server.workspaces === undefined && multiUser && !unboundServersWarned.has(server.name)) {
      unboundServersWarned.add(server.name);
      warn(
        `kaki mcp: mcp.json server "${server.name}" has no "workspaces" list, so in multi-user mode (KAKI_AUTH=1) it applies to no workspace. Add "workspaces": ["<workspaceId>"] to bind it.`,
      );
    }
    return false;
  });
}

/** Convert a workspace's saved HTTP MCP tool settings into a validated HTTP server config. */
export function httpServerConfigFromSettings(
  settings: McpHttpServerSettings,
  tokenOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): McpHttpServerConfig {
  const normalized = normalizeWorkspaceMcpSettings(
    { name: settings.name, url: settings.url },
    env,
  );
  if (!normalized.ok) {
    throw new McpConfigError(normalized.error);
  }
  const bearer = (tokenOverride ?? settings.token ?? '').trim();
  const headers: Record<string, string> = {};
  if (bearer !== '') {
    headers.authorization = `Bearer ${bearer}`;
  }
  return {
    kind: 'http',
    name: normalized.settings.name,
    url: normalized.settings.url,
    headers,
    source: 'workspace',
  };
}

/**
 * Merge local `mcp.json` servers and the workspace's stored remote HTTP MCP server cleanly.
 * When both define the same server name, the workspace's explicit server entry wins.
 */
export async function resolveWorkspaceMcpServers(
  workspaceId: string,
  tools?: WorkspaceTools,
  options: McpConfigOptions = {},
): Promise<McpServerConfig[]> {
  const env = options.env ?? process.env;
  const localServers = await loadLocalMcpServers(workspaceId, options);
  const byName = new Map<string, McpServerConfig>();
  for (const server of localServers) {
    byName.set(server.name, server);
  }
  if (tools?.mcp !== undefined) {
    const remote = httpServerConfigFromSettings(tools.mcp, undefined, env);
    byName.set(remote.name, remote);
  }
  return [...byName.values()];
}
