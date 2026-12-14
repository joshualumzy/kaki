import { errorMessage } from '@kaki/shared';
import type { MeetingStore } from './registry';
import type { ArchivedMeetingTodo } from './types';

/** The one sentence history shows when Kaki's own copy of the minutes could not be written. */
export const MINUTES_SAVE_FAILED_MESSAGE =
  'Kaki could not save these minutes. They are missing from this history; the reason is in the Kaki server logs.';

/** How long to wait between save attempts: one quick retry, then one after a second. */
const RETRY_DELAYS_MS = [250, 1_000];

export interface SaveMinutesArchiveOptions {
  /** Stand-in for real time, so tests do not wait out the backoff. */
  delay?: (ms: number) => Promise<void>;
  /** Where the full failure detail goes; the browser only ever sees the safe sentence above. */
  log?: (message: string) => void;
}

/**
 * Keep Kaki's own copy of an ended meeting's minutes with its row. A transient write failure is
 * retried before giving up, so the minutes survive a short database blip; when every attempt has
 * failed, the row is marked failed so the history page can say so plainly instead of waiting for
 * minutes that will never come. The thrown error never reaches the browser: it is logged here and
 * only the fixed safe message is kept with the row.
 */
export async function saveMinutesArchive(
  store: MeetingStore,
  id: string,
  archive: { minutes: string; todos: ArchivedMeetingTodo[] },
  options: SaveMinutesArchiveOptions = {},
): Promise<void> {
  const delay = options.delay ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((message: string) => console.error(message));
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await store.saveMinutes?.(id, archive);
      return;
    } catch (error) {
      log(
        `kaki minutes: saving the minutes of ${id} failed (attempt ${attempt + 1} of ${
          RETRY_DELAYS_MS.length + 1
        }): ${errorMessage(error)}`,
      );
      if (attempt < RETRY_DELAYS_MS.length) await delay(RETRY_DELAYS_MS[attempt] ?? 0);
    }
  }
  try {
    await store.markMinutesSaveFailed?.(id, MINUTES_SAVE_FAILED_MESSAGE);
  } catch (markError) {
    log(
      `kaki minutes: marking the minutes of ${id} as failed to save also failed: ${errorMessage(markError)}`,
    );
  }
  log(`kaki minutes: the minutes of ${id} could not be saved after every attempt; history shows why`);
}
