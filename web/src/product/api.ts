import type { MeetingPace } from '@kaki/shared';
import { plainFailureMessage, plainServerText, SERVER_TROUBLE } from '../net/plainFailure';
import { fetchWithTimeout } from '../net/withTimeout';

export type WorkspaceKind = 'personal' | 'team' | 'sample';

/** One workspace in the account menu and the meeting picker. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: WorkspaceKind;
  role: string;
}

/** One tool's connection state as the workspace API reports it. */
export interface ToolStatus {
  kind: string;
  connected: boolean;
  /** True when a password is saved; the password itself is never sent back. */
  hasSecret: boolean;
  settings: Record<string, unknown>;
  lastOkAt: string | null;
  error?: string;
}

/** One agenda item as the meeting list and its editor show it. */
export interface MeetingAgendaItem {
  title: string;
  minutes?: number;
  ownerUserId?: string;
}

/** How one meeting's workspace calendar event stands. */
export interface CalendarSyncInfo {
  uid: string;
  sequence: number;
  state: 'not_connected' | 'synced' | 'error';
  error: string | null;
  syncedAt: string | null;
}

/** One meeting row on a workspace page. */
export interface MeetingSummary {
  id: string;
  title: string;
  status: string;
  scheduledFor: string | null;
  createdAt: string;
  endedAt: string | null;
  agenda: MeetingAgendaItem[];
  pace: MeetingPace | null;
  todoCount: number;
  ownerUserId: string | null;
  ownerName: string | null;
  calendar: CalendarSyncInfo | null;
}

export interface WorkspaceDetail {
  id: string;
  name: string;
  kind: WorkspaceKind;
  readOnly: boolean;
  people: Array<{ id: string; name: string; role: string }>;
  tools: ToolStatus[];
  meetings: MeetingSummary[];
  counts: { meetings: number; todos: number; records: number };
}

export interface MeetingInfo {
  title: string;
  workspaceName: string | null;
  scheduledFor: string | null;
  status: string;
  ownerName: string | null;
  /** Set only for an ended meeting's owner or a member: where its minutes can be read. */
  historyWorkspaceId: string | null;
}

export interface AgendaPayload {
  title: string;
  minutes?: number;
  /** The workspace member who owns the item, by stable account id. */
  ownerUserId?: string;
}

export interface MeetingCreated {
  id: string;
  link: string;
  /** The workspace calendar state, when the meeting was scheduled for later. */
  calendar: CalendarSyncInfo | null;
}

export interface CreateMeetingInput {
  workspaceId: string;
  title: string;
  agenda?: AgendaPayload[];
  pace?: MeetingPace;
  scheduledFor?: string;
  /** An existing workspace event this meeting updates instead of creating a second one. */
  calendarEvent?: { uid: string; fileId?: string };
}

export interface UpdateMeetingInput {
  title?: string;
  agenda?: AgendaPayload[];
  pace?: MeetingPace;
  scheduledFor?: string;
}

/** One ended meeting in a workspace's history. */
export interface MeetingHistoryItem {
  id: string;
  title: string;
  date: string;
  status: string;
}

/** One to-do in Kaki's copy of an ended meeting's minutes. */
export interface ArchivedTodo {
  id: string;
  title: string;
  owner: string;
  status: string;
  done: boolean;
}

/** How far the minutes got towards the team wiki. */
export type MinutesPublishStatus = 'draft' | 'publishing' | 'published' | 'failed';

export interface MeetingMinutesPublish {
  status: MinutesPublishStatus;
  artifactUrl?: string;
  error?: string;
}

/** Kaki's own copy of an ended meeting's minutes and to-dos. */
export interface MeetingMinutes {
  id: string;
  title: string;
  date: string;
  minutes: string | null;
  todos: ArchivedTodo[];
  canEdit: boolean;
  /** Whether this workspace has a wiki the minutes can be published to. */
  wikiConnected: boolean;
  /** The server's record of this meeting's publish attempt; null when none was drafted. */
  publish: MeetingMinutesPublish | null;
}

/** A failed API call, carrying the server's sentence and HTTP status when there was one. */
export class ProductApiError extends Error {
  readonly status: number;
  /** The server offers an explicit "Delete anyway" for this refusal. */
  readonly canDeleteAnyway: boolean;

