import { createMcpRuntime, normalizeWorkspaceMcpSettings } from '../../mcp';
import type { ToolConnector } from '../connector';

/** Remote HTTP MCP server: a server name, an http(s) endpoint URL, and an optional Bearer token. */
export const mcpConnector: ToolConnector = {
  kind: 'mcp',
  normalizeSettings(value) {
    return normalizeWorkspaceMcpSettings(value, process.env);
  },
  test(settings, token) {
    const name = typeof settings.name === 'string' ? settings.name : '';
    const url = typeof settings.url === 'string' ? settings.url : '';
    return createMcpRuntime({ env: process.env }).probeHttpServer({ name, url }, token);
  },
  async listTargets() {
    return [];
  },
  targetRef() {
    return undefined;
  },
};
