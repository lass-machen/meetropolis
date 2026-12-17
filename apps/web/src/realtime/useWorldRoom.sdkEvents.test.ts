import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { UseWorldRoomArgs } from './types';

// WebSocketTransport captures the global constructor when the SDK module loads.
const { FakeWebSocket, joinWorld, discardWorldRoom, overlays } = vi.hoisted(() => {
  class FakeWebSocket {
    static OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    binaryType = '';
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    constructor(_url: string) {
      FakeWebSocket.instances.push(this);
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }
    receive(bytes: Uint8Array<ArrayBuffer>) {
      this.onmessage?.({ data: bytes.buffer });
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket);
  return {
    FakeWebSocket,
    joinWorld: vi.fn(),
    discardWorldRoom: vi.fn(() => Promise.resolve()),
    overlays: { takenOver: vi.fn() },
  };
});

import { Room } from '@colyseus/sdk';
import { encode } from '@colyseus/schema';
import type { WorldRoomState } from '../types/colyseus';
import { gameBridge } from '../game/bridge';
import { EditorService } from '../services/EditorService';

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
    gameBridge: { ...gameBridge, forceReloadMap: vi.fn() },
    editor: EditorService.getState(),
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
  };
}

function joinedRoom() {
  const room = new Room<WorldRoomState>('world');
  room.sessionId = `sid-${FakeWebSocket.instances.length}`;
  room.connect('ws://test/world', {});
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!ws) throw new Error('SDK did not create its WebSocket');
  ws.open();
  // JOIN_ROOM: empty token, serializer "none", no state reflection.
  ws.receive(new Uint8Array([10, 0, 4, ...Array.from('none', (char) => char.charCodeAt(0)), 0]));
  room.reconnection.enabled = false;
  return { room, ws };
}

function takeoverFrame(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(128);
  bytes[0] = 11;
  const iterator = { offset: 1 };
  encode.number(bytes, 4007, iterator);
  encode.string(bytes, 'session_taken_over', iterator);
  return bytes.slice(0, iterator.offset);
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

async function connect() {
  const current = joinedRoom();
  const next = joinedRoom();
  joinWorld.mockResolvedValueOnce(current.room).mockResolvedValue(next.room);
  const args = makeArgs();
  const view = renderHook(() => useWorldRoom(args));
  await advance(0);
  expect(args.colyseusRef.current).toBe(current.room);
  const errors = vi.fn();
  const leaves = vi.fn();
  current.room.onError(errors);
  current.room.onLeave(leaves);
  return { ...current, next, args, view, errors, leaves };
}

beforeEach(() => {
  vi.useFakeTimers();
  joinWorld.mockReset();
  discardWorldRoom.mockClear();
  overlays.takenOver.mockClear();
  FakeWebSocket.instances = [];
});
afterEach(() => {
  for (const ws of FakeWebSocket.instances) ws.close();
  vi.useRealTimers();
});
afterAll(() => vi.unstubAllGlobals());

describe('useWorldRoom with SDK 0.18.10 socket events (H4)', () => {
  it('reconnects once for browser error followed by close 1006 without an overlay', async () => {
    const { ws, next, args, view, errors, leaves } = await connect();
    act(() => {
      ws.onerror?.(new Event('error'));
      ws.close(1006);
    });
    await advance(60_000);

    expect(errors).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
    expect(leaves).toHaveBeenCalledExactlyOnceWith(1006, '');
    expect(joinWorld).toHaveBeenCalledTimes(2);
    expect(overlays.takenOver).not.toHaveBeenCalled();
    expect(args.colyseusRef.current).toBe(next.room);
    view.unmount();
  });

  it('shows one takeover overlay for ERROR 4007 followed by close 1000 without reconnecting', async () => {
    const { ws, args, view, errors, leaves } = await connect();
    act(() => {
      ws.receive(takeoverFrame());
      ws.close(1000);
    });
    await advance(60_000);

    expect(errors).toHaveBeenCalledExactlyOnceWith(4007, 'session_taken_over');
    expect(leaves).toHaveBeenCalledExactlyOnceWith(1000, '');
    expect(overlays.takenOver).toHaveBeenCalledTimes(1);
    expect(joinWorld).toHaveBeenCalledTimes(1);
    expect(args.colyseusRef.current).toBeNull();
    view.unmount();
  });

  it('cancels reconnect when ERROR 4007 follows a browser error before close (H1)', async () => {
    const { ws, args, view, errors, leaves } = await connect();
    // SDK forwards onerror without ending the room. Before onclose it still
    // dispatches ERROR frames, so this escalation reaches the same room handlers.
    act(() => {
      ws.onerror?.(new Event('error'));
      ws.receive(takeoverFrame());
    });
    await advance(60_000);

    expect(errors.mock.calls).toEqual([
      [undefined, undefined],
      [4007, 'session_taken_over'],
    ]);
    expect(leaves).not.toHaveBeenCalled();
    expect(overlays.takenOver).toHaveBeenCalledTimes(1);
    expect(joinWorld).toHaveBeenCalledTimes(1);
    expect(args.colyseusRef.current).toBeNull();
    view.unmount();
  });
});
