import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getMeetingInfo } from '../../product/api';
import { plainServerText } from '../../net/plainFailure';
import { fetchWithTimeout } from '../../net/withTimeout';
import { meetingApiPath } from '../../kaki';
import { useRealRoom } from './realRoom';

/** How long the ended panel waits for the notes lookup before saying the minutes are late. */
const MINUTES_WAIT_MS = 60_000;

const COULD_NOT_START = "Couldn't start the meeting. Try again.";

/** How long a start keeps trying while Kaki says it is still getting ready. */
const START_RETRY_WINDOW_MS = 20_000;

/** How long to wait between start attempts while Kaki gets ready. */
const START_RETRY_DELAY_MS = 2_000;

/** The loud, plain-words notices a real meeting shows above the stage. */
export function RealRoomBanners() {
  const room = useRealRoom();
  if (room === null) return null;
  const { meetingState, send } = room;
  if (meetingState?.phase === 'ended' || room.endedWhileAway !== undefined) return null;
  const offTheRecord = meetingState?.offTheRecord ?? null;
  // A newcomer who starts a meeting is usually alone at first: point at Invite until someone joins.
  const alone =
    meetingState !== undefined &&
    meetingState.phase === 'running' &&
    !meetingState.waitingForOwner &&
    meetingState.participants.length <= 1;
  return (
    <div className="kd-real-banners">
      {alone ? (
        <div className="kd-real-banner" data-tone="solo" role="status">
          You&apos;re the only one here. Tap Invite to share the link or QR code, so someone can
          join from a phone.
        </div>
      ) : null}
      {offTheRecord === null ? null : (
        <div className="kd-real-banner" data-tone="off-record" role="status">
          <span>
            Off the record: nothing is being written down. Say it again after resuming to get it into
            the notes.
          </span>
          <button type="button" className="kd-chip" onClick={() => send({ type: 'SET_OFF_THE_RECORD', on: false })}>
            Resume the notes
          </button>
        </div>
      )}
      {meetingState?.notesPaused === null || meetingState?.notesPaused === undefined ? null : (
        <div className="kd-real-banner" data-tone="warning" role="alert">
          {meetingState.notesPaused}
        </div>
      )}
      {meetingState?.cue === null || meetingState?.cue === undefined ? null : (
        <div className="kd-real-cue" role="status">
          {meetingState.cue.text}
        </div>
      )}
    </div>
  );
}

