import {
  DEFAULT_MEETING_PACE,
  hostIdentityOf,
  humanRoles,
  roleLabel,
  speakerName,
  type Fact,
  type KakiEvent,
  type MeetingPace,
  type Role,
  type Scenario,
  type SearchCompanyData,
  type Task,
  type WingmanNotePayload,
} from '@kaki/shared';
import { Pool } from 'pg';
import { CommandError } from '../core/hub';
import type { KakiContext, KakiModule } from '../core/modules';
import { defaultMcpRuntime, type McpRuntime } from '../mcp';
import { llmFromEnv, type LlmClient } from '../services/llm';
import { SAMPLE_WORKSPACE_ID } from '../workspace/constants';
import { meetingDay } from './knowledge/dates';
import { gatewayConfigFromEnv, missingGatewayEnv } from './knowledge/gateway';
import { indexMeetingRecord } from './knowledge/indexer';
import { createCompanySearchFromEnv } from './knowledge/search';
import { createMcpCompanySearch } from './mcpSearch';
import {
  ASK_SCHEMA,
  ASKED_SCHEMA,
  CATCHUP_SCHEMA,
  RECORD_SCHEMA,
  askMessages,
  askedMessages,
  catchupMessages,
  groundedLine,
  matchRecordFact,
  mergeAnswerEvidence,
  parseAskedReply,
  parseAskReply,
  parseCatchupReply,
  parseRecordReply,
  recordMessages,
  verifyCatchupSuggestion,
  type AnswerPart,
  type WingmanLine,
} from './prompts';

/** The plain-words answer when the meeting and the person's workspace both have nothing. */
const NOTHING_TEXT = 'Nothing on that in this meeting or your workspace.';
/** Shown in the person's panel, never swallowed, when the workspace search itself fails. */
const SEARCH_FAILED_TEXT = "Couldn't search your workspace just now.";
/** Shown when the meeting answer could not be read, so a model failure never looks like an empty meeting. */
const MEETING_FAILED_TEXT = "Couldn't read this meeting just now.";

/** How much of the transcript the assistant keeps and reads. */
const MAX_TRANSCRIPT_LINES = 200;
const MAX_ASK_LINES = 200;
const MAX_ASKED_LINES = 6;
const MAX_RECORD_LINES = 8;
const MAX_ASKED_FACTS = 2;
const MAX_RECORD_FACTS = 3;
/** One record note per person in this window; checks themselves are throttled to it too. */
const DEFAULT_RECORD_RATE_LIMIT_MS = 90_000;
/** A short pause so a burst of lines becomes one direct-question check. */
const DEFAULT_ASKED_CHECK_DELAY_MS = 1_000;
/** How much of the transcript a catch-up suggestion may read. */
const MAX_CATCHUP_LINES = 40;
/** One catch-up suggestion is one short sentence, never a paragraph in the panel. */
const MAX_CATCHUP_SUGGESTION_CHARS = 220;
/** At most this many workspace records are offered for one catch-up. */
const MAX_CATCHUP_FACTS = 3;
/** A role id that only means "the whole room", never a person who can own or be nudged. */
const PLACEHOLDER_ROLE = 'everyone';

interface WingmanModuleOptions {
  /** The model the notetaker uses; tests inject a scripted client. */
  llm?: LlmClient;
  /** A prepared workspace search, used by tests and the check script. */
  search?: SearchCompanyData;
  /** The shared MCP runtime; tests inject a fake or an in-process server. */
  mcp?: McpRuntime;
  env?: NodeJS.ProcessEnv;
  /** Clock used for the record rate limit; tests fix it. */
  now?: () => number;
  recordRateLimitMs?: number;
  askedCheckDelayMs?: number;
}

/** One person in a seat, with the name they are known by in this meeting. */
interface Person {
  role: Role;
  name: string;
}

interface NoteRecord {
  role: Role;
  retainKey: string;
  payload: WingmanNotePayload;
}

/** The missing environment settings needed before Wingman can query workspace knowledge. */
export function missingSearchEnv(env: NodeJS.ProcessEnv): string[] {
  return [...missingGatewayEnv(env), ...(env.POSTGRES_URL ? [] : ['POSTGRES_URL'])];
}

/** The one searchable record of an ended meeting: its minutes and its to-dos. */
function meetingKnowledgeText(options: {
  title: string;
  date: string;
  agenda: ReadonlyArray<{ title: string }>;
  tasks: readonly Task[];
  minutes?: string;
}): string {
  const parts = [`[Meeting: ${options.title}, ${options.date}]`];
  if (options.minutes !== undefined && options.minutes.trim() !== '') {
    parts.push('', 'Minutes:', '', options.minutes.trim());
  } else {
    parts.push('', 'Agenda:', ...options.agenda.map((item) => `- ${item.title}`));
  }
  const todos = options.tasks.filter(
    (task) => task.purpose === undefined && task.status !== 'DISMISSED',
  );
  parts.push('', 'To-dos:');
  if (todos.length === 0) {
    parts.push('- None recorded.');
  } else {
    for (const task of todos) {
      const owner = task.assignee === undefined ? '' : ` (${task.assignee})`;
      parts.push(`- ${task.title}${owner} [${task.status}]`);
    }
  }
  return parts.join('\n');
}

