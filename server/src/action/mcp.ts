import { errorMessage, isObject, type McpTarget, type Task } from '@kaki/shared';
import type { KakiModule } from '../core/modules';
import {
  defaultMcpRuntime,
  McpConfigError,
  type McpContentBlock,
  type McpRuntime,
  type McpToolCallResult,
} from '../mcp';
import type { ChatMessage, LlmClient } from '../services/llm';
import { SAMPLE_WORKSPACE_ID } from '../workspace/constants';
import { draftString, parseDraftObject } from './draft';
import {
  acceptedDecisionBlock,
  draftSourceText,
  groundableValues,
  memorySourceBlock,
  unsupportedDraftDetails,
  unsupportedGroundedValues,
} from './draftGrounding';
import {
  ActionError,
  createActionModule,
  factsForTask,
  plainReason,
  type ActionTranscriptLine,
} from './runner';

/** Options for the MCP action module; tests inject a fake LLM or MCP runtime. */
export interface McpActionModuleOptions {
  llm?: LlmClient;
  mcp?: McpRuntime;
  workspaceId?: string;
}

interface McpDraftReply {
  summary: string;
  arguments: Record<string, unknown>;
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function parseSlashTarget(raw: string | undefined): McpTarget | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/^mcp:/i, '');
  const slashIndex = trimmed.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) return undefined;
  const server = trimmed.slice(0, slashIndex).trim();
  const tool = trimmed.slice(slashIndex + 1).trim();
  if (server === '' || tool === '') return undefined;
  return { server, tool };
}

// The server-owned target is authoritative: the draft's `target` is display text a person could
// edit, and approval must never redirect an action to a different server or tool.
function resolveMcpTarget(task: Task): McpTarget | undefined {
  if (task.mcpTarget !== undefined) {
    return { ...task.mcpTarget };
  }
  if (
    task.fit?.kind === 'mcp_tool' &&
    task.fit.mcpServer !== undefined &&
    task.fit.mcpTool !== undefined
  ) {
    return {
      server: task.fit.mcpServer,
      tool: task.fit.mcpTool,
      ...(task.fit.mcpLabel === undefined ? {} : { label: task.fit.mcpLabel }),
    };
  }
  return parseSlashTarget(task.draft?.target);
}

function parseMcpDraft(reply: string): McpDraftReply | undefined {
  const value = parseDraftObject(reply);
  if (value === undefined) return undefined;
  const summary = draftString(value, 'summary').trim();
  if (summary === '' || !isObject(value.arguments)) return undefined;
  return { summary, arguments: { ...value.arguments } };
}

function collectStringValues(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.trim() !== '') into.push(value);
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, into);
    return into;
  }
  if (isObject(value)) {
    for (const entry of Object.values(value)) collectStringValues(entry, into);
  }
  return into;
}

function unsupportedEmailAddresses(values: readonly string[], allowedSource: string): string[] {
  const allowedLower = allowedSource.toLowerCase();
  const problems: string[] = [];
  for (const text of values) {
    for (const match of text.matchAll(EMAIL_PATTERN)) {
      const email = match[0];
      if (!allowedLower.includes(email.toLowerCase())) {
        problems.push(`"${email}" is not in the task context`);
      }
    }
  }
  return [...new Set(problems)];
}

/**
 * The AI provider's failure in words safe for the task card: never the raw upstream body, which
 * could carry credentials or response dumps. The redacted detail stays in the server log only.
 */
function safeProviderFailure(error: unknown): string {
  const status = /HTTP (\d{3})/.exec(errorMessage(error))?.[1];
  return status === undefined
    ? 'The AI provider could not be reached.'
    : `The AI provider rejected the request (HTTP ${status}).`;
}

function transcriptSourceBlock(transcript: readonly ActionTranscriptLine[]): string {
  if (transcript.length === 0) return '';
  const lines = transcript.map((line) => `${line.speaker}: ${line.text}`).join('\n');
  return `\n\nMeeting transcript:\n${lines}`;
}

function extractResultUrl(result: McpToolCallResult): string {
  if (result.artifactUrl !== undefined && /^https?:\/\/\S+$/i.test(result.artifactUrl.trim())) {
    return result.artifactUrl.trim();
  }
  const blockUrl = (block: McpContentBlock): string | undefined => {
    if (block.uri !== undefined && /^https?:\/\/\S+$/i.test(block.uri.trim())) {
      return block.uri.trim();
    }
    if (block.text !== undefined) {
      const match = /https?:\/\/[^\s)>\]"']+/i.exec(block.text);
      if (match !== null) return match[0];
    }
    return undefined;
  };
  for (const block of result.content) {
    const found = blockUrl(block);
    if (found !== undefined) return found;
  }
  const textMatch = /https?:\/\/[^\s)>\]"']+/i.exec(result.text);
  return textMatch?.[0] ?? '';
}

/**
 * Create the action module that drafts grounded JSON tool arguments for a connected MCP tool and
 * executes `tools/call` only after a human approves the draft.
 */
