/**
 * A world room that was already replaced must not touch the live connection.
 *
 * Measured on production (2026-12-14): one desktop client lost its world
 * socket, rejoined, and three seconds later joined a second time. The second
 * join took the first one over and the user saw "signed in on another device"
 * with only one client open. The trigger was the late leave event of the
 * dropped room, which arrived after the reconnect had already joined again and
 * was handled as if the live room had been lost.
 *
 * These tests drive the real useWorldRoom effect and the real connection
 * handlers; only the SDK join, the per-feature handlers and the DOM overlays
 * are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { UseWorldRoomArgs } from './types';
import type { WorldRoom } from '../types/colyseus';

const { joinWorld, discardWorldRoom, overlays } = vi.hoisted(() => ({
  joinWorld: vi.fn(),
  discardWorldRoom: vi.fn(() => Promise.resolve()),
  overlays: { takenOver: vi.fn() },
}));

vi.mock('../lib/colyseus', () => ({ joinWorld, discardWorldRoom, deriveTenant: () => 'default' }));
vi.mock('../lib/desktopLoader', () => ({
  getDesktopModule: () => Promise.resolve(null),
  isDesktopEnvironment: () => false,
}));
vi.mock('./hooks/connectionOverlays', () => ({
  showGuestExpiredOverlay: vi.fn(),
  showAuthExpiredOverlay: vi.fn(),
  showClientTooOldOverlay: vi.fn(),
  showSessionTakenOverOverlay: overlays.takenOver,
  showLimitErrorOverlay: vi.fn(),
  showTranscriptionConsentOverlay: vi.fn(),
}));
vi.mock('./handlers/sessionDialogs', () => ({
  showServerRestartDialog: vi.fn(),
  showReconnectFailedDialog: vi.fn(),
}));
vi.mock('./handlers/playerHandlers', () => ({ setupPlayerHandlers: vi.fn() }));
vi.mock('./handlers/bubbleHandlers', () => ({ setupBubbleHandlers: vi.fn() }));
vi.mock('./handlers/editorHandlers', () => ({ setupEditorHandlers: vi.fn() }));
vi.mock('./handlers/remoteControlHandlers', () => ({ setupRemoteControlHandlers: vi.fn() }));
vi.mock('./handlers/presenceHandlers', () => ({
  setupPresenceHandlers: vi.fn(),
  createRosterRefresher: () => () => {},
}));
vi.mock('./handlers/zoneLockHandlers', () => ({ setupZoneLockHandlers: vi.fn() }));
vi.mock('./handlers/audioZonePermissionsHandler', () => ({ setupAudioZonePermissionsHandler: vi.fn() }));
vi.mock('./handlers/initialSync', () => ({ forceInitialPlayerSync: vi.fn() }));
vi.mock('./handlers/rosterStateChange', () => ({ setupRosterOnStateChange: vi.fn() }));

import { useWorldRoom } from './useWorldRoom';

type FakeRoom = WorldRoom & {
  fireError: (code: number, message?: string) => void;
  fireLeave: (code?: number) => void;
};

function makeFakeRoom(sessionId: string): FakeRoom {
  const errorHandlers: Array<(code: number, message?: string) => void> = [];
  const leaveHandlers: Array<(code?: number) => void> = [];
  return {
    sessionId,
    connection: { isOpen: false },
    send: vi.fn(),
    leave: vi.fn(),
    onMessage: vi.fn(),
    onError: (cb: (code: number, message?: string) => void) => errorHandlers.push(cb),
    onLeave: (cb: (code?: number) => void) => leaveHandlers.push(cb),
    fireError: (code: number, message?: string) => errorHandlers.forEach((cb) => cb(code, message)),
    fireLeave: (code?: number) => leaveHandlers.forEach((cb) => cb(code)),
  } as unknown as FakeRoom;
}

function makeRef<T>(initial: T) {
  return { current: initial };
}

function makeArgs(): UseWorldRoomArgs {
  return {
    apiBase: 'http://localhost:2567',
    me: { id: 'user-1', email: 'user@example.com', name: 'User' },
    avRef: makeRef(null),
    colyseusRef: makeRef(null),
    localPosRef: makeRef({ id: '', x: 0, y: 0 }),
    remotesRef: makeRef({}),
    colyseusToLivekitMap: makeRef({}),
    identityToNameMap: makeRef({}),
    gameBridge: { forceReloadMap: vi.fn() },
    editor: { zones: [] },
    setEditor: vi.fn(),
    zoneRef: makeRef(null),
    buildParticipantList: vi.fn(),
    applyVolumesToUi: vi.fn(),
    setBubbleUi: vi.fn(),
    bubbleMembersRef: makeRef(new Set()),
    bubbleGroupsRef: makeRef({}),
    dndRef: makeRef(false),
    setAvState: vi.fn(),
    rosterByIdentityRef: makeRef({}),
    setRoster: vi.fn(),
    disposedRef: makeRef(false),
    setConnectionStatus: vi.fn(),
    suspendAv: vi.fn(),
    resumeAv: vi.fn(),
  } as unknown as UseWorldRoomArgs;
}

/** Lets pending joins settle and runs every reconnect timer due within `ms`. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function connectFirstRoom(rooms: FakeRoom[]) {
  for (const room of rooms) joinWorld.mockResolvedValueOnce(room);
  const args = makeArgs();
  const view = renderHook(() => useWorldRoom(args));
  await advance(0);
  expect(args.colyseusRef.current).toBe(rooms[0]);
  return { args, view };
}

beforeEach(() => {
  vi.useFakeTimers();
  joinWorld.mockReset();
  discardWorldRoom.mockClear();
  overlays.takenOver.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useWorldRoom with a superseded room', () => {
  it('does not join a second time when the dropped room reports its leave after the rejoin', async () => {
    const dropped = makeFakeRoom('sid-dropped');
    const rejoined = makeFakeRoom('sid-rejoined');
    const extra = makeFakeRoom('sid-extra');
    const { args, view } = await connectFirstRoom([dropped, rejoined, extra]);

    // The socket drops: the error event comes first and plans the reconnect.
    act(() => dropped.fireError(1006));
    await advance(2_000);
    expect(joinWorld).toHaveBeenCalledTimes(2);
    expect(args.colyseusRef.current).toBe(rejoined);

    // The dropped room's leave arrives only now, after the rejoin succeeded.
    act(() => dropped.fireLeave(4003));
    await advance(60_000);

    expect(joinWorld).toHaveBeenCalledTimes(2);
    expect(args.colyseusRef.current).toBe(rejoined);
    view.unmount();
  });

  it('does not join a second time when the dropped room reports its leave while the rejoin is in flight', async () => {
    const dropped = makeFakeRoom('sid-dropped');
    const rejoined = makeFakeRoom('sid-rejoined');
    let resolveRejoin: (room: FakeRoom) => void = () => {};
    joinWorld.mockResolvedValueOnce(dropped);
    joinWorld.mockImplementationOnce(() => new Promise<FakeRoom>((resolve) => (resolveRejoin = resolve)));
    joinWorld.mockResolvedValue(makeFakeRoom('sid-extra'));
    const args = makeArgs();
    const view = renderHook(() => useWorldRoom(args));
    await advance(0);

    act(() => dropped.fireError(1006));
    await advance(2_000);
    expect(joinWorld).toHaveBeenCalledTimes(2);

    // Late leave while the second join is still waiting for the server.
    act(() => dropped.fireLeave(4003));
    await advance(5_000);
    resolveRejoin(rejoined);
    await advance(60_000);

    expect(joinWorld).toHaveBeenCalledTimes(2);
    expect(args.colyseusRef.current).toBe(rejoined);
    view.unmount();
  });

  it('shows no takeover overlay for a takeover error of a superseded room', async () => {
    const dropped = makeFakeRoom('sid-dropped');
    const rejoined = makeFakeRoom('sid-rejoined');
    const { args, view } = await connectFirstRoom([dropped, rejoined]);

    act(() => dropped.fireError(1006));
    await advance(2_000);
    expect(args.colyseusRef.current).toBe(rejoined);

    act(() => dropped.fireError(4007, 'session_taken_over'));
    await advance(0);

    expect(overlays.takenOver).not.toHaveBeenCalled();
    expect(args.colyseusRef.current).toBe(rejoined);
    view.unmount();
  });
});

describe('useWorldRoom with the current room', () => {
  it('reconnects once when the current room reports both an error and a leave', async () => {
    const first = makeFakeRoom('sid-first');
    const second = makeFakeRoom('sid-second');
    const { args, view } = await connectFirstRoom([first, second, makeFakeRoom('sid-extra')]);

    act(() => {
      first.fireError(1006);
      first.fireLeave(1006);
    });
    await advance(60_000);

    expect(joinWorld).toHaveBeenCalledTimes(2);
    expect(args.colyseusRef.current).toBe(second);
    view.unmount();
  });

  it('still shows the takeover overlay and stays out when the current room is taken over', async () => {
    const first = makeFakeRoom('sid-first');
    const { args, view } = await connectFirstRoom([first, makeFakeRoom('sid-extra')]);

    act(() => {
      first.fireError(4007, 'session_taken_over');
      first.fireLeave(1000);
    });
    await advance(60_000);

    expect(overlays.takenOver).toHaveBeenCalledTimes(1);
    expect(joinWorld).toHaveBeenCalledTimes(1);
    expect(args.colyseusRef.current).toBeNull();
    view.unmount();
  });
});

// The SDK declares a numeric code, but a browser ErrorEvent has no code or reason.
function fireNetworkError(room: FakeRoom): void {
  Reflect.apply(room.fireError, room, [undefined, undefined]);
}

function pendingRoom() {
  let resolve!: (room: FakeRoom) => void;
  const promise = new Promise<FakeRoom>((settle) => (resolve = settle));
  return { promise, resolve };
}

describe('useWorldRoom abandoned joins (W2)', () => {
  it('starts the replay immediately and keeps its room when the abandoned join settles', async () => {
    const abandoned = makeFakeRoom('sid-abandoned');
    const current = makeFakeRoom('sid-current');
    const first = pendingRoom();
    const second = pendingRoom();
    joinWorld.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    joinWorld.mockResolvedValue(makeFakeRoom('sid-reconnected'));
    const args = makeArgs();
    const view = renderHook(({ id }) => useWorldRoom({ ...args, me: { ...args.me!, id } }), {
      initialProps: { id: 'user-1' },
    });
    await advance(0);
    expect(joinWorld).toHaveBeenCalledTimes(1);

    view.rerender({ id: 'user-2' });
    await advance(0);
    expect(joinWorld).toHaveBeenCalledTimes(2);
    second.resolve(current);
    await advance(0);
    expect(args.colyseusRef.current).toBe(current);
    first.resolve(abandoned);
    await advance(0);
    expect(discardWorldRoom).toHaveBeenCalledWith(abandoned);
    expect(args.colyseusRef.current).toBe(current);
    expect(args.resumeAv).toHaveBeenCalledTimes(1);

    act(() => {
      fireNetworkError(current);
      current.fireLeave(1006);
    });
    await advance(2_000);
    expect(joinWorld).toHaveBeenCalledTimes(3);
    expect(args.colyseusRef.current?.sessionId).toBe('sid-reconnected');
    view.unmount();
  });

  it('discards a join that resolves after unmount without resuming AV or retrying', async () => {
    const abandoned = makeFakeRoom('sid-abandoned');
    const pending = pendingRoom();
    joinWorld.mockReturnValueOnce(pending.promise);
    const args = makeArgs();
    const view = renderHook(() => useWorldRoom(args));
    await advance(0);
    expect(joinWorld).toHaveBeenCalledTimes(1);
    view.unmount();
    pending.resolve(abandoned);
    await advance(60_000);

    expect(args.colyseusRef.current).not.toBe(abandoned);
    expect(discardWorldRoom).toHaveBeenCalledWith(abandoned);
    expect(args.resumeAv).not.toHaveBeenCalled();
    expect(joinWorld).toHaveBeenCalledTimes(1);
  });
});

describe('useWorldRoom terminal error after non-terminal loss (H1)', () => {
  it('cancels the scheduled reconnect when the lost room reports takeover', async () => {
    const current = makeFakeRoom('sid-current');
    const { args, view } = await connectFirstRoom([current, makeFakeRoom('sid-extra')]);
    act(() => {
      fireNetworkError(current);
      current.fireError(4007, 'session_taken_over');
      current.fireLeave(1000);
    });
    await advance(60_000);

    expect(overlays.takenOver).toHaveBeenCalledTimes(1);
    expect(joinWorld).toHaveBeenCalledTimes(1);
    expect(args.colyseusRef.current).toBeNull();
    view.unmount();
  });

  it('discards the running reconnect when the lost room reports takeover', async () => {
    const current = makeFakeRoom('sid-current');
    const rejoined = makeFakeRoom('sid-rejoined');
    const pending = pendingRoom();
    const { args, view } = await connectFirstRoom([current]);
    joinWorld.mockReturnValueOnce(pending.promise);
    act(() => fireNetworkError(current));
    await advance(2_000);
    expect(joinWorld).toHaveBeenCalledTimes(2);

    act(() => {
      current.fireError(4007, 'session_taken_over');
      current.fireLeave(1000);
    });
    pending.resolve(rejoined);
    await advance(60_000);

    expect(overlays.takenOver).toHaveBeenCalledTimes(1);
    expect(discardWorldRoom).toHaveBeenCalledWith(rejoined);
    expect(args.colyseusRef.current).toBeNull();
    expect(args.resumeAv).toHaveBeenCalledTimes(1);
    expect(joinWorld).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});
