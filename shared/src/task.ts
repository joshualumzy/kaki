import { isNonEmptyString, isObject, isString } from './guards';
import type { Role } from './roles';
import { isRoleIn } from './scenario';
import type { Scenario } from './scenarioTypes';

/** The kind of background action a task can run for its assignee. */
export type ActionKind =
  | 'gitea_issue'
  | 'mattermost_post'
  | 'email'
  | 'wiki_page'
  | 'calendar_event'
  | 'mcp_tool';

/** Why the server created a task itself, when it is a meeting milestone rather than a follow-up. */
export type TaskPurpose = 'meeting_minutes';

/** A draft action the assignee must approve before anything is written. */
export interface ActionDraft {
  target: string;
  subject: string;
  body: string;
}

/** The exact MCP server and tool chosen for an `mcp_tool` task. */
export interface McpTarget {
  server: string;
  tool: string;
  label?: string;
}

/** Where the fit check for a to-do stands. */
export type ActionFitStatus = 'ready' | 'none' | 'error';

/**
 * The model's judgement of whether a connected tool really fits a to-do, cached on the task so
 * rendering never calls the model. `kind` is set only when a connected tool fits.
 */
export interface ActionFit {
  status: ActionFitStatus;
  kind?: ActionKind;
  /** One short plain-words reason, shown on the card. */
  reason: string;
  /** Set when the to-do's tool is not connected in this workspace: the card can never be sent. */
  toolMissing?: true;
  /** The chosen MCP server name when `kind === 'mcp_tool'`. */
  mcpServer?: string;
  /** The chosen MCP tool name when `kind === 'mcp_tool'`. */
  mcpTool?: string;
  /** Human-readable label for the chosen MCP tool when `kind === 'mcp_tool'`. */
  mcpLabel?: string;
}

/** Lifecycle state of a task on the Shared Action Panel. */
export type TaskStatus =
  | 'SUGGESTED'
  | 'DISMISSED'
  | 'DISPATCHED'
  | 'CLAIMED'
  | 'DRAFT_READY'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SYNCED'
  | 'SUPERSEDED';

/**
 * The exact task the speaker committed to, captured when the commitment was recorded. Any later change to the work
 * (title, context or action) is a different task, so the old commitment cannot authorise it.
 */
interface AssignmentScope {
  title: string;
  context: string;
  actionKind?: ActionKind;
}

/**
 * The grounded transcript line where the assignee volunteered for the task. It is recorded by the trusted notetaker
 * from the actual transcript speaker, never chosen by the model, so the responder can hold them to their own words.
 */
export interface AssignmentEvidence {
  /** The speaker exactly as they appear in the transcript. */
  speaker: string;
  /** The verbatim transcript line that states the commitment. */
  quote: string;
  /** The complete task snapshot at the moment the commitment was recorded. */
  scope: AssignmentScope;
}

/** The one task record the server owns, from suggestion to meeting sync. */
export interface Task {
  id: string;
  title: string;
  context: string;
  suggestedAssignee: Role;
  assignee?: Role;
  /** Roles that were offered this task and turned it down; the task is back to SUGGESTED. */
  declinedBy?: Role[];
  actionKind?: ActionKind;
  /** The server-owned milestone this task serves, if it was not created from a person's follow-up. */
  purpose?: TaskPurpose;
  /**
   * True when this is the visitor's authoritative follow-up for a settled topic. A later suggestion of the same
   * deliverable for the same owner on that topic is the same card, however the decision was worded.
   */
  fromSettlement?: true;
  /**
   * The accepted decision this task announces, copied verbatim from the transcript. The notetaker only keeps a
   * model-selected quote when it matches a line on the current agenda item, so this is grounded, not proof that the
   * model picked the right decision.
   */
  decisionSource?: string;
  /** The agenda item this task came from, stamped by the notetaker so later callbacks stay on their own topic. */
  agendaItemTitle?: string;
  /**
   * Seconds since the meeting started at which the source transcript line was spoken, stamped by trusted server code
   * when the card is created. Artifacts use it to say where in the meeting they came from.
   */
  sourceSeconds?: number;
  /** The assignee's own grounded commitment this task came from, if they volunteered for it directly. */
  assignmentEvidence?: AssignmentEvidence;
  mode?: 'ACTION_AGENT' | 'MANUAL';
  /** The exact MCP server and tool selected when this task was claimed as an `mcp_tool` action. */
  mcpTarget?: McpTarget;
  draft?: ActionDraft;
  artifactUrl?: string;
  error?: string;
  /** The cached result of checking which connected tool fits this to-do, if it has been checked. */
  fit?: ActionFit;
  /**
   * True when the server restarted while this task was being worked on. It is set by the restore and cleared by the
   * next transition, so nothing retries it automatically: only the assignee tapping Retry does.
   */
  interrupted?: boolean;
  status: TaskStatus;
  updatedAt: string;
}