  constructor(message: string, status: number, canDeleteAnyway = false) {
    super(message);
    this.name = 'ProductApiError';
    this.status = status;
    this.canDeleteAnyway = canDeleteAnyway;
  }
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = (await response.json()) as unknown;
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readJsonArray(response: Response): Promise<unknown[] | null> {
  try {
    const body = (await response.json()) as unknown;
    return Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function failure(response: Response): Promise<ProductApiError> {
  const body = await readJson(response);
  const serverText = plainServerText(body?.message) ?? plainServerText(body?.error);
  const signInEnded =
    typeof body?.signInEnded === 'boolean' ? body.signInEnded : undefined;
  return new ProductApiError(
    plainFailureMessage(response.status, serverText, signInEnded),
    response.status,
    body?.canDeleteAnyway === true,
  );
}

function networkFailure(error: unknown): ProductApiError {
  console.error('kaki web: a request did not reach the server', error);
  return new ProductApiError(SERVER_TROUBLE, 0);
}

async function request(
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchWithTimeout(input, init);
  } catch (error) {
    throw networkFailure(error);
  }
  if (!response.ok) throw await failure(response);
  return response;
}

function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return value === 'personal' || value === 'team' || value === 'sample';
}

function summaryFrom(value: unknown): WorkspaceSummary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    !isWorkspaceKind(record.kind) ||
    typeof record.role !== 'string'
  ) {
    return undefined;
  }
  return { id: record.id, name: record.name, kind: record.kind, role: record.role };
}

function toolStatusFrom(value: unknown): ToolStatus | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== 'string' || typeof record.connected !== 'boolean') return undefined;
  return {
    kind: record.kind,
    connected: record.connected,
    hasSecret: record.hasSecret === true,
    settings:
      typeof record.settings === 'object' && record.settings !== null && !Array.isArray(record.settings)
        ? (record.settings as Record<string, unknown>)
        : {},
    lastOkAt: typeof record.lastOkAt === 'string' ? record.lastOkAt : null,
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
  };
}

function meetingPaceFrom(value: unknown): MeetingPace | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.quietCheckAfter !== 'number' ||
    typeof record.comingUpBefore !== 'number'
  ) {
    return null;
  }
  return {
    quietCheckAfter: record.quietCheckAfter,
    comingUpBefore: record.comingUpBefore,
  };
}

function meetingAgendaFrom(value: unknown): MeetingAgendaItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.title !== 'string') return [];
    return [
      {
        title: record.title,
        ...(typeof record.minutes === 'number' ? { minutes: record.minutes } : {}),
        ...(typeof record.ownerUserId === 'string' ? { ownerUserId: record.ownerUserId } : {}),
      },
    ];
  });
}

function calendarSyncInfoFrom(value: unknown): CalendarSyncInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.uid !== 'string' || typeof record.sequence !== 'number') return null;
  const state =
    record.state === 'synced' || record.state === 'error' || record.state === 'not_connected'
      ? record.state
      : null;
  if (state === null) return null;
  return {
    uid: record.uid,
    sequence: record.sequence,
    state,
    error: typeof record.error === 'string' ? record.error : null,
    syncedAt: typeof record.syncedAt === 'string' ? record.syncedAt : null,
  };
}

function meetingSummaryFrom(value: unknown): MeetingSummary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.title !== 'string') return undefined;
  return {
    id: record.id,
    title: record.title,
    status: typeof record.status === 'string' ? record.status : 'open',
    scheduledFor: typeof record.scheduledFor === 'string' ? record.scheduledFor : null,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    endedAt: typeof record.endedAt === 'string' ? record.endedAt : null,
    agenda: meetingAgendaFrom(record.agenda),
    pace: meetingPaceFrom(record.pace),
    todoCount: typeof record.todoCount === 'number' ? record.todoCount : 0,
    ownerUserId: typeof record.ownerUserId === 'string' ? record.ownerUserId : null,
    ownerName: typeof record.ownerName === 'string' ? record.ownerName : null,
    calendar: calendarSyncInfoFrom(record.calendar),
  };
}