export function createMcpActionModule({
  llm,
  mcp = defaultMcpRuntime,
  workspaceId: defaultWorkspaceId,
}: McpActionModuleOptions = {}): KakiModule {
  return createActionModule({
    name: 'action-mcp',
    kind: 'mcp_tool',
    appendFooter: false,
    async draft(task, signal, scenario, _visitorName, memory, tools, actionContext) {
      if (llm === undefined) {
        throw new ActionError('The LLM is not configured, so the MCP action cannot be drafted.');
      }
      const target = resolveMcpTarget(task);
      if (target === undefined) {
        throw new ActionError('No MCP tool is selected for this task.');
      }
      const workspaceId = actionContext?.workspaceId ?? defaultWorkspaceId ?? SAMPLE_WORKSPACE_ID;

      let discovered;
      try {
        discovered = await mcp.listTools(workspaceId, tools);
      } catch (error) {
        if (error instanceof McpConfigError) throw new ActionError(error.message);
        throw new ActionError(plainReason(error, `MCP server "${target.server}"`));
      }

      const toolSpec = discovered.find(
        (candidate) => candidate.server === target.server && candidate.name === target.tool,
      );
      if (toolSpec === undefined) {
        throw new ActionError(
          `MCP tool "${target.server}/${target.tool}" is not connected for this workspace.`,
        );
      }

      const roleId = task.assignee ?? task.suggestedAssignee;
      const role = scenario.roles.find((candidate) => candidate.id === roleId);
      const knownFacts = factsForTask(task, scenario, roleId, true);
      const ownerLine = role !== undefined ? `\nOwner role: ${role.label}` : '';
      const factsBlock =
        knownFacts.length > 0 ? `\n\nKnown facts:\n- ${knownFacts.join('\n- ')}` : '';
      const transcript = actionContext?.transcript ?? [];
      const schemaText = JSON.stringify(toolSpec.inputSchema, null, 2);

      const messages: ChatMessage[] = [
        {
          role: 'system',
          content:
            `You prepare arguments for the connected MCP tool "${toolSpec.server}/${toolSpec.name}". ` +
            'Reply with one JSON object and nothing else: {"summary": "...", "arguments": { ... }}. ' +
            '"summary" is one short, plain-English sentence describing what the tool call will do. ' +
            '"arguments" must conform to the tool inputSchema below. ' +
            'Ground every value strictly in the task, its context, the accepted decision, the meeting transcript, and any known facts directly about the same topic. ' +
            'Do not invent dates, times, numbers, email addresses, IDs, or placeholders such as [Insert ...]; omit optional fields whose values are not stated. ' +
            'If a time of day has no AM or PM in the source, keep it without AM or PM. Never write "effective immediately" unless the source states it.',
        },
        {
          role: 'user',
          content:
            `MCP tool: ${toolSpec.server}/${toolSpec.name}\n` +
            `Description: ${toolSpec.description || toolSpec.label}\n` +
            `Input schema:\n${schemaText}\n\n` +
            `Task: ${task.title}${ownerLine}\n\n` +
            `Context:\n${task.context}` +
            `${factsBlock}` +
            `${acceptedDecisionBlock(task.decisionSource)}` +
            `${memorySourceBlock(memory)}` +
            `${transcriptSourceBlock(transcript)}`,
        },
      ];

      let reply: string;
      try {
        reply = await llm.complete(messages, { json: true, signal });
      } catch (error) {
        throw new ActionError(`Could not draft the MCP tool call. ${safeProviderFailure(error)} Press Retry.`);
      }

      const parsed = parseMcpDraft(reply);
      if (parsed === undefined) {
        throw new ActionError(
          'The LLM did not return usable JSON with a summary and arguments object.',
        );
      }

      const transcriptText = transcript.map((line) => `${line.speaker}: ${line.text}`).join('\n');
      const groundedSource = [
        draftSourceText(task, knownFacts, memory),
        transcriptText,
      ]
        .filter((part) => part.trim() !== '')
        .join('\n');

      const stringValues = [parsed.summary, ...collectStringValues(parsed.arguments)];
      const unsupported = [
        ...stringValues.flatMap((value) => unsupportedDraftDetails(value, groundedSource)),
        ...unsupportedGroundedValues([parsed.summary, ...groundableValues(parsed.arguments)], groundedSource),
        ...unsupportedEmailAddresses(stringValues, `${groundedSource}\n${schemaText}`),
      ];
      const uniqueUnsupported = [...new Set(unsupported)];
      if (uniqueUnsupported.length > 0) {
        throw new ActionError(
          `The draft adds details the task does not support: ${uniqueUnsupported.join('; ')}. Edit the task or retry.`,
        );
      }

      return {
        target: `${target.server}/${target.tool}`,
        subject: parsed.summary,
        body: JSON.stringify(parsed.arguments, null, 2),
      };
    },
    async run(task, signal, _scenario, _visitorName, tools, _meetingId, actionContext) {
      const draft = task.draft;
      if (draft === undefined) {
        throw new ActionError('The task has no draft to run.');
      }

      let parsedArgs: unknown;
      try {
        parsedArgs = JSON.parse(draft.body);
      } catch {
        throw new ActionError('The tool arguments must be valid JSON.');
      }
      if (!isObject(parsedArgs)) {
        throw new ActionError('The tool arguments must be valid JSON.');
      }

      const target = resolveMcpTarget(task);
      if (target === undefined) {
        throw new ActionError('No MCP tool is selected for this task.');
      }
      const workspaceId = actionContext?.workspaceId ?? defaultWorkspaceId ?? SAMPLE_WORKSPACE_ID;

      let result: McpToolCallResult;
      try {
        result = await mcp.callTool(
          workspaceId,
          {
            server: target.server,
            tool: target.tool,
            arguments: { ...parsedArgs },
          },
          { tools, signal },
        );
      } catch (error) {
        if (error instanceof ActionError) throw error;
        if (error instanceof McpConfigError) throw new ActionError(error.message);
        throw new ActionError(plainReason(error, `MCP server "${target.server}"`));
      }

      if (result.isError) {
        const detail = result.text.trim().slice(0, 200);
        throw new ActionError(
          detail === ''
            ? `MCP tool "${target.server}/${target.tool}" reported an error.`
            : `MCP tool "${target.server}/${target.tool}" failed: ${detail}`,
        );
      }

      return extractResultUrl(result);
    },
  });
}