/** The input for suggesting a new task. */
export interface SuggestInput {
  title: string;
  context: string;
  suggestedAssignee: Role;
  actionKind?: ActionKind;
  /** The accepted decision this task announces, verbatim from the transcript. */
  decisionSource?: string;
  /** The agenda item this task came from, stamped by the notetaker; never chosen by the model. */
  agendaItemTitle?: string;
  /**
   * The exact held card the sender means, when settling a topic. The server revises that card by id
   * and never guesses a card from matching topic, role and kind.
   */
  cardId?: string;
}

/** Every status, in lifecycle order. */
export const TASK_STATUSES: readonly TaskStatus[] = [
  'SUGGESTED',
  'DISMISSED',
  'DISPATCHED',
  'CLAIMED',
  'DRAFT_READY',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'SYNCED',
  'SUPERSEDED',
];

/** Every action kind Kaki knows how to draft. */
export const ACTION_KINDS: readonly ActionKind[] = [
  'gitea_issue',
  'mattermost_post',
  'email',
  'wiki_page',
  'calendar_event',
  'mcp_tool',
];

/** The short tool name a person sees for each action kind. */
export const ACTION_KIND_LABELS: Record<ActionKind, string> = {
  gitea_issue: 'Gitea',
  mattermost_post: 'Mattermost',
  email: 'Email',
  wiki_page: 'Wiki',
  calendar_event: 'Calendar',
  mcp_tool: 'MCP',
};

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  SUGGESTED: ['DISPATCHED', 'DISMISSED', 'SUPERSEDED'],
  DISMISSED: [],
  DISPATCHED: ['CLAIMED', 'SUGGESTED', 'DISMISSED', 'SUPERSEDED'],
  CLAIMED: ['DRAFT_READY', 'COMPLETED', 'FAILED', 'SUPERSEDED'],
  DRAFT_READY: ['RUNNING', 'SUPERSEDED'],
  RUNNING: ['COMPLETED', 'FAILED', 'SUPERSEDED'],
  COMPLETED: ['SYNCED', 'SUPERSEDED'],
  FAILED: ['RUNNING', 'CLAIMED', 'SUPERSEDED'],
  SYNCED: ['SUPERSEDED'],
  SUPERSEDED: [],
};

/** True when a task may move from one status to another; nothing else is legal. */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** True when a value is a known task status. */
function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

/** True when a value is a known action kind. */
export function isActionKind(value: unknown): value is ActionKind {
  return typeof value === 'string' && (ACTION_KINDS as readonly string[]).includes(value);
}

/** True when a value is a known task purpose. */
export function isTaskPurpose(value: unknown): value is TaskPurpose {
  return value === 'meeting_minutes';
}

/** True when a value is a complete action draft. */
export function isActionDraft(value: unknown): value is ActionDraft {
  return (
    isObject(value) && isString(value.target) && isString(value.subject) && isString(value.body)
  );
}

/** True when a value names an MCP server and tool, with an optional non-empty label. */
export function isMcpTarget(value: unknown): value is McpTarget {
  return (
    isObject(value) &&
    isNonEmptyString(value.server) &&
    isNonEmptyString(value.tool) &&
    (value.label === undefined || isNonEmptyString(value.label))
  );
}

