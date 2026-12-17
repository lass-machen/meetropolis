import React from 'react';
import { JOIN_SEED_READY_MESSAGE } from '@meetropolis/shared';
import { logger } from '../lib/logger';
import type { UseWorldRoomArgs, ConnectionRefs } from './types';
import type { ApiPresence } from '../features/participants/presence';
import type { WorldRoom } from '../types/colyseus';
import { extractErrorInfo, useColyseusConnection, type ColyseusErrorPayload } from './hooks/useColyseusConnection';
import { isTerminalConnectionError } from './hooks/connectionErrorRouting';
import { setupPlayerHandlers } from './handlers/playerHandlers';
import { setupBubbleHandlers } from './handlers/bubbleHandlers';
import { setupEditorHandlers } from './handlers/editorHandlers';
import { setupRemoteControlHandlers } from './handlers/remoteControlHandlers';
import { setupPresenceHandlers, createRosterRefresher } from './handlers/presenceHandlers';
import { setupZoneLockHandlers } from './handlers/zoneLockHandlers';
import { setupAudioZonePermissionsHandler } from './handlers/audioZonePermissionsHandler';
import { showServerRestartDialog } from './handlers/sessionDialogs';
import { forceInitialPlayerSync } from './handlers/initialSync';
import { setupRosterOnStateChange } from './handlers/rosterStateChange';
import { readTimeoutMs } from '../lib/runtimeConfig';

const HEARTBEAT_INTERVAL_MS = readTimeoutMs('VITE_HEARTBEAT_INTERVAL_MS', 15_000);

export type { UseWorldRoomArgs } from './types';

type EffectScope = {
  buildListTimer: ReturnType<typeof setTimeout> | null;
  buildListRaf: number | null;
  rosterTimer: ReturnType<typeof setTimeout> | null;
  rosterRaf: number | null;
  heartbeatInterval: ReturnType<typeof setInterval> | null;
  disposed: boolean;
};

function makeScheduleBuildParticipantList(scope: EffectScope, buildParticipantList: () => void) {
  return (delay: number = 100) => {
    if (scope.buildListTimer || scope.buildListRaf !== null) return;
    scope.buildListTimer = setTimeout(
      () => {
        scope.buildListTimer = null;
        scope.buildListRaf = requestAnimationFrame(() => {
          scope.buildListRaf = null;
          try {
            buildParticipantList();
          } catch {}
        });
      },
      Math.max(0, delay),
    );
  };
}

function makeScheduleRefreshRosterFromRemotes(scope: EffectScope, refreshRosterFromRemotes: () => void) {
  return (delay: number = 0) => {
    if (scope.rosterTimer || scope.rosterRaf !== null) return;
    scope.rosterTimer = setTimeout(
      () => {
        scope.rosterTimer = null;
        scope.rosterRaf = requestAnimationFrame(() => {
          scope.rosterRaf = null;
          try {
            refreshRosterFromRemotes();
          } catch {}
        });
      },
      Math.max(0, delay),
    );
  };
}

function clearEffectScope(scope: EffectScope): void {
  if (scope.buildListTimer) {
    try {
      clearTimeout(scope.buildListTimer);
    } catch {}
    scope.buildListTimer = null;
  }
  if (scope.buildListRaf !== null) {
    try {
      cancelAnimationFrame(scope.buildListRaf);
    } catch {}
    scope.buildListRaf = null;
  }
  if (scope.rosterTimer) {
    try {
      clearTimeout(scope.rosterTimer);
    } catch {}
    scope.rosterTimer = null;
  }
  if (scope.rosterRaf !== null) {
    try {
      cancelAnimationFrame(scope.rosterRaf);
    } catch {}
    scope.rosterRaf = null;
  }
  if (scope.heartbeatInterval) {
    try {
      clearInterval(scope.heartbeatInterval);
    } catch {}
    scope.heartbeatInterval = null;
  }
}

type SetupRoomHandlersArgs = {
  room: WorldRoom;
  scope: EffectScope;
  args: UseWorldRoomArgs;
  connectionRefs: ConnectionRefs;
  recentPresenceRef: { current: ApiPresence[] };
  scheduleBuildParticipantList: (delay?: number) => void;
  scheduleRefreshRosterFromRemotes: (delay?: number) => void;
  handleError: (ev: readonly ColyseusErrorPayload[], disposed: boolean, onReconnect: () => void) => void;
  handleLeave: (code: number | undefined, disposed: boolean, onReconnect?: () => void) => void;
  attemptConnect: () => Promise<void>;
};

