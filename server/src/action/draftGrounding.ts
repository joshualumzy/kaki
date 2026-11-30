import { isObject, type MeetingMemoryEntry } from '@kaki/shared';

/** A clock time that carries an explicit AM/PM in the text. */
interface ClockTime {
  hour: number;
  minute: number;
  meridiem: 'am' | 'pm';
}

const CLOCK = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/gi;

// A range like "8 to 10:30 AM" qualifies both ends with the same AM/PM in ordinary speech. Without this, a draft
// that writes "8 AM to 10:30 AM" would be rejected even though the context supports it.
const RANGE =
  /\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:to|until|through|[-–—])\s*(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/gi;

const COMPLETED_ACTION = new RegExp(
  [
    '\\b(?:has|have|had)\\s+been\\s+(posted|announced|sent|shared|published|implemented|completed|done)\\b',
    '\\b(?:we|i)\\s+(?:have\\s+)?(?:already\\s+)?(posted|announced|sent|shared|published|implemented|completed|done)\\b',
    '\\b(?:is|are)\\s+now\\s+(done)\\b',
  ].join('|'),
  'gi',
);

const IMMEDIATE_START = /\beffective\s+immediately\b/i;

function meridiemOf(value: string | undefined): 'am' | 'pm' | undefined {
  if (value === undefined) return undefined;
  return value[0]!.toLowerCase() === 'a' ? 'am' : 'pm';
}

function minuteOf(value: string | undefined): number {
  return value === undefined ? 0 : Number(value);
}

function keyOf(hour: number, minute: number, meridiem: 'am' | 'pm'): string {
  return `${hour}:${String(minute).padStart(2, '0')} ${meridiem}`;
}

function addTime(
  into: Map<string, ClockTime>,
  hourText: string | undefined,
  minuteText: string | undefined,
  meridiemText: string | undefined,
): void {
  const meridiem = meridiemOf(meridiemText);
  if (meridiem === undefined || hourText === undefined) return;
  const hour = Number(hourText);
  const minute = minuteOf(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return;
  into.set(keyOf(hour, minute, meridiem), { hour, minute, meridiem });
}

/** Every clock time in the text that states AM or PM, including an unqualified end of a qualified range. */
export function clockTimes(text: string): ClockTime[] {
  const found = new Map<string, ClockTime>();
  for (const match of text.matchAll(CLOCK)) {
    addTime(found, match[1], match[2], match[3]);
  }
  for (const match of text.matchAll(RANGE)) {
    const [, startHour, startMinute, startMeridiem, endHour, endMinute, endMeridiem] = match;
    const shared = startMeridiem ?? endMeridiem;
    if (startMeridiem === undefined && endMeridiem !== undefined) {
      addTime(found, startHour, startMinute, shared);
    }
    if (endMeridiem === undefined && startMeridiem !== undefined) {
      addTime(found, endHour, endMinute, shared);
    }
  }
  return [...found.values()];
}

function labelOf(time: ClockTime): string {
  const minute = time.minute === 0 ? '' : `:${String(time.minute).padStart(2, '0')}`;
  return `${time.hour}${minute} ${time.meridiem.toUpperCase()}`;
}

/**
 * The verbatim accepted decision a task carries, as a block for a draft prompt. Empty when the notetaker could not
 * establish one, so the draft prompt never invents a source.
 */
export function acceptedDecisionBlock(decisionSource: string | undefined): string {
  if (decisionSource === undefined) return '';
  return (
    '\n\nAccepted decision (verbatim from the meeting transcript; keep its time, owner and measurement):\n' +
    decisionSource
  );
}

/** Everything a draft may legitimately draw on: the task, its accepted decision and any selected facts. */
export function draftSourceText(
  task: { title: string; context: string; decisionSource?: string },
  facts: readonly string[] = [],
  memory: readonly MeetingMemoryEntry[] = [],
): string {
  return [task.title, task.context, task.decisionSource, ...facts, ...memory.map((entry) => entry.text)]
    .filter((part): part is string => part !== undefined && part.trim() !== '')
    .join('\n');
}

/** Lists the meeting facts a draft must treat as already true, or an empty string when there are none. */
export function memorySourceBlock(memory: readonly MeetingMemoryEntry[] = []): string {
  return memory.length === 0 ? '' : `\n\nAlready true in this meeting:\n${memory.map((entry) =>
    `${entry.kind === 'decision' ? `Decision on ${entry.item}` : entry.item}: ${entry.text}`).join('\n')}`;
}

/**
 * Details a draft asserts that the task does not support. This is a conservative gate, not a proof of correctness:
 * it can only see explicit clock times, claims that the work is already done, and an invented immediate start. It
 * cannot judge invented nouns such as places or equipment, so the draft prompt still has to do that work.
 */
export function unsupportedDraftDetails(draft: string, source: string): string[] {
  const problems: string[] = [];

  const supportedTimes = new Set(clockTimes(source).map((time) => keyOf(time.hour, time.minute, time.meridiem)));
  for (const time of clockTimes(draft)) {
    if (!supportedTimes.has(keyOf(time.hour, time.minute, time.meridiem))) {
      problems.push(`"${labelOf(time)}" is not in the task context`);
    }
  }

  for (const match of draft.matchAll(COMPLETED_ACTION)) {
    const claim = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (claim === '' || new RegExp(`\\b${claim.replace(/\s+/g, '\\s+')}\\b`, 'i').test(source)) continue;
    const before = draft.slice(Math.max(0, (match.index ?? 0) - 45), match.index ?? 0);
    if (/\b(?:once|after|when|until|whether|if)\b[^.!?]*$/i.test(before)) continue;
    if (
      claim.toLowerCase() === 'confirmed' &&
      /\b(?:journalists?|press|reporters?|inspectors?|sfa|hospital|arrival|appointment|visit)\b[^.!?]*$/i.test(before)
    ) {
      continue;
    }
    problems.push(`"${match[0]}" says the work is already done, but the task does not`);
  }

  if (IMMEDIATE_START.test(draft) && !IMMEDIATE_START.test(source)) {
    problems.push('"effective immediately" adds a start date the task does not give');
  }

  return [...new Set(problems)];
}

/** An ISO date such as 2035-12-31. */
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;

/** A written date such as "3 March 2026", "March 3, 2026" or "March 2026". */
const WRITTEN_DATE = new RegExp(
  '\\b(?:\\d{1,2}(?:st|nd|rd|th)?\\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?' +
    '(?:\\s+\\d{1,2}(?:st|nd|rd|th)?)?\\s*,?\\s*\\d{4}\\b',
  'gi',
);

/** A 24-hour clock time such as 14:00; a time that carries AM or PM is the other gate's job. */
const TIME_24H = /\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(?:a\.?m\.?|p\.?m\.?))/gi;

/** Any clock time with an explicit AM or PM; stripped so its digits are not checked as numbers. */
const MERIDIEM_TIME = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)/gi;

