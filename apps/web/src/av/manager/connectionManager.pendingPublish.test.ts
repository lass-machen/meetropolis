import { describe, it, expect, vi } from 'vitest';
import { ConnectionManager, type ConnectionManagerDeps } from './connectionManager';
import { joinLivekitRoom } from '../../lib/livekit';

vi.mock('../../lib/livekit', () => {
  return {
    joinLivekitRoom: vi.fn(),
  };
});

function makeFakeRoom() {
  return {
    on: vi.fn(),
    off: vi.fn(),
    disconnect: vi.fn().mockResolvedValue(undefined),
    localParticipant: {
      setTrackSubscriptionPermissions: vi.fn(),
    },
  };
}

function makeDeps(overrides: Partial<ConnectionManagerDeps> = {}): ConnectionManagerDeps {
  return {
    stateMachine: {
      room: null,
      state: 'idle',
      isConnected: false,
      pageLeaving: false,
      setRoom: vi.fn(),
      dispatch: vi.fn(),
      resetReconnect: vi.fn(),
      scheduleReconnect: vi.fn(),
      cancelReconnect: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      dispose: vi.fn(),
    },
    trackManager: {
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      setMicrophoneEnabled: vi.fn().mockResolvedValue(undefined),
      setCameraEnabled: vi.fn().mockResolvedValue(undefined),
      useMicrophoneDevice: vi.fn().mockResolvedValue(undefined),
      useCameraDevice: vi.fn().mockResolvedValue(undefined),
      republishMicrophone: vi.fn().mockResolvedValue(undefined),
      applyStopMicOnMute: vi.fn(),
      saveState: vi.fn(() => ({ mic: false, cam: false })),
      publishPendingTracks: vi.fn().mockResolvedValue(undefined),
      stopAllTracks: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    },
    subscriptionManager: {
      start: vi.fn(),
      stop: vi.fn(),
      forceApply: vi.fn(),
      ensureAudioSubscriptions: vi.fn(),
      setActiveSpeakers: vi.fn(),
      setParticipantVolume: vi.fn(),
      muteAllRemote: vi.fn(),
      restoreAllRemote: vi.fn(),
      dispose: vi.fn(),
    },
    dnd: {
      enabled: false,
      setEnabled: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    },
    screenshare: {
      isSharing: false,
      desiredSharing: false,
      start: vi.fn().mockResolvedValue(true),
      stop: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    },
    signalMonitor: { setRoom: vi.fn() },
    zonePermissions: { applyBaseline: vi.fn() },
    ...overrides,
  };
}

function makeManager(deps: ConnectionManagerDeps) {
  return new ConnectionManager(
    {
      baseUrl: 'http://localhost:2568',
      identity: 'me',
      displayName: 'Me',
      useVideo: true,
      connectionTimeoutMs: 25000,
      signalPingIntervalMs: 5000,
      signalPingTimeoutMs: 3000,
      maxReconnectAttempts: 10,
      reconnectBaseDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      maxVideoSubscriptions: 6,
      videoRetentionMs: 8000,
    },
    deps,
  );
}

describe('ConnectionManager pending publish failures', () => {
  it('switchTo resolves when publishPendingTracks rejects and does not dispatch ERROR', async () => {
    const room = makeFakeRoom();
    vi.mocked(joinLivekitRoom).mockResolvedValue(room as never);

    const dispatch = vi.fn();
    const publishPendingTracks = vi.fn().mockRejectedValue(new Error('Camera permission denied'));

    const deps = makeDeps({
      stateMachine: {
        room: null,
        state: 'idle',
        isConnected: false,
        pageLeaving: false,
        setRoom: vi.fn(),
        dispatch,
        resetReconnect: vi.fn(),
        scheduleReconnect: vi.fn(),
        cancelReconnect: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        dispose: vi.fn(),
      },
      trackManager: {
        isMicrophoneEnabled: false,
        isCameraEnabled: false,
        setMicrophoneEnabled: vi.fn().mockResolvedValue(undefined),
        setCameraEnabled: vi.fn().mockResolvedValue(undefined),
        useMicrophoneDevice: vi.fn().mockResolvedValue(undefined),
        useCameraDevice: vi.fn().mockResolvedValue(undefined),
        republishMicrophone: vi.fn().mockResolvedValue(undefined),
        applyStopMicOnMute: vi.fn(),
        saveState: vi.fn(() => ({ mic: false, cam: false })),
        publishPendingTracks,
        stopAllTracks: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
      },
    });

    const manager = new ConnectionManager(
      {
        baseUrl: 'http://localhost:2568',
        identity: 'me',
        displayName: 'Me',
        useVideo: true,
        connectionTimeoutMs: 25000,
        signalPingIntervalMs: 5000,
        signalPingTimeoutMs: 3000,
        maxReconnectAttempts: 10,
        reconnectBaseDelayMs: 1000,
        reconnectMaxDelayMs: 30000,
        maxVideoSubscriptions: 6,
        videoRetentionMs: 8000,
      },
      deps,
    );

    await expect(manager.switchTo('world')).resolves.toBeUndefined();
    expect(publishPendingTracks).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ERROR' }));
  });
});

describe('ConnectionManager screenshare reconnect', () => {
  it.each([true, false])('restores a desired screenshare only outside DND (DND=%s)', async (dnd) => {
    const handlers = new Map<string, () => void>();
    const room = makeFakeRoom();
    room.on.mockImplementation((event: string, handler: () => void) => {
      handlers.set(event, handler);
    });
    vi.mocked(joinLivekitRoom).mockResolvedValue(room as never);
    const deps = makeDeps();
    deps.dnd = { ...deps.dnd, enabled: dnd };
    deps.screenshare = { ...deps.screenshare, desiredSharing: true };
    const manager = makeManager(deps);
    await manager.switchTo('world');
    const reconnected = handlers.get('reconnected');
    expect(reconnected).toBeDefined();
    reconnected?.();
    expect(deps.screenshare.start).toHaveBeenCalledTimes(dnd ? 0 : 1);
    manager.dispose();
  });
});