// Exported for tests.
export function setupRoomHandlers(setup: SetupRoomHandlersArgs): void {
  const {
    room,
    scope,
    args,
    connectionRefs,
    recentPresenceRef,
    scheduleBuildParticipantList,
    scheduleRefreshRosterFromRemotes,
  } = setup;
  const { hasReceivedFullStateRef } = connectionRefs;
  const {
    apiBase,
    me,
    avRef,
    colyseusRef,
    localPosRef,
    colyseusToLivekitMap,
    identityToNameMap,
    gameBridge,
    setRoster,
  } = args;
  if (!me) return;

  // Server restart notification: show overlay and auto-reload when server is back.
  room.onMessage('server_restart', () => {
    showServerRestartDialog({
      apiBase,
      onRestartDetected: () => {
        scope.disposed = true;
      },
    });
  });

  const localLivekitIdentity = avRef.current?.room?.localParticipant?.identity || me.id;
  const colyseusSessionId = room.sessionId;
  colyseusToLivekitMap.current[colyseusSessionId] = localLivekitIdentity;
  // Ensure local user's display name is in identityToNameMap so UserCard shows name, not UUID
  identityToNameMap.current[localLivekitIdentity] = me.name || me.email || me.id;
  localPosRef.current.id = colyseusSessionId;
  if (typeof window !== 'undefined') {
    window.__localSessionId = colyseusSessionId;
  }

  // Connect ZoneManager to Colyseus room for portal support
  try {
    args.zoneRef?.current?.setRoom?.(room);
  } catch (e) {
    logger.error('Failed to set room on ZoneManager', e);
  }

  // Force full map reload on join/reconnect to ensure consistency
  try {
    gameBridge.forceReloadMap?.();
  } catch (e) {
    logger.error('Failed to force reload map on join', e);
  }

  // Clear any stale handles before starting a new session run.
  clearEffectScope(scope);

  // Heartbeat: the server-side ghost detection needs periodic liveness signals.
  // Idle clients without movement would otherwise be kicked after
  // GHOST_THRESHOLD_MS (60s).
  scope.heartbeatInterval = setInterval(() => {
    try {
      const activeRoom = colyseusRef.current;
      if (!activeRoom || activeRoom !== room) return;
      activeRoom.send('heartbeat');
    } catch {}
  }, HEARTBEAT_INTERVAL_MS);

  // Setup all message handlers
  setupPlayerHandlers(room, args, scheduleBuildParticipantList, scheduleRefreshRosterFromRemotes, {
    onFullStateReceived: () => {
      hasReceivedFullStateRef.current = true;
      // A completed join delivers full_state; reset the reconnect backoff on
      // the first full_state of a session. A join that connects but never
      // receives state keeps its growing delay.
      connectionRefs.reconnectAttemptsRef.current = 0;
    },
  });
  setupBubbleHandlers(room, args);
  setupEditorHandlers(room, args, scheduleBuildParticipantList);
  setupRemoteControlHandlers(room, args);
  setupPresenceHandlers(room, args, recentPresenceRef);
  setupZoneLockHandlers(room);
  setupAudioZonePermissionsHandler(room, args);

  // All one-shot handlers are registered; ask the server for the join seed exactly once.
  try {
    room.send(JOIN_SEED_READY_MESSAGE);
  } catch (e) {
    logger.debug('[useWorldRoom] Failed to send join_seed_ready', e);
  }

  forceInitialPlayerSync({ room, args, scheduleBuildParticipantList, scheduleRefreshRosterFromRemotes });

  setupRosterOnStateChange(room, args, setRoster, me);

  registerRoomLossHandlers(setup);
}

function registerRoomLossHandlers(setup: SetupRoomHandlersArgs): void {
  const { room, scope, args, handleError, handleLeave, attemptConnect } = setup;
  const { colyseusRef } = args;

  // Setup error and leave handlers.
  // Colyseus invokes the callback as `(code: number, message?: string)`;
  // see node_modules/@colyseus/sdk/build/Room.d.ts. The payload is forwarded
  // as a positional tuple; `extractErrorInfo` decodes the `number | object`
  // first slot so the close-code reaches the billing/limit classifier below.
  // A room reports its loss at most once, and only while it is still the
  // current room. Without this guard a superseded room could act on the shared
  // connection refs after the reconnect already joined again: its late leave
  // nulled the live room and planned a second join, the server took the live
  // session over and kicked it with 4007, and the user saw "signed in on
  // another device" although only one client was open.
  const claimLoss = createRoomLossClaim(room, colyseusRef, () => scope.disposed);
  room.onError?.((code: number, message?: string) => {
    const ev: ColyseusErrorPayload[] = message !== undefined ? [code, message] : [code];
    if (!claimLoss(isTerminalConnectionError(extractErrorInfo(ev)))) return;
    handleError(ev, scope.disposed, () => void attemptConnect());
  });

  room.onLeave?.((code?: number) => {
    if (!claimLoss(false)) return;
    handleLeave(code, scope.disposed, () => void attemptConnect());
  });
}

/**
 * Decides whether a loss event (error or leave) of `room` may act on the shared
 * connection refs; call it with whether the event is a terminal error.
 *
 * - The first loss event counts while `room` is `colyseusRef.current`.
 * - After a non-terminal first loss the room has no successor until the
 *   reconnect installs one (`colyseusRef.current` is null). A terminal error
 *   in that window still counts: a takeover by another device (4007) shows its
 *   overlay and stops the planned reconnect instead of being swallowed.
 * - Everything else is stale: further events, events of a room another room
 *   replaced, and events after the effect that installed the room was cleaned up.
 *
 * Exported for tests.
 */