function detailFrom(body: Record<string, unknown> | null): WorkspaceDetail {
  if (body === null || typeof body.id !== 'string' || typeof body.name !== 'string') {
    throw new ProductApiError('Could not load this workspace. The server sent no workspace.', 502);
  }
  const people = Array.isArray(body.people)
    ? body.people.flatMap((entry) => {
        if (typeof entry !== 'object' || entry === null) return [];
        const record = entry as Record<string, unknown>;
        return typeof record.name === 'string' && typeof record.role === 'string'
          ? [{ id: typeof record.id === 'string' ? record.id : '', name: record.name, role: record.role }]
          : [];
      })
    : [];
  const tools = Array.isArray(body.tools)
    ? body.tools.flatMap((entry) => {
        const tool = toolStatusFrom(entry);
        return tool === undefined ? [] : [tool];
      })
    : [];
  const meetings = Array.isArray(body.meetings)
    ? body.meetings.flatMap((entry) => {
        const meeting = meetingSummaryFrom(entry);
        return meeting === undefined ? [] : [meeting];
      })
    : [];
  const counts =
    typeof body.counts === 'object' && body.counts !== null && !Array.isArray(body.counts)
      ? (body.counts as Record<string, unknown>)
      : {};
  return {
    id: body.id,
    name: body.name,
    kind: isWorkspaceKind(body.kind)
      ? body.kind
      : body.readOnly === true
        ? 'sample'
        : 'team',
    readOnly: body.readOnly === true,
    people,
    tools,
    meetings,
    counts: {
      meetings: typeof counts.meetings === 'number' ? counts.meetings : 0,
      todos: typeof counts.todos === 'number' ? counts.todos : 0,
      records: typeof counts.records === 'number' ? counts.records : 0,
    },
  };
}

export async function listWorkspaces(): Promise<WorkspaceSummary[]> {
  const response = await request('/api/workspaces', {});
  const body = await readJsonArray(response);
  if (body === null) {
    throw new ProductApiError('Could not load your workspaces. The server sent no list.', 502);
  }
  const workspaces = body.map(summaryFrom);
  if (workspaces.some((workspace) => workspace === undefined)) {
    throw new ProductApiError('Could not read your workspaces.', 502);
  }
  return workspaces as WorkspaceSummary[];
}

export async function createWorkspace(name: string): Promise<WorkspaceSummary> {
  const response = await request(
    '/api/workspaces',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
  const workspace = summaryFrom(await readJson(response));
  if (workspace === undefined) {
    throw new ProductApiError('Could not create the workspace. The server sent no workspace.', 502);
  }
  return workspace;
}

export async function getWorkspace(id: string): Promise<WorkspaceDetail> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(id)}`,
    {},
  );
  return detailFrom(await readJson(response));
}

export interface WorkspaceInvite {
  token: string;
  path: string;
  workspace: { id: string; name: string };
}

function inviteFrom(value: unknown): WorkspaceInvite | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const workspace =
    typeof record.workspace === 'object' && record.workspace !== null && !Array.isArray(record.workspace)
      ? (record.workspace as Record<string, unknown>)
      : undefined;
  if (
    typeof record.token !== 'string' ||
    typeof record.path !== 'string' ||
    workspace === undefined ||
    typeof workspace.id !== 'string' ||
    typeof workspace.name !== 'string'
  ) {
    return undefined;
  }
  return { token: record.token, path: record.path, workspace: { id: workspace.id, name: workspace.name } };
}

export async function getWorkspaceInvite(id: string): Promise<WorkspaceInvite> {
  const response = await request(`/api/workspaces/${encodeURIComponent(id)}/invite`, {});
  const invite = inviteFrom(await readJson(response));
  if (invite === undefined) {
    throw new ProductApiError('Could not load the invite link. The server sent no link.', 502);
  }
  return invite;
}

export async function resetWorkspaceInvite(id: string): Promise<WorkspaceInvite> {
  const response = await request(`/api/workspaces/${encodeURIComponent(id)}/invite/reset`, {
    method: 'POST',
  });
  const invite = inviteFrom(await readJson(response));
  if (invite === undefined) {
    throw new ProductApiError('Could not reset the invite link. The server sent no link.', 502);
  }
  return invite;
}

export async function joinWorkspace(token: string): Promise<WorkspaceSummary> {
  const response = await request(`/api/workspace-invites/${encodeURIComponent(token)}`, {
    method: 'POST',
  });
  const workspace = summaryFrom(await readJson(response));
  if (workspace === undefined) {
    throw new ProductApiError('Could not join the workspace. The server sent no workspace.', 502);
  }
  return workspace;
}

export async function removeWorkspaceMember(workspaceId: string, userId: string): Promise<void> {
  await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
  );
}

export async function setWorkspaceMemberRole(
  workspaceId: string,
  userId: string,
  role: 'admin' | 'member',
): Promise<void> {
  await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    },
  );
}

export async function leaveWorkspace(workspaceId: string): Promise<void> {
  await request(`/api/workspaces/${encodeURIComponent(workspaceId)}/leave`, { method: 'POST' });
}

export async function renameWorkspace(id: string, name: string): Promise<WorkspaceSummary> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
  const workspace = summaryFrom(await readJson(response));
  if (workspace === undefined) {
    throw new ProductApiError('Could not rename this workspace. The server sent no workspace.', 502);
  }
  return workspace;
}

function testResult(body: Record<string, unknown> | null, fallback: string): { ok: boolean; message: string } {
  if (body === null || typeof body.ok !== 'boolean') {
    throw new ProductApiError(`${fallback} The server sent no result.`, 502);
  }
  return {
    ok: body.ok,
    message: plainServerText(body.message) ?? (body.ok ? 'The connection works.' : 'The connection failed.'),
  };
}

export async function testTool(
  workspaceId: string,
  kind: string,
  settings: Record<string, unknown>,
  token: string | undefined,
): Promise<{ ok: boolean; message: string }> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tools/${encodeURIComponent(kind)}/test`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings, ...(token === undefined ? {} : { token }) }),
    },
  );
  return testResult(await readJson(response), 'Could not test the connection.');
}

