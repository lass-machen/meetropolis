// A track that finishes publishing after a timeout is never adopted by the UI.
// It must not stay live in the room: DND and mute cannot reach an untracked
// microphone or camera, leaving the user with a hot mic or an active camera.
import { Room } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishCamera } from './cameraPublishing';
import { publishMicrophone } from './microphonePublishing';
import type { LocalTrackState, TrackKind } from './types';

const late = vi.hoisted(() => ({
  audio: undefined as ReturnType<typeof makeTrack> | undefined,
  video: undefined as ReturnType<typeof makeTrack> | undefined,
  extra: undefined as ReturnType<typeof makeTrack> | undefined,
  captureDelayMs: 15_000,
}));

vi.mock('../audio/buildAudioPipeline', () => ({
  buildAudioPipeline: () => new Promise((resolve) => setTimeout(() => resolve(late.audio), 15_000)),
}));

vi.mock('livekit-client', () => ({
  Room: class {
    localParticipant = makeFakeParticipant();
  },
  createLocalTracks: () =>
    new Promise((resolve) =>
      setTimeout(() => resolve([late.video, ...(late.extra ? [late.extra] : [])]), late.captureDelayMs),
    ),
}));

function makeTrack(kind: TrackKind) {
  const mediaStreamTrack = { readyState: 'live', enabled: true, kind };
  const stop = vi.fn(() => {
    mediaStreamTrack.readyState = 'ended';
  });
  return { kind, mediaStreamTrack, stop };
}

function makeFakeParticipant() {
  type FakeTrack = ReturnType<typeof makeTrack>;
  const trackPublications = new Map<string, { track: FakeTrack; source: string; kind: TrackKind }>();
  let nextSid = 0;
  return {
    trackPublications,
    publishTrack: vi.fn((track: FakeTrack, options?: { source?: string }) => {
      const { kind } = track;
      const source = options?.source ?? (kind === 'video' ? 'camera' : 'microphone');
      trackPublications.set(String(++nextSid), { track, source, kind });
      return Promise.resolve();
    }),
    unpublishTrack: vi.fn((track: FakeTrack) => {
      for (const [sid, publication] of trackPublications) {
        if (publication.track === track) trackPublications.delete(sid);
      }
      return Promise.resolve();
    }),
  };
}

function makePublishParams({ publishRejects = false } = {}) {
  const room = new Room();
  if (publishRejects) {
    vi.mocked(room.localParticipant.publishTrack).mockRejectedValueOnce(new Error('publish failed'));
  }
  const state: LocalTrackState = {
    desired: true,
    published: false,
    pending: false,
    track: null,
    preferredDeviceId: undefined,
  };
  return { room, state, watchTrackEnded: vi.fn(), onTrackPublished: vi.fn(), onTrackEndedByBrowser: vi.fn() };
}

async function advancePastTimeout(publish: Promise<void>, state: LocalTrackState) {
  await Promise.all([expect(publish).rejects.toThrow('publish_timeout'), vi.advanceTimersByTimeAsync(10_001)]);
  expect(state.track).toBeNull();
  await vi.advanceTimersByTimeAsync(5_000);
}

function findLiveEnabledPublications(room: Room) {
  return Array.from(room.localParticipant.trackPublications.values()).filter(({ track }) => {
    const mediaStreamTrack = track?.mediaStreamTrack;
    return mediaStreamTrack?.readyState === 'live' && mediaStreamTrack.enabled;
  });
}

describe('late track publishing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_MIC_PUBLISH_TIMEOUT_MS', undefined);
    vi.stubEnv('VITE_CAM_PUBLISH_TIMEOUT_MS', undefined);
    late.audio = makeTrack('audio');
    late.video = makeTrack('video');
    late.extra = undefined;
    late.captureDelayMs = 15_000;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each(['microphone', 'camera'] as const)('stops late %s capture even when unpublishing rejects', async (kind) => {
    const params = makePublishParams();
    vi.mocked(params.room.localParticipant.unpublishTrack).mockRejectedValue(new Error('signal closed'));
    await advancePastTimeout(kind === 'camera' ? publishCamera(params) : publishMicrophone(params), params.state);
    const track = kind === 'camera' ? late.video : late.audio;
    expect(track?.mediaStreamTrack.readyState).toBe('ended');
    expect(track?.mediaStreamTrack.enabled).toBe(false);
    expect(params.state.track).toBeNull();
  });

  it.each([0, 15_000])('stops all built camera tracks on publish failure (capture delay %s)', async (delay) => {
    late.captureDelayMs = delay;
    late.extra = makeTrack('audio');
    const params = makePublishParams({ publishRejects: true });
    const publish = publishCamera(params);
    if (delay === 0) {
      await Promise.all([expect(publish).rejects.toThrow('publish failed'), vi.advanceTimersByTimeAsync(1)]);
    } else {
      await advancePastTimeout(publish, params.state);
    }
    expect(late.video?.mediaStreamTrack.readyState).toBe('ended');
    expect(late.extra.mediaStreamTrack.readyState).toBe('ended');
    expect(params.state.track).toBeNull();
    expect(params.state.published).toBe(false);
  });

  it('discards a microphone that publishes after the timeout', async () => {
    const params = makePublishParams();
    await advancePastTimeout(publishMicrophone(params), params.state);

    expect(findLiveEnabledPublications(params.room)).toEqual([]);
    expect(late.audio?.mediaStreamTrack.enabled).toBe(false);
    expect(params.room.localParticipant.unpublishTrack).toHaveBeenCalledWith(late.audio);
    expect(late.audio?.stop).toHaveBeenCalled();
    expect(params.state.track).toBeNull();
    expect(params.state.published).toBe(false);
  });

  it('stops microphone capture when publishing rejects after the timeout', async () => {
    const params = makePublishParams({ publishRejects: true });
    await advancePastTimeout(publishMicrophone(params), params.state);

    expect(late.audio?.stop).toHaveBeenCalled();
  });

  it('discards a camera that publishes after the timeout', async () => {
    const params = makePublishParams();
    await advancePastTimeout(publishCamera(params), params.state);

    expect(findLiveEnabledPublications(params.room)).toEqual([]);
    expect(late.video?.mediaStreamTrack.enabled).toBe(false);
    expect(params.room.localParticipant.unpublishTrack).toHaveBeenCalledWith(late.video);
    expect(late.video?.stop).toHaveBeenCalled();
    expect(params.state.track).toBeNull();
    expect(params.state.published).toBe(false);
  });
});