export function createRoomLossClaim(
  room: WorldRoom,
  colyseusRef: UseWorldRoomArgs['colyseusRef'],
  isScopeDisposed: () => boolean = () => false,
): (terminal: boolean) => boolean {
  let state: 'live' | 'lost' | 'done' = 'live';
  return (terminal) => {
    if (isScopeDisposed()) {
      state = 'done';
      return false;
    }
    if (state === 'live' && colyseusRef.current === room) {
      state = terminal ? 'done' : 'lost';
      return true;
    }
    if (state === 'lost' && terminal && colyseusRef.current === null) {
      state = 'done';
      return true;
    }
    if (state === 'live') {
      state = 'done';
      logger.debug('[useWorldRoom] Ignoring an event of a superseded world room', { sessionId: room.sessionId });
    }
    return false;
  };
}

function performCleanup(
  scope: EffectScope,
  args: UseWorldRoomArgs,
  reconnectTimerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>,
): void {
  scope.disposed = true;
  try {
    if (args.disposedRef) args.disposedRef.current = true;
  } catch {}
  try {
    args.setConnectionStatus?.({ reconnecting: false });
  } catch {}
  try {
    const room = args.colyseusRef.current;
    type ConnectionInternals = {
      ws?: WebSocket;
      transport?: { ws?: WebSocket };
      _transport?: { ws?: WebSocket };
      isOpen?: boolean;
    };
    const conn = room?.connection as unknown as ConnectionInternals | undefined;
    const wsReadyState = conn?.ws?.readyState ?? conn?.transport?.ws?.readyState ?? conn?._transport?.ws?.readyState;
    const isOpen = conn?.isOpen === true || wsReadyState === 1;
    if (isOpen && room) void room.leave();
  } catch {}
  clearEffectScope(scope);
  if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
}

/**
 * Releases the connect attempt of a cleaned-up effect: a join still in flight
 * is abandoned (it leaves its room once it settles, see performConnect), and
 * the next effect may connect at once instead of waiting for it.
 */
function abandonConnectAttempt(connectionRefs: ConnectionRefs): void {
  connectionRefs.connectAttemptRef.current += 1;
  connectionRefs.connectingRef.current = false;
}

export function useWorldRoom(args: UseWorldRoomArgs) {
  const { apiBase, me, buildParticipantList } = args;

  // Connection state refs
  const reconnectAttemptsRef = React.useRef(0);
  const reconnectTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCloseInfoRef = React.useRef<{ code?: number; reason?: string }>({});
  const connectingRef = React.useRef<boolean>(false);
  const coolDownUntilRef = React.useRef<number>(0);
  // True from the first 'full_state' of the current session; reset to false
  // when the connection drops (see useColyseusConnection.handleLeave/handleError).
  // Serves as a loading gate to avoid the "flash of empty roster" during reconnects.
  const hasReceivedFullStateRef = React.useRef<boolean>(false);
  const terminalOverlayRef = React.useRef<boolean>(false);
  const connectAttemptRef = React.useRef<number>(0);

  const connectionRefs: ConnectionRefs = {
    reconnectAttemptsRef,
    reconnectTimerRef,
    lastCloseInfoRef,
    connectingRef,
    coolDownUntilRef,
    hasReceivedFullStateRef,
    terminalOverlayRef,
    connectAttemptRef,
  };

  // Use connection hook
  const { connect, handleError, handleLeave } = useColyseusConnection(args, connectionRefs);

  React.useEffect(() => {
    if (!me) return;
    const scope: EffectScope = {
      buildListTimer: null,
      buildListRaf: null,
      rosterTimer: null,
      rosterRaf: null,
      heartbeatInterval: null,
      disposed: false,
    };
    try {
      if (args.disposedRef) args.disposedRef.current = false;
    } catch {}

    // Presence (most recently online): local cache scoped to this effect.
    const recentPresenceRef = { current: [] as ApiPresence[] };
    const refreshRosterFromRemotes = createRosterRefresher(args);
    const scheduleBuildParticipantList = makeScheduleBuildParticipantList(scope, buildParticipantList);
    const scheduleRefreshRosterFromRemotes = makeScheduleRefreshRosterFromRemotes(scope, refreshRosterFromRemotes);

    const attemptConnect = async () => {
      // Reconnects are scheduled by connect() itself (single timer owned by
      // performScheduleReconnect), including the terminal give-up state.
      await connect(
        () => scope.disposed,
        (room: WorldRoom) => {
          setupRoomHandlers({
            room,
            scope,
            args,
            connectionRefs,
            recentPresenceRef,
            scheduleBuildParticipantList,
            scheduleRefreshRosterFromRemotes,
            handleError,
            handleLeave,
            attemptConnect,
          });
        },
        () => void attemptConnect(),
      );
    };

    void attemptConnect();

    return () => {
      performCleanup(scope, args, reconnectTimerRef);
      abandonConnectAttempt(connectionRefs);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: apiBase + me?.id gate the Colyseus session correctly; capturing the full callback args or me object would trigger reconnect storms on every auth refresh and kill session isolation
  }, [apiBase, me?.id]);
}
