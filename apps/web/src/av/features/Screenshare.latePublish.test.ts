import { createLocalScreenTracks, LocalVideoTrack, Room, type LocalTrack } from 'livekit-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Screenshare } from './Screenshare';

vi.mock('livekit-client', () => ({
  createLocalScreenTracks: vi.fn(),
  LocalVideoTrack: class {
    kind = 'video';
    source = 'screen_share';
    constructor(readonly mediaStreamTrack: MediaStreamTrack) {}
    stop = vi.fn(() => this.mediaStreamTrack.stop());
  },
  Room: class {
    localParticipant = makeParticipant();
  },
}));

function makeParticipant() {
  const trackPublications = new Map<string, { track: LocalTrack; source: string }>();
  let nextSid = 0;
  return {
    trackPublications,
    publishTrack: vi.fn((track: LocalTrack) => {
      trackPublications.set(String(++nextSid), { track, source: 'screen_share' });
      return Promise.resolve();
    }),
    unpublishTrack: vi.fn((track: LocalTrack) => {
      for (const [sid, publication] of trackPublications) {
        if (publication.track === track) trackPublications.delete(sid);
      }
      return Promise.resolve();
    }),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeTrack() {
  const mediaStreamTrack = Object.assign(new EventTarget(), {
    readyState: 'live',
    enabled: true,
    stop() {
      this.readyState = 'ended';
    },
  });
  const track = new LocalVideoTrack(mediaStreamTrack as MediaStreamTrack);
  return { track, mediaStreamTrack };
}

function setup() {
  const first = makeTrack();
  const second = makeTrack();
  const room = new Room();
  const { trackPublications } = room.localParticipant;
  const publishTrack = vi.mocked(room.localParticipant.publishTrack);
  const unpublishTrack = vi.mocked(room.localParticipant.unpublishTrack);
  let dnd = false;
  const deps = {
    getRoom: () => room,
    isSignalOpen: () => true,
    isDND: () => dnd,
    ensureConnected: async () => {},
    waitForConnected: () => Promise.resolve(true),
  };
  vi.mocked(createLocalScreenTracks).mockResolvedValue([first.track]);
  return {
    first,
    second,
    deps,
    publishTrack,
    unpublishTrack,
    trackPublications,
    enableDnd: () => {
      dnd = true;
    },
  };
}

afterEach(() => vi.resetAllMocks());

describe('Screenshare asynchronous cancellation', () => {
  for (const boundary of ['capture', 'connect', 'connected', 'publish'] as const) {
    for (const cancel of ['stop', 'dnd', 'dispose', ...(boundary === 'capture' ? [] : ['browser-end'])] as const) {
      it(`discards tracks when ${cancel} happens during ${boundary}`, async () => {
        const setupResult = setup();
        const { deps, first, publishTrack, trackPublications } = setupResult;
        const entered = deferred();
        const release = deferred();
        const pause = async () => {
          entered.resolve();
          await release.promise;
        };
        if (boundary === 'capture') {
          vi.mocked(createLocalScreenTracks).mockImplementation(async () => {
            await pause();
            return [first.track];
          });
        } else if (boundary === 'publish') {
          const publish = publishTrack.getMockImplementation()!;
          publishTrack.mockImplementation(async (track) => {
            await pause();
            return publish(track);
          });
        } else {
          deps.isSignalOpen = () => false;
          if (boundary === 'connect') deps.ensureConnected = pause;
          else
            deps.waitForConnected = async () => {
              await pause();
              return true;
            };
        }
        const screen = new Screenshare(deps);
        const started = screen.start();
        await entered.promise;
        if (cancel === 'stop') await screen.stop();
        else if (cancel === 'dispose') screen.dispose();
        else if (cancel === 'browser-end') first.mediaStreamTrack.dispatchEvent(new Event('ended'));
        else setupResult.enableDnd();
        release.resolve();

        expect(await started).toBe(false);
        expect(first.mediaStreamTrack.readyState).toBe('ended');
        expect(trackPublications.size).toBe(0);
        expect(publishTrack).toHaveBeenCalledTimes(boundary === 'publish' ? 1 : 0);
        expect(screen.isSharing).toBe(false);
        expect(screen.isPending).toBe(false);
      });
    }
  }

  it('does not open capture while DND is enabled', async () => {
    const { deps, enableDnd } = setup();
    enableDnd();
    expect(await new Screenshare(deps).start()).toBe(false);
    expect(createLocalScreenTracks).not.toHaveBeenCalled();
  });

  it('does not start a connection when DND turns on during capture', async () => {
    const { deps, first, second, enableDnd, publishTrack } = setup();
    deps.isSignalOpen = () => false;
    const ensureConnected = vi.spyOn(deps, 'ensureConnected');
    const getRoom = vi.spyOn(deps, 'getRoom');
    vi.mocked(createLocalScreenTracks).mockImplementation(() => {
      enableDnd();
      return Promise.resolve([first.track, second.track]);
    });

    expect(await new Screenshare(deps).start()).toBe(false);

    expect(ensureConnected).not.toHaveBeenCalled();
    // Only the initial "already sharing?" probe may look at the room.
    expect(getRoom).toHaveBeenCalledTimes(1);
    expect(publishTrack).not.toHaveBeenCalled();
    expect(first.mediaStreamTrack.readyState).toBe('ended');
    expect(second.mediaStreamTrack.readyState).toBe('ended');
  });

  it('stops every captured track and removes partial publications when publishing fails', async () => {
    const { deps, first, second, publishTrack, trackPublications } = setup();
    vi.mocked(createLocalScreenTracks).mockResolvedValue([first.track, second.track]);
    const publish = publishTrack.getMockImplementation()!;
    publishTrack.mockImplementationOnce(publish).mockRejectedValueOnce(new Error('403 insufficient permissions'));
    const screen = new Screenshare(deps);
    expect(await screen.start()).toBe(false);
    expect(first.mediaStreamTrack.readyState).toBe('ended');
    expect(second.mediaStreamTrack.readyState).toBe('ended');
    expect(trackPublications.size).toBe(0);
    expect(screen.isPending).toBe(false);
  });

  it('disposes an active capture and its publication', async () => {
    const { deps, first, trackPublications } = setup();
    const screen = new Screenshare(deps);
    expect(await screen.start()).toBe(true);
    screen.dispose();
    await vi.waitFor(() => expect(trackPublications.size).toBe(0));
    expect(first.mediaStreamTrack.readyState).toBe('ended');
    expect(screen.desiredSharing).toBe(false);
    expect(await screen.start()).toBe(false);
  });

  it('stops capture even when unpublishing fails', async () => {
    const { deps, first, unpublishTrack } = setup();
    const screen = new Screenshare(deps);
    expect(await screen.start()).toBe(true);
    unpublishTrack.mockRejectedValue(new Error('signal closed'));
    await screen.stop();
    expect(first.mediaStreamTrack.readyState).toBe('ended');
  });
});