/** The people currently in a seat, falling back to the scenario's human seats when no holders exist. */
function peopleInMeeting(ctx: KakiContext): Person[] {
  const scenario = ctx.activeScenario();
  const holders = ctx.meetingDetails?.().holders ?? [];
  const byRole = new Map<Role, Person>();
  for (const holder of holders) {
    const wanted = holder.seat.trim().toLowerCase();
    const role = scenario.roles.find((candidate) => candidate.id.trim().toLowerCase() === wanted);
    if (role === undefined) continue;
    byRole.set(role.id, {
      role: role.id,
      name: (holder.displayName?.trim() || holder.name).trim(),
    });
  }
  if (byRole.size > 0) return [...byRole.values()];
  return humanRoles(scenario).map((role) => {
    const attendee = scenario.attendees.find((candidate) => candidate.role === role.id);
    return {
      role: role.id,
      name: (attendee?.displayName?.trim() || attendee?.name || role.label).trim(),
    };
  });
}

function personFor(ctx: KakiContext, role: Role): Person {
  return (
    peopleInMeeting(ctx).find((person) => person.role === role) ?? {
      role,
      name: roleLabel(ctx.activeScenario(), role),
    }
  );
}

/** The name the AI facilitator speaks under, when that seat is an AI and not a person. */
function aiHostName(scenario: Scenario): string | undefined {
  const host = hostIdentityOf(scenario);
  if (host.name === undefined) return undefined;
  const playedByAi = (scenario.npcs ?? []).some((npc) => npc.attendee === host.name);
  return playedByAi ? host.name.trim().toLowerCase() : undefined;
}

/** True when the line is the AI facilitator's own agenda cue, which is never a fact or a question. */
function isAiHostLine(scenario: Scenario, line: WingmanLine): boolean {
  const host = aiHostName(scenario);
  if (host === undefined) return false;
  if (line.role !== undefined && hostIdentityOf(scenario).seat === line.role) return true;
  return speakerName(line.speaker).trim().toLowerCase() === host;
}

function isPersonSpeaking(line: WingmanLine, person: Person): boolean {
  if (line.role !== undefined && line.role === person.role) return true;
  return speakerName(line.speaker).trim().toLowerCase() === speakerName(person.name).trim().toLowerCase();
}

/** A stable key for one record so the same record is never sent to the same person twice. */
function recordKey(role: Role, fact: Fact): string {
  return `${role}\u0000${fact.source}\u0000${fact.text}`;
}

