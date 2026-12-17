import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from 'livekit-client';
import { AVManager } from './avManager';

type Publication = { track: FakeTrack; kind: string; source: string };
type FakeTrack = { kind: string; mediaStreamTrack: EventTarget & { readyState: string } };

const captured = vi.hoisted(() => ({
  audio: [] as EventTarget[],
  video: [] as EventTarget[],
  published: [] as string[],
}));

const makeTrack = vi.hoisted(() => (kind: 'audio' | 'video') => {
  const mediaStreamTrack = Object.assign(new EventTarget(), {
    id: `${kind}-${captured[kind].length}`,
    kind,
    readyState: 'live',
    enabled: true,
  });
  captured[kind].push(mediaStreamTrack);
  return { kind, mediaStreamTrack, setEnabled: () => {}, stop: () => {} };
});

// Real enums, so code that subscribes to participant or room events keeps working.
vi.mock('livekit-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('livekit-client')>()),
  createLocalTracks: vi.fn(() => Promise.resolve([makeTrack('video')])),
  LocalVideoTrack: class {},
  Room: class {
    localParticipant = makeParticipant();
    disconnect = () => Promise.resolve();
    on = () => this;
    off = () => this;
  },
}));

vi.mock('./audio/buildAudioPipeline', () => ({
  buildAudioPipeline: vi.fn(() => Promise.resolve(makeTrack('audio'))),
}));

function makeParticipant() {
  const trackPublications = new Map<string, Publication>();
  return {
    trackPublications,
    on: vi.fn(),
    off: vi.fn(),
    publishTrack: vi.fn((track: FakeTrack) => {
      const source = track.kind === 'audio' ? 'microphone' : 'camera';
      trackPublications.set(source, { track, kind: track.kind, source });
      captured.published.push(track.kind);
      return Promise.resolve();
    }),
    unpublishTrack: vi.fn(() => Promise.resolve()),
    setTrackSubscriptionPermissions: vi.fn(),
  };
}

function setup() {
  const manager = new AVManager({ baseUrl: 'http://localhost:2568', identity: 'me', useVideo: true });
  const room = new Room();
  manager.current = room;
  const publishTrack = vi.mocked(room.localParticipant.publishTrack);
  return { manager, publishTrack };
}

function endByBrowser(track: EventTarget | undefined) {
  if (!track) throw new Error('no captured track');
  Object.assign(track, { readyState: 'ended' });
  track.dispatchEvent(new Event('ended'));
}

beforeEach(() => {
  vi.useFakeTimers();
  captured.audio.length = 0;
  captured.video.length = 0;
  captured.published.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('AVManager DND cancels ended-track recovery', () => {
  it('drops the pending camera recovery even when DND ends before the camera was disabled', async () => {
    const { manager, publishTrack } = setup();
    await manager.setCameraEnabled(true);
    // A microphone publish that never settles keeps the mic queue busy, so DND
    // cannot reach its camera-disable step before it is switched off again.
    publishTrack.mockImplementationOnce(() => new Promise<never>(() => {}));
    void manager.setMicrophoneEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    endByBrowser(captured.video[0]);

    await manager.setDoNotDisturb(true);
    await vi.advanceTimersByTimeAsync(50);
    await manager.setDoNotDisturb(false);
    await vi.advanceTimersByTimeAsync(200);

    expect(captured.published.filter((kind) => kind === 'video')).toHaveLength(1);
  });

  it('drops the pending microphone republish even when DND ends before the mic was disabled', async () => {
    const { manager } = setup();
    await manager.setMicrophoneEnabled(true);
    endByBrowser(captured.audio[0]);

    // Toggled back off before the asynchronous DND side effects could start.
    void manager.setDoNotDisturb(true);
    void manager.setDoNotDisturb(false);
    await vi.advanceTimersByTimeAsync(300);

    expect(captured.published).toEqual(['audio']);
  });
});