/** A bare number, with optional thousands separators and decimals. */
const NUMBER_TOKEN = /\b\d[\d,]*(?:\.\d+)?\b/g;

/**
 * Light normalisation so equivalent spellings match: lowercase, no thousands separators
 * (4,200 -> 4200), no date ordinals (3rd -> 3), no comma after a day (March 3, 2026),
 * no leading zero on a clock hour (09:00 -> 9:00), and collapsed whitespace.
 */
function normaliseForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d)(?:st|nd|rd|th)\b/g, '$1')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/(\d),\s+/g, '$1 ')
    .replace(/\b0(\d:\d{2})/g, '$1')
    .replace(/\s+/g, ' ');
}

/** Every string and number in a draft's argument tree, however deeply it nests. */
export function groundableValues(value: unknown, into: Array<string | number> = []): Array<string | number> {
  if (typeof value === 'string') {
    if (value.trim() !== '') into.push(value);
    return into;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) into.push(value);
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) groundableValues(item, into);
    return into;
  }
  if (isObject(value)) {
    for (const entry of Object.values(value)) groundableValues(entry, into);
  }
  return into;
}

/**
 * Numbers (except the trivial 0 and 1), dates and 24h times a draft asserts that the grounding
 * source does not state, in the same shape as the email-address gate. A conservative gate: a
 * date or number must appear in the source text (with light format normalisation), so a
 * paraphrase such as "3 March" for "March 3" is rejected rather than waved through.
 */
export function unsupportedGroundedValues(values: readonly (string | number)[], source: string): string[] {
  const normalisedSource = normaliseForMatch(source);
  const problems: string[] = [];
  const flag = (raw: string): void => {
    if (!normalisedSource.includes(normaliseForMatch(raw))) {
      problems.push(`"${raw}" is not in the task context`);
    }
  };

  for (const value of values) {
    if (typeof value === 'number') {
      if (value !== 0 && value !== 1) flag(String(value));
      continue;
    }
    let rest = value;
    for (const pattern of [ISO_DATE, WRITTEN_DATE, TIME_24H, MERIDIEM_TIME]) {
      rest = rest.replace(pattern, ' ');
    }
    for (const match of value.matchAll(ISO_DATE)) flag(match[0]);
    for (const match of value.matchAll(WRITTEN_DATE)) flag(match[0]);
    for (const match of value.matchAll(TIME_24H)) flag(match[0]);
    for (const match of rest.matchAll(NUMBER_TOKEN)) {
      const parsed = Number(match[0].replace(/,/g, ''));
      if (!Number.isFinite(parsed) || parsed === 0 || parsed === 1) continue;
      flag(match[0]);
    }
  }

  return [...new Set(problems)];
}