export async function saveTool(
  workspaceId: string,
  kind: string,
  settings: Record<string, unknown>,
  token: string | undefined,
): Promise<ToolStatus> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tools/${encodeURIComponent(kind)}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings, ...(token === undefined ? {} : { token }) }),
    },
  );
  const tool = toolStatusFrom(await readJson(response));
  if (tool === undefined) {
    throw new ProductApiError('Could not save the connection. The server sent no tool state.', 502);
  }
  return tool;
}

export async function disconnectTool(workspaceId: string, kind: string): Promise<void> {
  await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tools/${encodeURIComponent(kind)}`,
    { method: 'DELETE' },
  );
}

export async function createMeeting(input: CreateMeetingInput): Promise<MeetingCreated> {
  // The meeting keeps the owner browser's zone, so a drawn calendar event's "today" is their day.
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const response = await request(
    '/api/meetings',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...input,
        ...(typeof timeZone === 'string' && timeZone !== '' ? { timeZone } : {}),
      }),
    },
  );
  const body = await readJson(response);
  if (body === null || typeof body.id !== 'string' || typeof body.link !== 'string') {
    throw new ProductApiError('Could not create the meeting. The server sent no meeting.', 502);
  }
  return { id: body.id, link: body.link, calendar: calendarSyncInfoFrom(body.calendar) };
}

export async function updateMeeting(id: string, input: UpdateMeetingInput): Promise<void> {
  await request(`/api/meetings/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function cancelMeeting(id: string): Promise<void> {
  await request(`/api/meetings/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function endMeetingFromList(id: string): Promise<void> {
  await request(`/api/meetings/${encodeURIComponent(id)}/end`, { method: 'POST' });
}

export async function tellKaki(text: string): Promise<{ title: string | null; agenda: AgendaPayload[] }> {
  const response = await request(
    '/api/tell-kaki',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    },
  );
  const body = await readJson(response);
  if (body === null || !Array.isArray(body.agenda)) {
    throw new ProductApiError('Could not ask Kaki to draft the agenda. The server sent no draft.', 502);
  }
  return {
    title: typeof body.title === 'string' && body.title.trim() !== '' ? body.title : null,
    agenda: body.agenda.flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return [];
      const record = entry as Record<string, unknown>;
      if (typeof record.title !== 'string' || record.title.trim() === '') return [];
      return [
        {
          title: record.title,
          ...(typeof record.minutes === 'number' ? { minutes: record.minutes } : {}),
        },
      ];
    }),
  };
}

/** One upcoming event in a workspace's connected calendar. */
export interface WorkspaceCalendarEvent {
  uid: string;
  title: string;
  date: string;
  time: string;
  endTime?: string;
  /** The real instant, when the event carries a time zone; use this when scheduling. */
  start?: string;
  /** The event's own zone name, so the UI can label the time it converts. */
  timeZone?: string;
  /** The CalDAV resource file, so a meeting can update that event instead of adding one. */
  fileId?: string;
  description: string;
  people: string[];
}

function workspaceCalendarEventFrom(value: unknown): WorkspaceCalendarEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.title !== 'string' ||
    typeof record.date !== 'string' ||
    typeof record.time !== 'string'
  ) {
    return undefined;
  }
  return {
    uid: typeof record.uid === 'string' ? record.uid : '',
    title: record.title,
    date: record.date,
    time: record.time,
    ...(typeof record.endTime === 'string' ? { endTime: record.endTime } : {}),
    ...(typeof record.start === 'string' ? { start: record.start } : {}),
    ...(typeof record.timeZone === 'string' ? { timeZone: record.timeZone } : {}),
    ...(typeof record.fileId === 'string' ? { fileId: record.fileId } : {}),
    description: typeof record.description === 'string' ? record.description : '',
    people: Array.isArray(record.people)
      ? record.people.filter((person): person is string => typeof person === 'string')
      : [],
  };
}

/** The workspace calendar's upcoming events, or a plain "not connected" answer. */
export async function listWorkspaceCalendar(
  workspaceId: string,
): Promise<{ connected: boolean; events: WorkspaceCalendarEvent[] }> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/calendar/events`,
    {},
  );
  const body = await readJson(response);
  if (body === null || typeof body.connected !== 'boolean' || !Array.isArray(body.events)) {
    throw new ProductApiError('Could not read the workspace calendar. The server sent no answer.', 502);
  }
  return {
    connected: body.connected,
    events: body.events.flatMap((entry) => {
      const event = workspaceCalendarEventFrom(entry);
      return event === undefined ? [] : [event];
    }),
  };
}

/** Retry the workspace calendar write for one scheduled meeting. */
export async function syncMeetingCalendar(
  meetingId: string,
): Promise<{ calendar: CalendarSyncInfo | null; warning: string | null }> {
  const response = await request(`/api/meetings/${encodeURIComponent(meetingId)}/calendar-sync`, {
    method: 'POST',
  });
  const body = await readJson(response);
  return {
    calendar: calendarSyncInfoFrom(body?.calendar),
    warning: typeof body?.warning === 'string' ? body.warning : null,
  };
}

/** Delete a team workspace and everything in it; the answer says when calendar events may remain. */
export async function deleteWorkspace(
  id: string,
  confirm: string,
  deleteAnyway = false,
): Promise<{ mayRemain: boolean }> {
  const response = await request(`/api/workspaces/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm, ...(deleteAnyway ? { deleteAnyway: true } : {}) }),
  });
  const body = await readJson(response);
  return { mayRemain: body?.calendarEventsMayRemain === true };
}

export async function getMeetingInfo(id: string): Promise<MeetingInfo> {
  const response = await request(
    `/api/meetings/${encodeURIComponent(id)}/info`,
    {},
  );
  const body = await readJson(response);
  if (body === null || typeof body.title !== 'string') {
    throw new ProductApiError('Could not load this meeting. The server sent no meeting.', 502);
  }
  return {
    title: body.title,
    workspaceName: typeof body.workspaceName === 'string' ? body.workspaceName : null,
    scheduledFor: typeof body.scheduledFor === 'string' ? body.scheduledFor : null,
    status: typeof body.status === 'string' ? body.status : 'open',
    ownerName: typeof body.ownerName === 'string' ? body.ownerName : null,
    historyWorkspaceId:
      typeof body.historyWorkspaceId === 'string' ? body.historyWorkspaceId : null,
  };
}

/** The id of the open or scheduled meeting this code belongs to; the server's plain sentence when none does. */
export async function findMeetingByCode(code: string): Promise<string> {
  const response = await request(`/api/meetings/by-code/${encodeURIComponent(code)}`, {});
  const body = await readJson(response);
  if (typeof body?.id !== 'string') throw new ProductApiError(SERVER_TROUBLE, 502);
  return body.id;
}

export async function joinMeeting(id: string, name?: string): Promise<{ name: string }> {
  const response = await request(
    `/api/meetings/${encodeURIComponent(id)}/join`,
    {
      method: 'POST',
      ...(name === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }),
    },
  );
  const body = await readJson(response);
  return { name: typeof body?.name === 'string' ? body.name : (name ?? '') };
}

export async function logout(): Promise<void> {
  await request('/api/auth/logout', { method: 'POST' });
}

export async function logoutEverywhere(): Promise<void> {
  await request('/api/auth/logout-all', { method: 'POST' });
}

export async function deleteAccount(confirm: string): Promise<void> {
  await request('/api/account', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm }),
  });
}


function historyItemFrom(value: unknown): MeetingHistoryItem | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.title !== 'string') return undefined;
  return {
    id: record.id,
    title: record.title,
    date: typeof record.date === 'string' ? record.date : '',
    status: typeof record.status === 'string' ? record.status : 'ended',
  };
}

function archivedTodoFrom(value: unknown): ArchivedTodo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.title !== 'string') return undefined;
  return {
    id: record.id,
    title: record.title,
    owner: typeof record.owner === 'string' ? record.owner : '',
    status: typeof record.status === 'string' ? record.status : '',
    done: record.done === true,
  };
}

function minutesPublishFrom(value: unknown): MeetingMinutesPublish | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const status = record.status;
  if (
    status !== 'draft' &&
    status !== 'publishing' &&
    status !== 'published' &&
    status !== 'failed'
  ) {
    return null;
  }
  return {
    status,
    ...(typeof record.artifactUrl === 'string' ? { artifactUrl: record.artifactUrl } : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
  };
}

export async function listMeetingHistory(workspaceId: string): Promise<MeetingHistoryItem[]> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/meetings`,
    {},
  );
  const body = await readJsonArray(response);
  if (body === null) {
    throw new ProductApiError('Could not load the past meetings. The server sent no list.', 502);
  }
  return body.map(historyItemFrom).filter((item): item is MeetingHistoryItem => item !== undefined);
}

export async function getMeetingMinutes(
  workspaceId: string,
  meetingId: string,
): Promise<MeetingMinutes> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/meetings/${encodeURIComponent(meetingId)}/minutes`,
    {},
  );
  const body = await readJson(response);
  if (body === null || typeof body.id !== 'string' || typeof body.title !== 'string') {
    throw new ProductApiError('Could not load these minutes. The server sent no meeting.', 502);
  }
  return {
    id: body.id,
    title: body.title,
    date: typeof body.date === 'string' ? body.date : '',
    minutes: typeof body.minutes === 'string' ? body.minutes : null,
    todos: Array.isArray(body.todos)
      ? body.todos.flatMap((entry) => {
          const todo = archivedTodoFrom(entry);
          return todo === undefined ? [] : [todo];
        })
      : [],
    canEdit: body.canEdit === true,
    wikiConnected: body.wikiConnected === true,
    publish: minutesPublishFrom(body.publish),
  };
}

export async function publishMeetingMinutes(
  workspaceId: string,
  meetingId: string,
): Promise<MeetingMinutesPublish> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/meetings/${encodeURIComponent(meetingId)}/minutes/publish`,
    { method: 'POST' },
  );
  const body = await readJson(response);
  const publish = minutesPublishFrom(body?.publish);
  if (publish === null) {
    throw new ProductApiError('Could not publish the minutes. The server sent no result.', 502);
  }
  return publish;
}

export async function setMeetingTodoDone(
  workspaceId: string,
  meetingId: string,
  taskId: string,
  done: boolean,
): Promise<ArchivedTodo[]> {
  const response = await request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/meetings/${encodeURIComponent(meetingId)}/todos/${encodeURIComponent(taskId)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ done }),
    },
  );
  const body = await readJson(response);
  if (body === null || !Array.isArray(body.todos)) {
    throw new ProductApiError('Could not save the to-do. The server sent no to-do list.', 502);
  }
  return body.todos.flatMap((entry) => {
    const todo = archivedTodoFrom(entry);
    return todo === undefined ? [] : [todo];
  });
}