/** True when a value is a cached fit judgement with a valid status and, for ready, a known kind. */
export function isActionFit(value: unknown): value is ActionFit {
  if (!isObject(value) || typeof value.reason !== 'string') return false;
  if (value.toolMissing !== undefined && value.toolMissing !== true) return false;
  if (value.status === 'ready') {
    if (!isActionKind(value.kind)) return false;
    if (value.kind === 'mcp_tool') {
      return (
        (value.mcpServer === undefined || isNonEmptyString(value.mcpServer)) &&
        (value.mcpTool === undefined || isNonEmptyString(value.mcpTool)) &&
        (value.mcpLabel === undefined || isNonEmptyString(value.mcpLabel))
      );
    }
    return (
      value.mcpServer === undefined &&
      value.mcpTool === undefined &&
      value.mcpLabel === undefined
    );
  }
  if (value.status === 'none' || value.status === 'error') {
    return (
      value.kind === undefined &&
      value.mcpServer === undefined &&
      value.mcpTool === undefined &&
      value.mcpLabel === undefined
    );
  }
  return false;
}

/** True when a value is a complete snapshot of the task a speaker volunteered for. */
function isAssignmentScope(value: unknown): value is AssignmentScope {
  return (
    isObject(value) &&
    isNonEmptyString(value.title) &&
    isString(value.context) &&
    (value.actionKind === undefined || isActionKind(value.actionKind))
  );
}

/** True when a value is a grounded assignment evidence object recorded from the transcript. */
export function isAssignmentEvidence(value: unknown): value is AssignmentEvidence {
  return (
    isObject(value) &&
    isNonEmptyString(value.speaker) &&
    isNonEmptyString(value.quote) &&
    isAssignmentScope(value.scope)
  );
}

/** True when a value is a complete task whose roles belong to the scenario. */
export function isTask(value: unknown, scenario: Scenario): value is Task {
  return (
    isObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.title) &&
    isString(value.context) &&
    isRoleIn(scenario, value.suggestedAssignee) &&
    (value.assignee === undefined || isRoleIn(scenario, value.assignee)) &&
    (value.declinedBy === undefined ||
      (Array.isArray(value.declinedBy) && value.declinedBy.every((role) => isRoleIn(scenario, role)))) &&
    (value.actionKind === undefined || isActionKind(value.actionKind)) &&
    (value.purpose === undefined || isTaskPurpose(value.purpose)) &&
    (value.decisionSource === undefined || isNonEmptyString(value.decisionSource)) &&
    (value.agendaItemTitle === undefined || isNonEmptyString(value.agendaItemTitle)) &&
    (value.sourceSeconds === undefined ||
      (typeof value.sourceSeconds === 'number' && Number.isFinite(value.sourceSeconds) && value.sourceSeconds >= 0)) &&
    (value.assignmentEvidence === undefined || isAssignmentEvidence(value.assignmentEvidence)) &&
    (value.mode === undefined || value.mode === 'ACTION_AGENT' || value.mode === 'MANUAL') &&
    (value.mcpTarget === undefined || isMcpTarget(value.mcpTarget)) &&
    (value.draft === undefined || isActionDraft(value.draft)) &&
    (value.fit === undefined || isActionFit(value.fit)) &&
    (value.artifactUrl === undefined || isString(value.artifactUrl)) &&
    (value.error === undefined || isString(value.error)) &&
    (value.interrupted === undefined || typeof value.interrupted === 'boolean') &&
    isTaskStatus(value.status) &&
    isString(value.updatedAt)
  );
}

/** True when a value is a valid task suggestion for the scenario. */
export function isSuggestInput(value: unknown, scenario: Scenario): value is SuggestInput {
  return (
    isObject(value) &&
    isNonEmptyString(value.title) &&
    isNonEmptyString(value.context) &&
    isRoleIn(scenario, value.suggestedAssignee) &&
    (value.actionKind === undefined || isActionKind(value.actionKind)) &&
    // `purpose`, `fromSettlement`, and `mcpTarget` are server-internal: a request body carrying any of them is
    // rejected, never silently accepted.
    !('purpose' in value) &&
    !('fromSettlement' in value) &&
    !('mcpTarget' in value) &&
    (value.decisionSource === undefined || isNonEmptyString(value.decisionSource)) &&
    (value.agendaItemTitle === undefined || isNonEmptyString(value.agendaItemTitle)) &&
    (value.cardId === undefined || isNonEmptyString(value.cardId))
  );
}
