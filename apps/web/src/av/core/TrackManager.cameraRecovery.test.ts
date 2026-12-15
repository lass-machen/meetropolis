import { createLocalTracks, LocalVideoTrack, Room } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackManager } from './TrackManager';

vi.mock('livekit-client', () => ({
  createLocalTracks: vi.fn(),
  LocalVideoTrack: class {
    kind = 'video';
    constructor(readonly mediaStreamTrack: MediaStreamTrack) {}
    stop = vi.fn(() => this.mediaStreamTrack.stop());
  },
  Room: class {
    localParticipant = makeParticipant();
  },
}));

function makeParticipant() {
  const trackPublications = new Map<string, { track: LocalVideoTrack; kind: string; source: string }>();
  return {
    trackPublications,
    publishTrack: (track: LocalVideoTrack) => {
      trackPublications.set(track.mediaStreamTrack.id, { track, source: 'camera', kind: 'video' });
      return Promise.resolve();
    },
    unpublishTrack: (track: LocalVideoTrack) => {
      trackPublications.delete(track.mediaStreamTrack.id);
      return Promise.resolve();
    },
  };
}

function makeTrack(id: string) {
  const mediaStreamTrack = Object.assign(new EventTarget(), {
    id,
    kind: 'video',
    readyState: 'live',
    enabled: true,
  });
  Object.assign(mediaStreamTrack, {
    stop: () => {
      mediaStreamTrack.readyState = 'ended';
    },
  });
  const track = new LocalVideoTrack(mediaStreamTrack as MediaStreamTrack);
  return { track, mediaStreamTrack };
}

async function setup() {
  const first = makeTrack('first');
  const second = makeTrack('second');
  vi.mocked(createLocalTracks).mockResolvedValueOnce([first.track]).mockResolvedValue([second.track]);
  const room = new Room();
  const { trackPublications } = room.localParticipant;
  let dnd = false;
  const deps = {
    getRoom: () => room,
    isSignalOpen: () => true,
    isDND: () => dnd,
    ensureConnected: async () => {},
    onTrackPublished: () => {},
    onAllTracksUnpublished: () => {},
  };
  const manager = new TrackManager(deps);
  await manager.setCameraEnabled(true);
  first.mediaStreamTrack.readyState = 'ended';
  first.mediaStreamTrack.dispatchEvent(new Event('ended'));
  return {
    manager,
    second,
    enableDnd: () => {
      dnd = true;
    },
    trackPublications,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('camera ended recovery', () => {
  it('recovers a wanted camera after the recovery delay', async () => {
    const { manager, second } = await setup();
    await vi.advanceTimersByTimeAsync(199);
    expect(manager.state.camera.track).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(manager.state.camera.track).toBe(second.track);
    await manager.stopAllTracks();
  });

  it('cancels recovery when the user turns the camera off', async () => {
    const { manager } = await setup();
    await manager.setCameraEnabled(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.state.camera.desired).toBe(false);
    expect(manager.state.camera.track).toBeNull();
    expect(createLocalTracks).toHaveBeenCalledTimes(1);
  });

  it('does not recover while DND is on before camera-disable side effects finish', async () => {
    const { manager, enableDnd } = await setup();
    enableDnd();
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.state.camera.track).toBeNull();
    expect(createLocalTracks).toHaveBeenCalledTimes(1);
  });

  it('ignores a recovery callback already queued when the user turns the camera off', async () => {
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const { manager } = await setup();
    const recovery = scheduled.mock.calls.find((call) => call[1] === 200)?.[0];
    expect(typeof recovery).toBe('function');
    await manager.setCameraEnabled(false);
    // A task already dispatched by the browser may run despite clearTimeout.
    if (typeof recovery === 'function') recovery();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.state.camera.desired).toBe(false);
    expect(manager.state.camera.track).toBeNull();
    expect(createLocalTracks).toHaveBeenCalledTimes(1);
    scheduled.mockRestore();
  });

  it('cancels recovery when leaving the room', async () => {
    const { manager } = await setup();
    await manager.stopAllTracks();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(manager.state.camera.desired).toBe(false);
    expect(createLocalTracks).toHaveBeenCalledTimes(1);
  });

  it('cancels recovery on dispose', async () => {
    const { manager } = await setup();
    manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(createLocalTracks).toHaveBeenCalledTimes(1);
  });
});