/** Covers the stage until the owner starts a real meeting; the owner gets the one Start button. */
export function RealWaitingOverlay({
  meetingId,
  autoStart = false,
}: {
  meetingId: string;
  /** "Start now": the owner's meeting starts as soon as they are in the room. */
  autoStart?: boolean;
}) {
  const room = useRealRoom();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const autoAttempted = useRef(false);
  const mounted = useRef(true);
  const attempt = useRef<object | null>(null);
  const retryTimer = useRef<number | undefined>(undefined);
  const wakeRetry = useRef<(() => void) | null>(null);
  const meetingState = room?.meetingState;
  const waiting = meetingState?.waitingForOwner === true;
  // The meeting has definitely left the lobby: it started (here or in another tab) or ended.
  // waitingForOwner alone is not enough: it is also false while the server phase is 'starting'
  // (during our own attempt) and while meetingState is briefly undefined on a socket reconnect.
  const leftTheLobby =
    meetingState !== undefined &&
    (meetingState.started === true ||
      meetingState.phase === 'running' ||
      meetingState.phase === 'ended');
  const isHost = room?.isHost === true;

  function stopRetry(): void {
    attempt.current = null;
    if (retryTimer.current !== undefined) {
      window.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
    }
    const wake = wakeRetry.current;
    wakeRetry.current = null;
    wake?.();
  }

  function waitBeforeRetry(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        if (wakeRetry.current === finish) wakeRetry.current = null;
        resolve();
      };
      wakeRetry.current = finish;
      retryTimer.current = window.setTimeout(() => {
        retryTimer.current = undefined;
        finish();
      }, ms);
    });
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode runs setup, cleanup, then setup again; the second setup must be allowed to try.
      autoAttempted.current = false;
      stopRetry();
    };
  }, []);

  useEffect(() => {
    if (!leftTheLobby) return;
    // The meeting started from elsewhere (another tab) or ended: drop any retry and stop saying "Starting…".
    stopRetry();
    if (mounted.current) setStarting(false);
  }, [leftTheLobby]);

  async function start(): Promise<void> {
    if (starting) return;
    stopRetry();
    const mine = {};
    attempt.current = mine;
    const isMine = (): boolean => attempt.current === mine;
    setStarting(true);
    setProblem(undefined);
    const deadline = Date.now() + START_RETRY_WINDOW_MS;
    try {
      for (;;) {
        const response = await fetchWithTimeout(
          meetingApiPath(meetingId, '/api/meeting/start'),
          { method: 'POST' },
          15_000,
        );
        const body = (await response.json().catch(() => ({}))) as {
          error?: unknown;
          message?: unknown;
          started?: unknown;
          retryable?: unknown;
        };
        if (response.ok && body.started === true) return;
        if (!isMine()) return;
        // Kaki is still getting ready: keep the button on "Starting…" and try again shortly.
        if (!response.ok && body.retryable === true && Date.now() < deadline) {
          await waitBeforeRetry(Math.min(START_RETRY_DELAY_MS, deadline - Date.now()));
          if (!isMine()) return;
          continue;
        }
        if (!isMine()) return;
        setProblem(plainServerText(body.message) ?? plainServerText(body.error) ?? COULD_NOT_START);
        return;
      }
    } catch (error) {
      console.error('kaki web: starting the meeting failed', error);
      if (isMine() && mounted.current) setProblem(COULD_NOT_START);
    } finally {
      if (isMine() && mounted.current) setStarting(false);
      if (isMine()) attempt.current = null;
    }
  }

  useEffect(() => {
    // One automatic attempt only: a failure leaves the working Start button and its plain error.
    if (!autoStart || !waiting || !isHost || autoAttempted.current) return;
    autoAttempted.current = true;
    void start();
  }, [autoStart, waiting, isHost]);

  if (room === null || !waiting) return null;
  const ownerName = room.meetingState?.ownerName?.trim();

  return (
    <div className="kd-start" role="region" aria-label="Waiting for the meeting to start">
      <div className="kd-start-card">
        <h2>{`Waiting for ${ownerName === undefined || ownerName === '' ? 'the owner' : ownerName} to start`}</h2>
        <p>You are in the meeting room. The meeting begins when the owner starts it.</p>
        {room.isHost ? (
          <button type="button" className="kd-go" onClick={() => void start()} disabled={starting}>
            {starting ? 'Starting…' : problem === undefined ? 'Start the meeting' : 'Try again'}
          </button>
        ) : null}
        {problem === undefined ? null : (
          <p className="kd-alert" role="alert">
            {problem}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The same end-of-meeting news over the stage, so the room never looks live after it ends. The
 * owner's screen and every participant see it; it takes the whole room, so nothing behind it stays
 * clickable or tabbable.
 */
export function RealEndedOverlay({ meetingId }: { meetingId: string }) {
  const room = useRealRoom();
  const overlay = useRef<HTMLDivElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const endedWhileAway = room?.endedWhileAway !== undefined && room.meetingState?.phase !== 'ended';
  const open = room !== null && (room.meetingState?.phase === 'ended' || endedWhileAway);

  useEffect(() => {
    if (!open) return undefined;
    const container = overlay.current?.parentElement;
    const behind =
      container === undefined || container === null
        ? []
        : Array.from(container.children).filter((child) => child !== overlay.current);
    for (const sibling of behind) sibling.setAttribute('inert', '');
    card.current?.focus();
    return () => {
      for (const sibling of behind) sibling.removeAttribute('inert');
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="kd-start kd-ended-overlay"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      ref={overlay}
    >
      <div className="kd-start-card kd-ended-panel" tabIndex={-1} ref={card}>
        <EndedPanelBody
          meetingId={meetingId}
          ownerName={room.meetingState?.ownerName?.trim() ?? ''}
          title={endedWhileAway ? 'This meeting ended while you were away' : 'The meeting has ended'}
          titleId={titleId}
        />
        <Link className="kd-go kd-go-secondary kd-ended-back" to="/">
          Back to Kaki
        </Link>
      </div>
    </div>
  );
}

function EndedPanelBody({
  meetingId,
  ownerName,
  title,
  titleId,
}: {
  meetingId: string;
  ownerName: string;
  title: string;
  titleId: string;
}) {
  const [workspaceId, setWorkspaceId] = useState<string | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setSlow(false);
    // Looking up where the notes are kept must not wait forever: after a minute say they are late.
    const slowTimer = window.setTimeout(() => setSlow(true), MINUTES_WAIT_MS);
    getMeetingInfo(meetingId)
      .then((info) => {
        if (!cancelled) setWorkspaceId(info.historyWorkspaceId);
      })
      .catch((error: unknown) => {
        console.error('kaki web: could not look up where the meeting notes are kept', error);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(slowTimer);
    };
  }, [meetingId, attempt]);
  return (
    <>
      <h2 className="kd-ended-title" id={titleId}>
        {title}
      </h2>
      {typeof workspaceId === 'string' ? (
        <Link
          className="kd-go kd-ended-primary"
          to={`/workspaces/${encodeURIComponent(workspaceId)}/meetings/${encodeURIComponent(meetingId)}`}
        >
          See the meeting minutes
        </Link>
      ) : workspaceId === null ? (
        <p className="kd-ended-note">
          Thanks for joining. The notes are kept by {ownerName === '' ? 'the owner' : ownerName}.
        </p>
      ) : failed || slow ? (
        <>
          <p role="alert" className="kd-alert">
            Minutes are taking longer than usual. They'll appear in the meeting history when ready.
          </p>
          <div className="kd-ended-recover">
            <button type="button" className="kd-chip" onClick={() => setAttempt((count) => count + 1)}>
              Try again
            </button>{' '}
            <Link className="artifact-link" to={`/m/${encodeURIComponent(meetingId)}`}>
              Open the meeting page
            </Link>
          </div>
        </>
      ) : (
        <p className="kd-hint">Checking where the notes are kept…</p>
      )}
    </>
  );
}