/** The module that privately helps one person keep up with the meeting they are in. */
export function createWingmanModule(options: WingmanModuleOptions = {}): KakiModule {
  return {
    name: 'wingman',
    start(ctx) {
      const env = options.env ?? process.env;
      const now = options.now ?? Date.now;
      const workspaceId = ctx.workspaceId();
      const recordRateLimitMs = options.recordRateLimitMs ?? DEFAULT_RECORD_RATE_LIMIT_MS;
      const askedCheckDelayMs = options.askedCheckDelayMs ?? DEFAULT_ASKED_CHECK_DELAY_MS;

      const llm = options.llm ?? llmFromEnv(env);
      if (llm === undefined) {
        console.warn('kaki wingman: no LLM configured; questions use workspace search only and no proactive notes fire');
      }

      let search = options.search;
      let pool: Pool | undefined;
      let postgresSearch: SearchCompanyData | undefined;
      const gateway = gatewayConfigFromEnv(env);
      if (search === undefined) {
        if (gateway !== undefined && env.POSTGRES_URL) {
          pool = new Pool({ connectionString: env.POSTGRES_URL });
          // An idle connection dying (database restart) must not crash the server.
          pool.on('error', (error) => console.error('kaki wingman: workspace search database error', error));
          // Bound to this meeting's workspace: no query can read another workspace.
          postgresSearch = createCompanySearchFromEnv(env, pool, workspaceId);
        } else {
          const missing = missingSearchEnv(env);
          console.log(
            `kaki wingman: Postgres workspace search disabled (missing ${[...new Set(missing)].join(', ')})`,
          );
        }

        const mcpRuntime = options.mcp ?? defaultMcpRuntime;
        const canSearchMcp = options.mcp !== undefined || ctx.tools !== undefined;
        if (postgresSearch !== undefined || canSearchMcp) {
          search = createMcpCompanySearch({
            mcp: mcpRuntime,
            workspaceId,
            ...(ctx.tools === undefined ? {} : { tools: ctx.tools }),
            ...(postgresSearch === undefined ? {} : { postgres: postgresSearch }),
            ...(llm === undefined ? {} : { llm }),
            now,
          });
        } else {
          console.log('kaki wingman: workspace search disabled (no Postgres or MCP configured)');
        }
      }

      let stopped = false;
      let generation = 0;
      let transcript: WingmanLine[] = [];
      const notes = new Map<string, NoteRecord>();
      const askedKeys = new Set<string>();
      const givenKeys = new Set<string>();
      const recordKeys = new Set<string>();
      const recordCheckedAt = new Map<Role, number>();
      const recordRunning = new Set<Role>();

      let askedTimer: ReturnType<typeof setTimeout> | undefined;
      let askedRunning = false;
      let askedPending = false;
      let lastRecordLineCount = 0;
      let latestRecord: Extract<KakiEvent, { type: 'MEETING_RECORD_UPDATED' }>['payload'] | undefined;
      /** One catch-up per person per agenda item, even after it is cleared. */
      const catchupSent = new Set<string>();
      /** Catch-ups being written now, each guarded by the token of the request that owns it. */
      const catchupInFlight = new Map<string, symbol>();
      /** Catch-up notes live for this item, so a change or a speaker can remove them. */
      const catchupNotes = new Map<Role, number>();
      /** "Up next" notes, keyed by the item they announce. */
      const upNextNotes = new Map<number, { id: string; role: Role }>();
      /** How many lines each present role has spoken this meeting, for discarding stale guesses. */
      const speechByRole = new Map<Role, number>();
      /** The silent-seats line currently shown on the meeting owner's dock, if any. */
      let leadNote: { id: string; hostRole: Role; agendaIndex: number; text: string } | undefined;

      const searchEnabled = (): boolean =>
        search !== undefined &&
        !(ctx.packFree?.() === true && workspaceId === SAMPLE_WORKSPACE_ID);

      let unknownGuestWarned = false;
      /**
       * A guest in a real meeting gets answers and notes from this meeting only: nothing the
       * workspace holds may reach them. Practice meetings keep their sample workspace.
       * An unknown identity fails closed as a guest, loudly once.
       */
      const isGuest = (role: Role): boolean => {
        if (ctx.meetingKind?.() !== 'real') return false;
        const guest = ctx.seatIsGuest?.(role);
        if (guest !== undefined) return guest;
        if (!unknownGuestWarned) {
          unknownGuestWarned = true;
          console.warn(
            'kaki wingman: the seat holder is unknown, so they are treated as a guest and workspace records stay private',
          );
        }
        return true;
      };

      function publishNote(role: Role, payload: WingmanNotePayload, retainKey: string): void {
        // The server owns the real time: a clear re-sends the stored copy, so its time never moves.
        const stamped: WingmanNotePayload = {
          ...payload,
          at: payload.at ?? new Date(now()).toISOString(),
        };
        ctx.hub.publish(
          { type: 'WINGMAN_NOTE', audience: { kind: 'role', role }, payload: stamped },
          { retainKey },
        );
        notes.set(payload.id, { role, retainKey, payload: stamped });
      }

      function clearNote(id: string): boolean {
        const record = notes.get(id);
        if (record === undefined) return false;
        notes.delete(id);
        ctx.hub.publish(
          {
            type: 'WINGMAN_NOTE',
            audience: { kind: 'role', role: record.role },
            payload: { ...record.payload, clears: true },
          },
          { retainKey: record.retainKey },
        );
        return true;
      }

      /** The pace the owner sealed for this meeting, or the shipped default before a seal. */
      function sealedPace(): MeetingPace {
        return (
          ctx.session?.sealed()?.pace ??
          ctx.meetingDetails?.().sealed?.pace ??
          DEFAULT_MEETING_PACE
        );
      }

      function itemOwnerRole(agendaIndex: number): Role | undefined {
        const role = ctx.activeScenario().agenda[agendaIndex]?.ownerRole?.trim();
        if (role === undefined || role === '' || role === PLACEHOLDER_ROLE) return undefined;
        return role;
      }

      /**
       * The seats a real meeting's room shows connected, read from the People view's roster.
       * Undefined means the server cannot prove anyone is present, so cues must stay silent.
       */
      function presentRoleSet(): Set<Role> | undefined {
        if (ctx.meetingKind?.() !== 'real') return undefined;
        const present = ctx.presentRoles?.();
        if (present === undefined) return undefined;
        return new Set([...present].map((role) => role.trim().toLowerCase()));
      }

      /** People connected right now: a retained holder who left is no longer in the room. */
      function presentPeople(): Person[] {
        const people = peopleInMeeting(ctx);
        if (ctx.meetingKind?.() !== 'real') return people;
        const present = presentRoleSet();
        if (present === undefined) return [];
        return people.filter((person) => present.has(person.role.trim().toLowerCase()));
      }

      /** Resolve exactly one present holder by seat identity; display names are only labels. */
      function presentItemOwner(agendaIndex: number): Person | undefined {
        const role = itemOwnerRole(agendaIndex);
        if (role === undefined) return undefined;
        const present = presentRoleSet();
        if (present === undefined || !present.has(role.trim().toLowerCase())) return undefined;
        const holders = (ctx.meetingDetails?.().holders ?? []).filter((holder) => holder.seat === role);
        const roles = ctx.activeScenario().roles.filter((entry) => entry.id === role);
        if (holders.length !== 1 || roles.length !== 1) return undefined;
        const holder = holders[0]!;
        return { role, name: holder.displayName?.trim() || holder.name.trim() };
      }

      /** Real speech must identify its seat. Practice keeps its existing name matching. */
      function personIsSpeaking(line: WingmanLine, person: Person): boolean {
        return ctx.meetingKind?.() === 'real'
          ? line.role === person.role
          : isPersonSpeaking(line, person);
      }

      /** The meeting owner's seat: the shared screen also receives this seat's private notes. */
      function hostSeat(): Role | undefined {
        return hostIdentityOf(ctx.activeScenario()).seat;
      }

      function clearLead(): void {
        const lead = leadNote;
        if (lead === undefined) return;
        leadNote = undefined;
        clearNote(lead.id);
      }

      function shortenSuggestion(text: string): string {
        const firstLine = text.trim().split('\n')[0]?.trim() ?? '';
        if (firstLine.length <= MAX_CATCHUP_SUGGESTION_CHARS) return firstLine;
        const cut = firstLine.slice(0, MAX_CATCHUP_SUGGESTION_CHARS);
        const lastSpace = cut.lastIndexOf(' ');
        return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
      }

      type RecordPayload = Extract<KakiEvent, { type: 'MEETING_RECORD_UPDATED' }>['payload'];

      /**
       * People in the room who have not spoken on the current item, from the notetaker's talk time.
       * The host seat is never among them: the lead runs the meeting and is never nudged.
       */
      function silentPeople(record: RecordPayload, hostRole: Role | undefined): Person[] {
        return presentPeople().filter(
          (person) => person.role !== hostRole && (record.speakerTalkSeconds[person.role] ?? 0) <= 0,
        );
      }

      /** Show the owner who has not spoken yet, updating the one line as people start. */
      function updateLead(record: RecordPayload, hostRole: Role, agendaIndex: number): void {
        const silent = silentPeople(record, hostRole);
        if (silent.length === 0) {
          clearLead();
          return;
        }
        const text = `Not heard from yet: ${silent.map((person) => person.name).join(', ')}`;
        if (
          leadNote !== undefined &&
          leadNote.agendaIndex === agendaIndex &&
          leadNote.hostRole === hostRole &&
          leadNote.text === text
        ) {
          return;
        }
        if (leadNote !== undefined && leadNote.hostRole !== hostRole) clearLead();
        const id = `lead:${agendaIndex}`;
        leadNote = { id, hostRole, agendaIndex, text };
        publishNote(
          hostRole,
          { id, kind: 'lead', urgency: 'quiet', title: 'Not heard from yet', text },
          `wingman:${hostRole}:lead:${agendaIndex}`,
        );
      }

      function catchupId(role: Role, agendaIndex: number): string {
        return `catchup:${role}:${agendaIndex}`;
      }

      function catchupKey(role: Role, agendaIndex: number): string {
        return `${role}\u0000${agendaIndex}`;
      }

      function clearCatchup(role: Role): void {
        const agendaIndex = catchupNotes.get(role);
        if (agendaIndex === undefined) return;
        catchupNotes.delete(role);
        clearNote(catchupId(role, agendaIndex));
      }

      function clearUpNext(agendaIndex: number): void {
        const note = upNextNotes.get(agendaIndex);
        if (note === undefined) return;
        upNextNotes.delete(agendaIndex);
        clearNote(note.id);
      }

      function clearAllCues(): void {
        clearLead();
        for (const role of [...catchupNotes.keys()]) clearCatchup(role);
        for (const agendaIndex of [...upNextNotes.keys()]) clearUpNext(agendaIndex);
      }

      /** True while a catch-up still belongs to the same item and person, who still has not spoken. */
      function catchupStillCurrent(
        agendaIndex: number,
        role: Role,
        startedIn: number,
        speechAtStart: number,
      ): boolean {
        if (stopped || startedIn !== generation || ctx.meetingKind?.() !== 'real') return false;
        if (ctx.session?.offTheRecordSince() !== undefined) return false;
        const record = latestRecord;
        if (
          record === undefined ||
          record.agendaIndex !== agendaIndex ||
          record.ended === true ||
          record.paused === true
        ) {
          return false;
        }
        if (!presentPeople().some((person) => person.role === role)) return false;
        if ((record.speakerTalkSeconds[role] ?? 0) > 0) return false;
        return (speechByRole.get(role) ?? 0) === speechAtStart;
      }

      async function fireCatchup(
        agendaIndex: number,
        itemTitle: string,
        person: Person,
        question: string | undefined,
        key: string,
        token: symbol,
      ): Promise<void> {
        const startedIn = generation;
        const speechAtStart = speechByRole.get(person.role) ?? 0;
        const lines = transcript.slice(-MAX_CATCHUP_LINES);
        let suggestion: string | undefined;
        let fact: Fact | undefined;
        let source: string | undefined;
        let facts: Fact[] = [];
        if (llm === undefined) {
          console.error(
            `kaki wingman: no model to write the catch-up for ${person.role} on "${itemTitle}"; sending the plain catch-up`,
          );
        } else {
          // Workspace records are for members only, and only while search is on. A guest, or a
          // workspace that cannot be searched, still gets a meeting-only catch-up.
          facts = await workspaceFacts(question ?? itemTitle, person.role, MAX_CATCHUP_FACTS);
          try {
            const raw = await llm.complete(
              catchupMessages(ctx.activeScenario(), person.name, person.role, itemTitle, question, lines, facts),
              { json: true, schema: CATCHUP_SCHEMA },
            );
            if (stopped || startedIn !== generation) return;
            const verdict = parseCatchupReply(raw, lines, facts, (reason) => {
              console.warn(
                `kaki wingman: sent the plain catch-up for ${person.role} on "${itemTitle}"; ${reason}`,
              );
            });
            if (verdict !== undefined) {
              // Shorten first, then verify exactly the text that will be shown. Verifying the full
              // sentence and truncating afterwards could drop a trailing condition the model saw.
              const candidate = shortenSuggestion(verdict.suggestion);
              try {
                const supported = await verifyCatchupSuggestion(
                  llm,
                  candidate,
                  verdict.evidence,
                  (message) => console.warn(`kaki wingman: ${message}`),
                );
                if (stopped || startedIn !== generation) return;
                if (supported) {
                  suggestion = candidate;
                  fact = verdict.fact;
                  source = verdict.source;
                } else {
                  console.warn(
                    `kaki wingman: dropped the catch-up suggestion for ${person.role} on "${itemTitle}"; the evidence does not support it (suggestion: ${JSON.stringify(candidate)}; evidence: ${JSON.stringify(verdict.evidence)})`,
                  );
                }
              } catch (error) {
                console.warn(
                  `kaki wingman: dropped the catch-up suggestion for ${person.role} on "${itemTitle}"; the support check failed`,
                  error,
                );
              }
            }
          } catch (error) {
            console.error(
              `kaki wingman: could not write the catch-up for ${person.role} on "${itemTitle}"; sending the plain catch-up`,
              error,
            );
          }
        }
        // Membership or the workspace search can change while the calls are in flight. Recheck
        // after the awaits: a person who became a guest gets no records or sources.
        if (fact !== undefined && (isGuest(person.role) || !searchEnabled())) {
          console.warn(
            `kaki wingman: sent the plain catch-up for ${person.role} on "${itemTitle}"; the seat may no longer read workspace records`,
          );
          suggestion = undefined;
          fact = undefined;
          source = undefined;
        }
        if (!catchupStillCurrent(agendaIndex, person.role, startedIn, speechAtStart)) return;
        // Only the request that still owns this key may publish, and one already sent stays sent.
        // A request that finished after a reset must not clear or duplicate the new request's guard.
        if (catchupInFlight.get(key) !== token || catchupSent.has(key)) return;
        const text = [`Now: "${itemTitle}".`];
        if (question !== undefined) text.push(`Open question: ${question}`);
        // A point from the meeting is safe in the text. One from workspace records stays in its
        // fact, so a reconnect after a demotion can drop it cleanly.
        if (suggestion !== undefined && source !== undefined && fact === undefined) {
          text.push(`One point you could add: ${suggestion}`);
        }
        publishNote(
          person.role,
          {
            id: catchupId(person.role, agendaIndex),
            kind: 'nudge',
            urgency: 'quiet',
            title: `Catch-up: ${itemTitle}`,
            text: text.join('\n'),
            ...(question === undefined ? {} : { questionText: question, questionFrom: 'room' as const }),
            ...(suggestion === undefined || source === undefined
              ? {}
              : fact === undefined
                ? { sources: [source] }
                : { facts: [{ ...fact, text: suggestion }], sources: [source] }),
          },
          `wingman:${person.role}:catchup:${agendaIndex}`,
        );
        catchupNotes.set(person.role, agendaIndex);
        catchupSent.add(catchupKey(person.role, agendaIndex));
      }

      /** The real-meeting cues, read from the record the host publishes every tick. */
      function handleAgendaCues(payload: RecordPayload): void {
        if (ctx.meetingKind?.() !== 'real') return;
        const agendaIndex = payload.agendaIndex;
        const item = ctx.activeScenario().agenda[agendaIndex];
        // Nothing from an earlier item carries over, and a note announcing this item has been used.
        // This runs even while paused or off the record, so advancing can never leave an obsolete
        // cue on screen or in replay until the meeting resumes.
        if (leadNote !== undefined && leadNote.agendaIndex !== agendaIndex) clearLead();
        for (const role of [...catchupNotes.keys()]) {
          if (catchupNotes.get(role) !== agendaIndex) clearCatchup(role);
        }
        for (const index of [...upNextNotes.keys()]) {
          if (item === undefined || index <= agendaIndex) clearUpNext(index);
        }
        if (payload.ended === true) {
          clearAllCues();
          return;
        }
        if (payload.paused === true || ctx.session?.offTheRecordSince() !== undefined) {
          clearLead();
          return;
        }
        if (item === undefined) return;
        const pace = sealedPace();

        if (payload.elapsedSeconds >= pace.quietCheckAfter) {
          const hostRole = hostSeat();
          if (hostRole !== undefined) updateLead(payload, hostRole, agendaIndex);
          const question = payload.openQuestions.find((entry) => entry.agendaIndex === agendaIndex)?.text;
          for (const person of silentPeople(payload, hostRole)) {
            const key = catchupKey(person.role, agendaIndex);
            if (catchupSent.has(key) || catchupInFlight.has(key)) continue;
            // Each request owns a token. Only the request that still holds the key may clear it, so
            // an older request that finishes after a reset cannot drop a newer one's guard.
            const token = Symbol(key);
            catchupInFlight.set(key, token);
            // Mark the catch-up sent only once it is actually published. If the model finishes
            // during a pause, the result is discarded and resume asks for it again.
            void fireCatchup(agendaIndex, item.title, person, question, key, token)
              .catch((error: unknown) => {
                console.error(
                  `kaki wingman: the catch-up for ${person.role} on "${item.title}" failed`,
                  error,
                );
              })
              .finally(() => {
                if (catchupInFlight.get(key) === token) catchupInFlight.delete(key);
              });
          }
        }

        // A person who has now spoken no longer needs their catch-up.
        for (const role of [...catchupNotes.keys()]) {
          if ((payload.speakerTalkSeconds[role] ?? 0) > 0) clearCatchup(role);
        }

        // Warn the next item's named owner shortly before this item ends, only when exactly one
        // present seat holds that owner. Otherwise there is no note.
        const nextIndex = agendaIndex + 1;
        if (upNextNotes.has(nextIndex)) return;
        const next = ctx.activeScenario().agenda[nextIndex];
        if (next === undefined) return;
        const remaining = item.minutes * 60 - payload.elapsedSeconds;
        if (remaining <= 0 || remaining > pace.comingUpBefore) return;
        const owner = presentItemOwner(nextIndex);
        if (owner === undefined) return;
        const minutes = Math.max(1, Math.ceil(remaining / 60));
        const id = `upcoming:${owner.role}:${nextIndex}`;
        publishNote(
          owner.role,
          {
            id,
            kind: 'nudge',
            urgency: 'quiet',
            title: 'Your next item',
            text: `Up next in about ${minutes} min: ${next.title}, it's yours.`,
          },
          `wingman:${owner.role}:upcoming:${nextIndex}`,
        );
        upNextNotes.set(nextIndex, { id, role: owner.role });
      }

      function clearAskedWhenSpeaking(line: WingmanLine): void {
        for (const person of peopleInMeeting(ctx)) {
          const id = `asked:${person.role}`;
          if (notes.has(id) && personIsSpeaking(line, person)) clearNote(id);
        }
      }

      function scheduleAskedCheck(): void {
        if (llm === undefined || stopped) return;
        if (askedCheckDelayMs <= 0) {
          void runAskedCheck().catch((error: unknown) =>
            console.error('kaki wingman: the direct-question check failed', error),
          );
          return;
        }
        if (askedTimer !== undefined) return;
        askedTimer = setTimeout(() => {
          askedTimer = undefined;
          void runAskedCheck().catch((error: unknown) =>
            console.error('kaki wingman: the direct-question check failed', error),
          );
        }, askedCheckDelayMs);
        askedTimer.unref?.();
      }

      async function runAskedCheck(): Promise<void> {
        if (stopped || llm === undefined) return;
        if (askedRunning) {
          askedPending = true;
          return;
        }
        askedRunning = true;
        const startedIn = generation;
        try {
          const lines = transcript.slice(-MAX_ASKED_LINES);
          if (lines.length > 0) {
            await Promise.all(peopleInMeeting(ctx).map((person) => judgeAsked(person, lines, startedIn)));
          }
        } finally {
          askedRunning = false;
          if (askedPending) {
            askedPending = false;
            scheduleAskedCheck();
          }
        }
      }

      async function judgeAsked(person: Person, lines: WingmanLine[], startedIn: number): Promise<void> {
        if (stopped || startedIn !== generation) return;
        // While one act-now ask is open, no second one replaces it.
        if (notes.has(`asked:${person.role}`)) return;
        const latest = lines[lines.length - 1];
        if (latest === undefined) return;
        if (personIsSpeaking(latest, person)) return;
        if (isAiHostLine(ctx.activeScenario(), latest)) return;
        try {
          const raw = await llm!.complete(askedMessages(person.name, lines), {
            json: true,
            schema: ASKED_SCHEMA,
          });
          if (stopped || startedIn !== generation || !llm || raw === '') return;
          const verdict = parseAskedReply(raw);
          if (verdict === undefined) return;
          const line = groundedLine(verdict.evidence, lines);
          if (line === undefined) {
            console.warn('kaki wingman: ignored a direct question whose quoted line is not in the transcript');
            return;
          }
          if (personIsSpeaking(line, person) || isAiHostLine(ctx.activeScenario(), line)) return;
          const key = `${person.role}\u0000${normaliseKey(verdict.question)}`;
          if (askedKeys.has(key)) return;
          askedKeys.add(key);

          const searched = await workspaceFacts(verdict.question, person.role, MAX_ASKED_FACTS);
          // One cited record per fact, and a company record wins over a past meeting's minutes.
          const facts = mergeAnswerEvidence([], searched).facts;
          publishNote(
            person.role,
            {
              id: `asked:${person.role}`,
              kind: 'asked_you',
              urgency: 'act_now',
              title: `${speakerName(line.speaker)} asked you`,
              text: verdict.question,
              questionText: verdict.question,
              questionFrom: 'person',
              askedBy: speakerName(line.speaker),
              ...(facts.length === 0 ? {} : { facts }),
              ...(facts.length === 0 ? {} : { sources: facts.map(factSource) }),
            },
            `wingman:${person.role}:asked`,
          );
        } catch (error) {
          console.error(`kaki wingman: could not judge a direct question for ${person.role}`, error);
        }
      }

      async function workspaceFacts(
        question: string,
        role: Role,
        limit: number,
      ): Promise<Fact[]> {
        if (search === undefined || !searchEnabled() || isGuest(role)) return [];
        try {
          const facts = await search(question, role);
          return facts.slice(0, limit);
        } catch (error) {
          console.error(`kaki wingman: workspace search failed for ${role}`, error);
          return [];
        }
      }

      function scheduleRecordCheck(): void {
        if (llm === undefined || search === undefined || !searchEnabled() || stopped) return;
        if (transcript.length <= lastRecordLineCount) return;
        lastRecordLineCount = transcript.length;
        const latest = transcript[transcript.length - 1];
        if (latest === undefined || isAiHostLine(ctx.activeScenario(), latest)) return;
        for (const person of peopleInMeeting(ctx)) {
          if (!isGuest(person.role)) void judgeRecord(person);
        }
      }

      async function judgeRecord(person: Person): Promise<void> {
        if (stopped || llm === undefined || isGuest(person.role)) return;
        if (recordRunning.has(person.role)) return;
        const previous = recordCheckedAt.get(person.role);
        if (previous !== undefined && now() - previous < recordRateLimitMs) return;
        recordCheckedAt.set(person.role, now());
        recordRunning.add(person.role);
        const startedIn = generation;
        try {
          const scenario = ctx.activeScenario();
          const lines = transcript
            .slice(-MAX_RECORD_LINES)
            .filter((line) => !isAiHostLine(scenario, line));
          const query = lines.slice(-3).map((line) => line.text).join(' ').trim();
          if (query === '') return;
          let facts: Fact[];
          try {
            facts = await search!(query, person.role);
          } catch (error) {
            console.error(`kaki wingman: workspace search failed for ${person.role}`, error);
            return;
          }
          if (stopped || startedIn !== generation || facts.length === 0) return;
          const usable = facts.slice(0, MAX_RECORD_FACTS);
          const raw = await llm.complete(recordMessages(person.name, lines, usable), {
            json: true,
            schema: RECORD_SCHEMA,
          });
          if (stopped || startedIn !== generation) return;
          const verdict = parseRecordReply(raw);
          if (verdict === undefined) return;
          const fact = matchRecordFact(verdict.source, verdict.snippet, usable);
          if (fact === undefined) {
            console.warn(
              `kaki wingman: ignored a record note whose snippet is not in an offered record (snippet: ${JSON.stringify(verdict.snippet)}; records: ${
                usable.map((record) => `${record.source} (${record.date})`).join(', ') || 'none'
              })`,
            );
            return;
          }
          const key = recordKey(person.role, fact);
          if (recordKeys.has(key)) return;
          recordKeys.add(key);
          publishNote(
            person.role,
            {
              id: `record:${person.role}:${recordKeys.size}`,
              kind: 'record',
              urgency: 'quiet',
              title: 'Records on this',
              text: `${verdict.verdict === 'answers' ? 'This record answers what you are discussing' : 'This record contradicts what you are discussing'}: ${fact.text} (${fact.source}, ${fact.date})`,
              facts: [fact],
              sources: [factSource(fact)],
            },
            `wingman:${person.role}:record:${recordKeys.size}`,
          );
        } catch (error) {
          console.error(`kaki wingman: could not judge a workspace record for ${person.role}`, error);
        } finally {
          recordRunning.delete(person.role);
        }
      }

      async function answerQuestion(person: Person, question: string): Promise<void> {
        if (stopped) return;
        const startedIn = generation;
        const lines = transcript.slice(-MAX_ASK_LINES);
        const tasks = ctx.tasks.list();
        let parts: AnswerPart[] = [];
        let meetingFailed = false;
        if (llm !== undefined && lines.length > 0) {
          try {
            const scenario = ctx.activeScenario();
            const raw = await llm.complete(
              askMessages(
                scenario,
                person.name,
                person.role,
                question,
                {
                  ...(latestRecord === undefined
                    ? {}
                    : { agendaTitle: scenario.agenda[latestRecord.agendaIndex]?.title as string | undefined }),
                  openQuestions: latestRecord?.openQuestions.map((entry) => entry.text) ?? [],
                },
                lines,
                tasks,
              ),
              { json: true, schema: ASK_SCHEMA },
            );
            parts = parseAskReply(raw, lines, tasks);
          } catch (error) {
            meetingFailed = true;
            console.error(`kaki wingman: could not answer for ${person.role} from the meeting`, error);
          }
        }

        let facts: Fact[] = [];
        let searchFailed = false;
        if (search !== undefined && searchEnabled() && !isGuest(person.role)) {
          try {
            facts = (await search(question, person.role)).slice(0, MAX_RECORD_FACTS);
          } catch (error) {
            searchFailed = true;
            console.error(`kaki wingman: workspace search failed for ${person.role}`, error);
          }
        }

        // One statement per point: a record that restates a meeting answer is shown once, with the
        // record as its source, and duplicate facts from two records are folded into one.
        const merged = mergeAnswerEvidence(parts, facts);
        const linesOut: string[] = merged.statements.map((statement) => statement.text);
        if (searchFailed) linesOut.push(SEARCH_FAILED_TEXT);
        if (meetingFailed && merged.statements.length === 0 && !searchFailed) {
          linesOut.push(MEETING_FAILED_TEXT);
        }
        if (stopped || startedIn !== generation) return;
        const text = linesOut.length === 0 ? NOTHING_TEXT : linesOut.join('\n');
        const sources = [...new Set(merged.statements.map((statement) => statement.source))];
        publishNote(
          person.role,
          {
            id: `answer:${person.role}`,
            kind: 'answer',
            urgency: 'quiet',
            title: 'Wingman',
            text,
            ...(merged.facts.length === 0 ? {} : { facts: merged.facts }),
            ...(sources.length === 0 ? {} : { sources }),
            questionText: question,
            questionFrom: 'you',
          },
          `wingman:${person.role}:answer`,
        );
      }

      function giveTaskNote(task: Task, role: Role): void {
        const key = `${task.id}\u0000${role}`;
        if (givenKeys.has(key)) return;
        // The minutes card is the end-of-meeting review, not a to-do handed out during the talk.
        if (task.purpose !== undefined) return;
        if (task.status === 'DISMISSED' || task.status === 'SUPERSEDED') return;
        givenKeys.add(key);
        publishNote(
          role,
          {
            id: `given:${role}:${task.id}`,
            kind: 'given',
            urgency: 'quiet',
            title: 'You were given a to-do',
            text: `You were given: ${task.title}. Accept or change it on the card.`,
          },
          `wingman:${role}:given:${task.id}`,
        );
      }

      // Index the ended meeting's minutes and to-dos into this workspace, exactly as before.
      let indexedMeeting: { meetingId: string; text: string } | undefined;
      let meetingQueue: Promise<void> = Promise.resolve();
      const indexEndedMeeting = (minutes?: string): void => {
        const db = pool;
        if (db === undefined || gateway === undefined || stopped) return;
        const meetingId = ctx.meetingId();
        const scenario = ctx.activeScenario();
        const date = meetingDay();
        const text = meetingKnowledgeText({
          title: scenario.meetingTitle,
          date,
          agenda: scenario.agenda,
          tasks: ctx.tasks.list(),
          ...(minutes === undefined ? {} : { minutes }),
        });
        if (indexedMeeting?.meetingId === meetingId && indexedMeeting.text === text) return;
        indexedMeeting = { meetingId, text };
        // Index in order: the closing pass (to-dos only) first, then the pass with the minutes, so
        // the newer record always wins the shared ref.
        meetingQueue = meetingQueue
          .catch(() => undefined)
          .then(() => {
            if (stopped) return;
            return indexMeetingRecord({
              db,
              workspaceId,
              meetingId,
              title: scenario.meetingTitle,
              text,
              publishedAt: date,
              gateway,
            });
          })
          .catch((error: unknown) =>
            console.error(
              `kaki wingman: indexing meeting ${meetingId} for workspace ${workspaceId} failed`,
              error,
            ),
          );
      };

      function handleTranscript(event: Extract<KakiEvent, { type: 'TRANSCRIPT_CHUNK' }>): void {
        const line: WingmanLine = {
          speaker: event.payload.speaker,
          text: event.payload.text,
          timestamp: event.payload.timestamp,
          ...(event.payload.speakerRole === undefined ? {} : { role: event.payload.speakerRole }),
        };
        transcript = [...transcript, line].slice(-MAX_TRANSCRIPT_LINES);
        for (const person of peopleInMeeting(ctx)) {
          if (!personIsSpeaking(line, person)) continue;
          speechByRole.set(person.role, (speechByRole.get(person.role) ?? 0) + 1);
          clearCatchup(person.role);
        }
        clearAskedWhenSpeaking(line);
        scheduleAskedCheck();
      }

      function handleTask(event: Extract<KakiEvent, { type: 'TASK_UPDATED' }>): void {
        const { task } = event.payload;
        const people = peopleInMeeting(ctx);
        for (const person of people) {
          if (task.assignee !== person.role && task.suggestedAssignee !== person.role) continue;
          giveTaskNote(task, person.role);
        }
      }

      function reset(): void {
        generation += 1;
        transcript = [];
        notes.clear();
        askedKeys.clear();
        givenKeys.clear();
        recordKeys.clear();
        recordCheckedAt.clear();
        recordRunning.clear();
        lastRecordLineCount = 0;
        latestRecord = undefined;
        catchupSent.clear();
        catchupInFlight.clear();
        catchupNotes.clear();
        upNextNotes.clear();
        speechByRole.clear();
        leadNote = undefined;
        if (askedTimer !== undefined) clearTimeout(askedTimer);
        askedTimer = undefined;
        askedRunning = false;
        askedPending = false;
        indexedMeeting = undefined;
      }

      const unsubscribe = ctx.hub.subscribe((event) => {
        if (stopped) return;
        if (event.type === 'MEETING_RESET') {
          reset();
          return;
        }
        if (event.type === 'HOST_SPEECH_TRIGGERED' && event.payload.kind === 'CLOSING') {
          indexEndedMeeting();
        } else if (
          event.type === 'TASK_UPDATED' &&
          event.payload.task.purpose === 'meeting_minutes' &&
          (event.payload.task.status === 'DRAFT_READY' ||
            event.payload.task.status === 'COMPLETED' ||
            event.payload.task.status === 'SYNCED') &&
          event.payload.task.draft !== undefined
        ) {
          indexEndedMeeting(event.payload.task.draft.body);
        }
        if (event.type === 'TRANSCRIPT_CHUNK') {
          handleTranscript(event);
          return;
        }
        if (event.type === 'TASK_UPDATED') {
          handleTask(event);
          return;
        }
        if (event.type === 'MEETING_RECORD_UPDATED') {
          latestRecord = event.payload;
          scheduleRecordCheck();
          handleAgendaCues(event.payload);
        }
      });

      // A person's role socket and a meeting's own screen both act as that person's seat. A real
      // meeting's screen is the host's: it acts as the facilitator's plain seat when that person is
      // in the room, so the owner can ask their own Wingman just as any participant can.
      function seatOf(sender: { kind: string; role?: Role }): Role | undefined {
        if (sender.kind === 'role') return sender.role;
        if (sender.kind === 'screen') {
          const practice = ctx.session?.practiceSeat();
          if (practice !== undefined) return practice;
          const facilitator = ctx.activeScenario().roles.find((role) => role.facilitator === true);
          if (facilitator === undefined) return undefined;
          const held = (ctx.meetingDetails?.().holders ?? []).some((holder) => holder.seat === facilitator.id);
          return held ? facilitator.id : undefined;
        }
        return undefined;
      }

      ctx.hub.onCommand((command, sender) => {
        if (command.type === 'ASK_WINGMAN') {
          const role = seatOf(sender);
          if (role === undefined) throw new CommandError('Only a person in a seat can ask the Wingman');
          const person = personFor(ctx, role);
          return { commit: () => answerQuestion(person, command.question) };
        }
        if (command.type === 'DISMISS_WINGMAN_NOTE') {
          const role = seatOf(sender);
          if (role === undefined) return;
          const record = notes.get(command.id);
          if (record === undefined || record.role !== role) return;
          clearNote(command.id);
        }
      });

      return () => {
        stopped = true;
        generation += 1;
        unsubscribe();
        if (askedTimer !== undefined) clearTimeout(askedTimer);
        if (pool) {
          void pool.end().catch((error: unknown) =>
            console.error('kaki wingman: closing the knowledge pool failed', error),
          );
        }
      };
    },
  };
}

function normaliseKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function factSource(fact: Fact): string {
  return `${fact.source} (${fact.date})`;
}

