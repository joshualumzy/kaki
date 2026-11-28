/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  isHost: false,
  stateMissing: false,
  endedWhileAway: undefined as string | undefined,
  meetingState: {
    meetingId: 'mtg-1',
    phase: 'lobby',
    started: false,
    waitingForOwner: true,
    ownerName: 'Ada',
    offTheRecord: null as { since: string } | null,
    participants: [] as Array<{
      name: string;
      displayName: string;
      seat: string;
      photoUrl: string | null;
    }>,
    notesPaused: null as string | null,
    cue: null as { text: string; at: string } | null,
  },
}));

vi.mock('./realRoom', () => ({
  useRealRoom: () => ({
    meetingState: mocks.stateMissing ? undefined : mocks.meetingState,
    send: mocks.send,
    role: 'chef',
    isHost: mocks.isHost,
    endedWhileAway: mocks.endedWhileAway,
  }),
}));

const info = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../product/api', () => ({ getMeetingInfo: info.get }));

import { RealEndedOverlay, RealRoomBanners, RealWaitingOverlay } from './RealRoomOverlays';

beforeEach(() => {
  info.get.mockReset();
  info.get.mockResolvedValue({ historyWorkspaceId: null });
  mocks.send.mockReset();
  mocks.isHost = false;
  mocks.stateMissing = false;
  mocks.meetingState.offTheRecord = null;
  mocks.meetingState.notesPaused = null;
  mocks.meetingState.cue = null;
  mocks.meetingState.started = false;
  mocks.meetingState.waitingForOwner = true;
  mocks.meetingState.ownerName = 'Ada';
  mocks.meetingState.phase = 'lobby';
  mocks.meetingState.participants = [];
  mocks.endedWhileAway = undefined;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('real meeting notices', () => {
  it('says the room is off the record and lets anyone resume the notes', () => {
    mocks.meetingState.offTheRecord = { since: new Date().toISOString() };
    render(<RealRoomBanners />);

    expect(
      screen.getByText(/Off the record: nothing is being written down/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume the notes' }));
    expect(mocks.send).toHaveBeenCalledWith({ type: 'SET_OFF_THE_RECORD', on: false });
  });

  it('shows the notes-paused warning and the quiet agenda cue', () => {
    mocks.meetingState.notesPaused = "Kaki can't hear the room right now";
    mocks.meetingState.cue = { text: '5 min left on Budget', at: new Date().toISOString() };
    render(<RealRoomBanners />);

    expect(screen.getByRole('alert').textContent).toBe("Kaki can't hear the room right now");
    expect(screen.getByText('5 min left on Budget')).toBeTruthy();
  });

  it('points a lone person at Invite, then hides once someone else joins', () => {
    mocks.meetingState.phase = 'running';
    mocks.meetingState.waitingForOwner = false;
    mocks.meetingState.participants = [
      { name: 'ada', displayName: 'Ada', seat: 'chef', photoUrl: null },
    ];
    render(<RealRoomBanners />);

    expect(screen.getByText(/You're the only one here/)).toBeTruthy();
    expect(screen.getByText(/Tap Invite to share the link or QR code/)).toBeTruthy();

    cleanup();
    mocks.meetingState.participants = [
      { name: 'ada', displayName: 'Ada', seat: 'chef', photoUrl: null },
      { name: 'sam', displayName: 'Sam', seat: 'cashier', photoUrl: null },
    ];
    render(<RealRoomBanners />);

    expect(screen.queryByText(/You're the only one here/)).toBeNull();
  });

  it('does not point at Invite before the meeting starts', () => {
    mocks.meetingState.phase = 'lobby';
    mocks.meetingState.waitingForOwner = true;
    mocks.meetingState.participants = [
      { name: 'ada', displayName: 'Ada', seat: 'chef', photoUrl: null },
    ];
    render(<RealRoomBanners />);

    expect(screen.queryByText(/You're the only one here/)).toBeNull();
  });

  it('waits for the owner and offers Start only to the host', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ started: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" />);

    expect(screen.getByRole('heading', { name: 'Waiting for Ada to start' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start the meeting' })).toBeNull();

    cleanup();
    mocks.isHost = true;
    render(<RealWaitingOverlay meetingId="mtg-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Start the meeting' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/meetings/mtg-1/meeting/start');
  });

  it('starts the meeting automatically for the owner opened with Start now', async () => {
    mocks.isHost = true;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ started: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/meetings/mtg-1/meeting/start');
  });

  it('keeps a working Try again button when an automatic start fails', async () => {
    mocks.isHost = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 502 })));
    render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't start the meeting. Try again.");
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('shows the server\'s busy message when a meeting cannot open', async () => {
    mocks.isHost = true;
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: 'busy',
          message: 'Kaki is running as many meetings as it can right now. Try again in a few minutes.',
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Start the meeting' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Kaki is running as many meetings as it can right now. Try again in a few minutes.',
    );
  });

  it('shows a plain sentence and a Try again button when starting fails with no message', async () => {
    mocks.isHost = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 502 })));
    render(<RealWaitingOverlay meetingId="mtg-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Start the meeting' }));
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't start the meeting. Try again.");
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('says nothing while the meeting is running', () => {
    mocks.meetingState.waitingForOwner = false;
    const { container } = render(<RealWaitingOverlay meetingId="mtg-1" />);
    expect(container.firstChild).toBeNull();
  });
});

describe('real meeting start retries', () => {
  const STILL_GETTING_READY = 'Kaki is still getting ready for this meeting. Try again in a few seconds.';

  function stillGettingReady(): Response {
    return new Response(JSON.stringify({ error: STILL_GETTING_READY, retryable: true }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }

  beforeEach(() => {
    mocks.isHost = true;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('retries a retryable 503 twice, then starts with no error shown', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(stillGettingReady())
      .mockResolvedValueOnce(stillGettingReady())
      .mockResolvedValueOnce(new Response(JSON.stringify({ started: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();

    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start the meeting' })).toBeTruthy();

    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('shows the plain error and Try again once the retry deadline passes', async () => {
    const fetchMock = vi.fn(async () => stillGettingReady());
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await advance(25_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(screen.getByRole('alert').textContent).toBe(STILL_GETTING_READY);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    const callsAtDeadline = fetchMock.mock.calls.length;
    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(callsAtDeadline);
  });

  it('shows a non-retryable error at once and does not retry', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'The server cannot open this meeting.' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toBe('The server cannot open this meeting.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops retrying when the room unmounts', async () => {
    const fetchMock = vi.fn(async () => stillGettingReady());
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    unmount();
    await advance(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps retrying when the server phase is briefly starting, then back in the lobby', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(stillGettingReady())
      .mockResolvedValueOnce(new Response(JSON.stringify({ started: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mocks.meetingState.phase = 'starting';
    mocks.meetingState.waitingForOwner = false;
    rerender(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    mocks.meetingState.phase = 'lobby';
    mocks.meetingState.waitingForOwner = true;
    rerender(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps retrying when the meeting state briefly drops out on a reconnect', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(stillGettingReady())
      .mockResolvedValueOnce(new Response(JSON.stringify({ started: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mocks.stateMissing = true;
    rerender(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    mocks.stateMissing = false;
    rerender(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops retrying once the meeting has started elsewhere', async () => {
    const fetchMock = vi.fn(async () => stillGettingReady());
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mocks.meetingState.phase = 'running';
    mocks.meetingState.started = true;
    mocks.meetingState.waitingForOwner = false;
    rerender(<RealWaitingOverlay meetingId="mtg-1" autoStart />);

    await advance(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('ended real meeting', () => {
  it('says the minutes are late and offers Try again when the notes lookup fails', async () => {
    mocks.meetingState.phase = 'ended';
    info.get.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <MemoryRouter>
        <RealEndedOverlay meetingId="mtg-1" />
      </MemoryRouter>,
    );
    expect((await screen.findByRole('alert')).textContent).toContain('Minutes are taking longer than usual');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the meeting page' })).toBeTruthy();
    mocks.meetingState.phase = 'lobby';
  });

  it('says the meeting ended while the guest was away', async () => {
    mocks.endedWhileAway = 'This meeting has ended; scan the new code.';
    render(
      <MemoryRouter>
        <RealEndedOverlay meetingId="mtg-1" />
      </MemoryRouter>,
    );
    expect(screen.getByText('This meeting ended while you were away')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Thanks for joining/)).toBeTruthy());
    mocks.endedWhileAway = undefined;
  });

  it('thanks a guest and says the owner keeps the notes', async () => {
    mocks.meetingState.phase = 'ended';
    render(
      <MemoryRouter>
        <RealEndedOverlay meetingId="mtg-1" />
      </MemoryRouter>,
    );

    expect(screen.getByText('The meeting has ended')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Thanks for joining. The notes are kept by Ada/)).toBeTruthy());
    expect(screen.queryByText(/Syncing/)).toBeNull();
    mocks.meetingState.phase = 'lobby';
  });

  it('is an alert dialog that takes focus and makes the room behind it inert', () => {
    mocks.meetingState.phase = 'ended';
    const { unmount } = render(
      <MemoryRouter>
        <div>
          <button type="button">Leave</button>
          <RealEndedOverlay meetingId="mtg-1" />
        </div>
      </MemoryRouter>,
    );

    const dialog = screen.getByRole('alertdialog', { name: 'The meeting has ended' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog.firstElementChild);

    const leave = screen.getByRole('button', { name: 'Leave' });
    expect(leave.hasAttribute('inert')).toBe(true);

    unmount();
    expect(leave.hasAttribute('inert')).toBe(false);
    mocks.meetingState.phase = 'lobby';
  });
});
