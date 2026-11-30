import type { ActionKind } from '@kaki/shared';
import { llmFromEnv, smartLlmFromEnv } from '../services/llm';
import type { KakiModule } from '../core/modules';
import type { McpRuntime } from '../mcp';
import { createCalendarModule } from './calendar';
import { createEmailModule } from './email';
import { createFitModule } from './fit';
import { createGiteaModule } from './gitea';
import { createMattermostModule } from './mattermost';
import { createMcpActionModule } from './mcp';
import { missingActionEnv } from './tools';
import { createWikiModule } from './wiki';
import type { TaskCalendarLifecycle } from '../meeting/taskCalendarEvents';

export { createMcpActionModule } from './mcp';
export { calendarFromEnv, missingActionEnv } from './tools';

/** Logs at startup which sample-workspace tools are unconfigured and what they are missing. */
export function logMissingActionConfig(env: NodeJS.ProcessEnv = process.env): void {
  const entries = Object.entries(missingActionEnv(env)) as Array<[ActionKind, string[]]>;
  if (entries.length === 0) return;
  console.error(
    `kaki action: sample workspace tools are not configured: ${entries
      .map(([kind, names]) => `${kind} (missing ${names.join(', ')})`)
      .join('; ')}. Tasks that need them will fail at draft time instead of drafting.`,
  );
}

/**
 * Fresh Action modules for one meeting instance, one per tool. The modules read the meeting's
 * workspace tools through `ctx.tools()`, so two meetings never share a connection and no module
 * reads the environment itself.
 */
export function createActionModules(
  deps: {
    calendarEvents?: TaskCalendarLifecycle;
    workspaceId?: string;
    timeZone?: string;
    mcp?: McpRuntime;
  } = {},
): KakiModule[] {
  const fastLlm = llmFromEnv();
  const smartLlm = smartLlmFromEnv();
  return [
    createFitModule({
      llm: fastLlm,
      ...(deps.mcp === undefined ? {} : { mcp: deps.mcp }),
    }),
    createGiteaModule({ llm: smartLlm }),
    createMattermostModule({ llm: smartLlm }),
    createEmailModule({ llm: smartLlm }),
    createWikiModule({ llm: smartLlm }),
    createCalendarModule({
      llm: smartLlm,
      ...(deps.calendarEvents === undefined ? {} : { events: deps.calendarEvents }),
      ...(deps.workspaceId === undefined ? {} : { workspaceId: deps.workspaceId }),
      ...(deps.timeZone === undefined ? {} : { timeZone: deps.timeZone }),
    }),
    createMcpActionModule({
      llm: smartLlm,
      ...(deps.mcp === undefined ? {} : { mcp: deps.mcp }),
      ...(deps.workspaceId === undefined ? {} : { workspaceId: deps.workspaceId }),
    }),
  ];
}
