import { Room } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackManager } from './TrackManager';

vi.mock('../audio/buildAudioPipeline', () => ({
  buildAudioPipeline: () => ({
    kind: 'audio',
    mediaStreamTrack: {
      id: 'mic',
      readyState: 'live',
      enabled: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    stop: vi.fn(),
  }),
}));

vi.mock('livekit-client', () => ({
  Room: class {
    localParticipant = {
      trackPublications: new Map(),
      publishTrack: vi.fn().mockResolvedValue(undefined),
    };
  },
}));

function makeManagerWithStalledPublish() {
  const room = new Room();
  const publishTrack = vi.mocked(room.localParticipant.publishTrack);
  publishTrack.mockReturnValueOnce(new Promise(() => {}));
  const manager = new TrackManager({
    isDND: () => false,
    getRoom: () => room,
    isSignalOpen: () => true,
    onTrackPublished: vi.fn(),
    onAllTracksUnpublished: vi.fn(),
    ensureConnected: vi.fn().mockResolvedValue(undefined),
  });
  return { manager, publishTrack };
}

describe('TrackManager failed microphone enable', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_MIC_PUBLISH_TIMEOUT_MS', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('does not publish on device change after enabling times out', async () => {
    const { manager, publishTrack } = makeManagerWithStalledPublish();

    const failed = expect(manager.setMicrophoneEnabled(true)).rejects.toThrow('publish_timeout');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;

    manager.notifyDeviceChange();
    await vi.advanceTimersByTimeAsync(0);

    expect(publishTrack).toHaveBeenCalledTimes(1);
    expect(manager.state.microphone).toMatchObject({ desired: false, pending: false });
  });

  it('preserves a newer enable request when the in-flight enable times out', async () => {
    const { manager, publishTrack } = makeManagerWithStalledPublish();

    const failed = expect(manager.setMicrophoneEnabled(true)).rejects.toThrow('publish_timeout');
    await vi.advanceTimersByTimeAsync(0);
    expect(publishTrack).toHaveBeenCalledTimes(1);

    const newerEnable = manager.setMicrophoneEnabled(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    await newerEnable;

    expect(publishTrack).toHaveBeenCalledTimes(2);
    expect(manager.state.microphone).toMatchObject({ desired: true, published: true });
  });
});
