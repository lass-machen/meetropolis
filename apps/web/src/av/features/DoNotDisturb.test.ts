import { describe, expect, it, vi, afterEach } from 'vitest';
import { DoNotDisturb, type DNDDeps } from './DoNotDisturb';
import { AVLogger } from '../AVLogger';
import { TrackManager } from '../core/TrackManager';
import { useAvSettingsStore } from '../../state/avSettings';
import { ParticipantEvent, PublishTrackError, RoomEvent } from 'livekit-client';
import { dndRestoreFixture, managerDndRestoreFixture } from './dndRestoreTestFixture';

// TrackManager builds mic tracks through buildAudioPipeline; stub it so the
// DND + hard-close integration tests below don't depend on WebAudio/worklet
// availability in jsdom.
vi.mock('../audio/buildAudioPipeline', () => ({
  buildAudioPipeline: vi.fn(() => {
    const mst: any = {
      id: 'mst-dnd',
      kind: 'audio',
      enabled: true,
      readyState: 'live',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    return {
      kind: 'audio',
      mediaStreamTrack: mst,
      setEnabled: vi.fn((v: boolean) => {
        mst.enabled = v;
      }),
      stop: vi.fn(),
    };
  }),
}));

/**
 * Wait until the internal `enqueue()` chain has drained.
 *
 * `setEnabled()` schedules side-effects on a Promise chain; simply awaiting
 * `setEnabled()` is not enough because the returned promise resolves as soon
 * as `prepareEnable()` / `prepareDisable()` + `enqueue()` finish, NOT when
 * the side-effects themselves have completed.
 *
 * Yielding the microtask queue a few times is enough to flush the
 * `_op.then(task)` chain in the implementation.
 */
async function flushDndQueue(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('DoNotDisturb', () => {
  it('updates enabled state without blocking on track ops', async () => {
    const pending = new Promise<void>(() => {});
    const dnd = new DoNotDisturb({
      setMicrophoneEnabled: vi.fn(async () => pending),
      setCameraEnabled: vi.fn(async () => pending),
      stopScreenshare: vi.fn(async () => pending),
      isMicrophoneEnabled: () => true,
      isCameraEnabled: () => true,
      muteAllRemote: vi.fn(),
      restoreAllRemote: vi.fn(),
    });

    await dnd.setEnabled(true);

    expect(dnd.enabled).toBe(true);
  });

  describe('disable (DND exit)', () => {
    function permissionWaitFixture(mic = true, cam = false) {
      let resolvePermission: (allowed: boolean) => void = () => {};
      let rejectPermission: (error: Error) => void = () => {};
      const permission = new Promise<boolean>((resolve, reject) => {
        resolvePermission = resolve;
        rejectPermission = reject;
      });
      const deps = {
        setMicrophoneEnabled: vi.fn(async (_enabled: boolean) => {}),
        setCameraEnabled: vi.fn(async (_enabled: boolean) => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => mic,
        isCameraEnabled: () => cam,
        muteAllRemote: vi.fn(),
        restoreAllRemote: vi.fn(),
        waitForPublishPermission: vi.fn((_timeoutMs: number) => permission),
      } satisfies DNDDeps;
      return { dnd: new DoNotDisturb(deps), deps, resolvePermission, rejectPermission };
    }

    async function enterAndExit(dnd: DoNotDisturb) {
      await dnd.setEnabled(true);
      await flushDndQueue();
      await dnd.setEnabled(false);
      await flushDndQueue();
    }

    it.each([
      [true, false],
      [false, true],
      [true, true],
    ])('waits before restoring mic=%s and camera=%s', async (mic, cam) => {
      const { dnd, deps, resolvePermission } = permissionWaitFixture(mic, cam);
      await enterAndExit(dnd);

      expect(deps.waitForPublishPermission.mock.calls.map(([ms]) => ms)).toEqual([5000]);
      expect(deps.restoreAllRemote).toHaveBeenCalledOnce();
      expect(deps.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
      expect(deps.setCameraEnabled).not.toHaveBeenCalledWith(true);

      resolvePermission(true);
      await flushDndQueue();
      expect(deps.setMicrophoneEnabled.mock.calls.filter(([enabled]) => enabled)).toHaveLength(Number(mic));
      expect(deps.setCameraEnabled.mock.calls.filter(([enabled]) => enabled)).toHaveLength(Number(cam));
      dnd.dispose();
    });

    it('does not restore media when DND is re-enabled during the wait', async () => {
      const { dnd, deps, resolvePermission } = permissionWaitFixture(true, true);
      await enterAndExit(dnd);
      await dnd.setEnabled(true);
      resolvePermission(true);
      await flushDndQueue();
      expect(deps.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
      expect(deps.setCameraEnabled).not.toHaveBeenCalledWith(true);
      dnd.dispose();
    });

    it('does not wait when neither microphone nor camera needs restoring', async () => {
      const { dnd, deps, resolvePermission } = permissionWaitFixture(false, false);
      await enterAndExit(dnd);
      expect(deps.waitForPublishPermission).not.toHaveBeenCalled();
      expect(deps.restoreAllRemote).toHaveBeenCalledOnce();
      expect(deps.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
      expect(deps.setCameraEnabled).not.toHaveBeenCalledWith(true);
      resolvePermission(true);
      await flushDndQueue();
      dnd.dispose();
    });

    it('keeps saved media wishes after the permission wait times out', async () => {
      const { dnd, deps, resolvePermission } = permissionWaitFixture(true, true);
      AVLogger.clearEntries();
      await enterAndExit(dnd);
      resolvePermission(false);
      await flushDndQueue();
      expect(AVLogger.getEntries({ level: 'warn', event: 'dnd.publish_permission_wait_timeout' })).toHaveLength(1);
      expect(deps.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
      expect(deps.setCameraEnabled).not.toHaveBeenCalledWith(true);
      expect(dnd.state).toMatchObject({ micBeforeDND: true, camBeforeDND: true });
      dnd.dispose();
    });

    it('logs a failed permission wait and keeps media off', async () => {
      const { dnd, deps, rejectPermission } = permissionWaitFixture(true, true);
      AVLogger.clearEntries();
      await enterAndExit(dnd);
      rejectPermission(new Error('permission wait failed'));
      await flushDndQueue();
      expect(AVLogger.getEntries({ level: 'warn', event: 'dnd.publish_permission_wait.error' })).toEqual([
        expect.objectContaining({ data: { error: 'Error: permission wait failed' } }),
      ]);
      expect(deps.setMicrophoneEnabled).not.toHaveBeenCalledWith(true);
      expect(deps.setCameraEnabled).not.toHaveBeenCalledWith(true);
      dnd.dispose();
    });

    it('calls restoreAllRemote, refreshRemoteAudioElements, and forceResubscribe in the correct order', async () => {
      const order: string[] = [];
      const restoreAllRemote = vi.fn(() => {
        order.push('restoreAllRemote');
      });
      const refreshRemoteAudioElements = vi.fn(() => {
        order.push('refreshRemoteAudioElements');
      });
      const forceResubscribe = vi.fn(() => {
        order.push('forceResubscribe');
      });
      const setMicrophoneEnabled = vi.fn((enabled: boolean): Promise<void> => {
        order.push(`setMicrophoneEnabled:${enabled}`);
        return Promise.resolve();
      });

      const dnd = new DoNotDisturb({
        setMicrophoneEnabled,
        setCameraEnabled: vi.fn(async () => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => true,
        isCameraEnabled: () => false,
        muteAllRemote: vi.fn(),
        restoreAllRemote,
        refreshRemoteAudioElements,
        forceResubscribe,
      });

      // Enable DND first (so disable has something to revert)
      await dnd.setEnabled(true);
      await flushDndQueue();

      // Clear call history from enable phase
      restoreAllRemote.mockClear();
      refreshRemoteAudioElements.mockClear();
      forceResubscribe.mockClear();
      setMicrophoneEnabled.mockClear();
      order.length = 0;

      // Now disable DND (the path under test)
      await dnd.setEnabled(false);
      await flushDndQueue();

      expect(restoreAllRemote).toHaveBeenCalledTimes(1);
      expect(refreshRemoteAudioElements).toHaveBeenCalledTimes(1);
      expect(forceResubscribe).toHaveBeenCalledTimes(1);

      // Order: restoreAllRemote -> refreshRemoteAudioElements -> forceResubscribe
      const restoreIdx = order.indexOf('restoreAllRemote');
      const refreshIdx = order.indexOf('refreshRemoteAudioElements');
      const resubIdx = order.indexOf('forceResubscribe');
      expect(restoreIdx).toBeGreaterThanOrEqual(0);
      expect(refreshIdx).toBeGreaterThan(restoreIdx);
      expect(resubIdx).toBeGreaterThan(refreshIdx);
    });

    it('restores microphone only when micBeforeDND was true', async () => {
      const setMicrophoneEnabled = vi.fn(async () => {});
      const dnd = new DoNotDisturb({
        setMicrophoneEnabled,
        setCameraEnabled: vi.fn(async () => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => true, // mic was ON before DND
        isCameraEnabled: () => false,
        muteAllRemote: vi.fn(),
        restoreAllRemote: vi.fn(),
        refreshRemoteAudioElements: vi.fn(),
        forceResubscribe: vi.fn(),
      });

      await dnd.setEnabled(true);
      await flushDndQueue();
      setMicrophoneEnabled.mockClear();

      await dnd.setEnabled(false);
      await flushDndQueue();

      // Mic was ON, so restore should call setMicrophoneEnabled(true)
      expect(setMicrophoneEnabled).toHaveBeenCalledWith(true);
    });

    it('does NOT restore microphone when micBeforeDND was false', async () => {
      const setMicrophoneEnabled = vi.fn<(enabled: boolean) => Promise<void>>(async () => {});
      const dnd = new DoNotDisturb({
        setMicrophoneEnabled,
        setCameraEnabled: vi.fn(async () => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => false, // mic was OFF before DND
        isCameraEnabled: () => false,
        muteAllRemote: vi.fn(),
        restoreAllRemote: vi.fn(),
        refreshRemoteAudioElements: vi.fn(),
        forceResubscribe: vi.fn(),
      });

      await dnd.setEnabled(true);
      await flushDndQueue();
      setMicrophoneEnabled.mockClear();

      await dnd.setEnabled(false);
      await flushDndQueue();

      // Mic was OFF before DND; disableSideEffects must not re-enable it
      const calls = setMicrophoneEnabled.mock.calls.map((c) => c[0]);
      expect(calls).not.toContain(true);
    });

    it('tolerates missing optional callbacks (backwards compat)', async () => {
      // Construct DND without the new optional callbacks -> must not throw
      const dnd = new DoNotDisturb({
        setMicrophoneEnabled: vi.fn(async () => {}),
        setCameraEnabled: vi.fn(async () => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => true,
        isCameraEnabled: () => false,
        muteAllRemote: vi.fn(),
        restoreAllRemote: vi.fn(),
        // forceResubscribe + refreshRemoteAudioElements intentionally omitted
      });

      await dnd.setEnabled(true);
      await flushDndQueue();
      await expect(dnd.setEnabled(false)).resolves.toBeUndefined();
      await flushDndQueue();

      expect(dnd.enabled).toBe(false);
    });
  });

  describe('pending permission restore', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    async function exit(fixture: ReturnType<typeof dndRestoreFixture>) {
      vi.useFakeTimers();
      await fixture.dnd.setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      await fixture.dnd.setEnabled(false);
      await vi.advanceTimersByTimeAsync(0);
    }

    it('restores microphone and camera on a grant later than five seconds', async () => {
      const f = dndRestoreFixture();
      await exit(f);
      await vi.advanceTimersByTimeAsync(6000);
      expect(f.media).toEqual({ microphone: false, camera: false });
      f.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media).toEqual({ microphone: true, camera: true });
      expect(f.mic.mock.calls.filter(([enabled]) => enabled)).toHaveLength(1);
      expect(f.cam.mock.calls.filter(([enabled]) => enabled)).toHaveLength(1);
      f.dnd.dispose();
    });

    it('discards the pending restore when DND is enabled again', async () => {
      const f = dndRestoreFixture();
      await exit(f);
      await vi.advanceTimersByTimeAsync(6000);
      await f.dnd.setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      f.grant();
      await f.dnd.setEnabled(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media).toEqual({ microphone: false, camera: false });
      f.dnd.dispose();
    });

    it.each([
      ['microphone', false],
      ['camera', false],
      ['microphone', true],
      ['camera', true],
    ] as const)('honors a manual %s=%s before the grant', async (kind, enabled) => {
      const f = dndRestoreFixture();
      await exit(f);
      if (kind === 'microphone') await f.publishing.setMicrophoneEnabled(enabled);
      else await f.publishing.setCameraEnabled(enabled);
      f.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media[kind]).toBe(enabled);
      const calls = kind === 'microphone' ? f.mic.mock.calls : f.cam.mock.calls;
      expect(calls.filter(([value]) => value)).toHaveLength(Number(enabled));
      expect(f.media[kind === 'microphone' ? 'camera' : 'microphone']).toBe(true);
      f.dnd.dispose();
    });

    it('retries a 403 once per subsequent permission grant', async () => {
      const f = dndRestoreFixture();
      await exit(f);
      f.mic.mockRejectedValueOnce(new PublishTrackError('insufficient permissions', 403));
      f.cam.mockRejectedValueOnce(new PublishTrackError('insufficient permissions', 403));
      f.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media).toEqual({ microphone: false, camera: false });
      await vi.advanceTimersByTimeAsync(10000);
      expect(f.mic.mock.calls.filter(([enabled]) => enabled)).toHaveLength(1);
      f.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media).toEqual({ microphone: true, camera: true });
      expect(f.mic.mock.calls.filter(([enabled]) => enabled)).toHaveLength(2);
      expect(f.cam.mock.calls.filter(([enabled]) => enabled)).toHaveLength(2);
      f.dnd.dispose();
    });

    it.each([0, 6000])('removes listeners and timers on dispose after %s ms', async (elapsed) => {
      const f = dndRestoreFixture();
      const baseline = f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
      const roomBaseline = f.room.listenerCount(RoomEvent.Disconnected);
      await exit(f);
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged)).toBe(
        baseline + 1 + Number(elapsed === 0),
      );
      f.dnd.dispose();
      expect(f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged)).toBe(baseline);
      expect(f.room.listenerCount(RoomEvent.Disconnected)).toBe(roomBaseline);
      expect(vi.getTimerCount()).toBe(0);
      f.grant();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.media).toEqual({ microphone: false, camera: false });
    });

    it.each(['disconnect', 'replace'] as const)('discards pending media after room %s', async (action) => {
      const f = dndRestoreFixture();
      await exit(f);
      if (action === 'disconnect') f.room.emit(RoomEvent.Disconnected);
      else f.replaceRoom();
      f.grant();
      await vi.advanceTimersByTimeAsync(6000);
      expect(f.media).toEqual({ microphone: false, camera: false });
      f.dnd.dispose();
    });

    it.each(['leave', 'dispose'] as const)(
      'cancels restore immediately on manager %s during a slow leave',
      async (action) => {
        const f = managerDndRestoreFixture();
        const baseline = f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged);
        await exit(f);
        await vi.advanceTimersByTimeAsync(6000);
        try {
          expect(f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged)).toBe(
            baseline + 1,
          );
          if (action === 'leave') void f.manager.leave();
          else f.manager.dispose();
          expect(f.room.localParticipant.listenerCount(ParticipantEvent.ParticipantPermissionsChanged)).toBe(baseline);
          f.grant();
          await vi.advanceTimersByTimeAsync(0);
          expect(f.media).toEqual({ microphone: false, camera: false });
        } finally {
          f.releaseLeave();
          await vi.advanceTimersByTimeAsync(0);
          f.manager.dispose();
          f.releaseLeave();
          await vi.advanceTimersByTimeAsync(6000);
        }
      },
    );

    it('does not restore media saved in the previous room after the manager switches rooms', async () => {
      vi.useFakeTimers();
      const f = managerDndRestoreFixture();
      await f.manager.setDoNotDisturb(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.dnd.state).toMatchObject({ micBeforeDND: true, camBeforeDND: true });

      // The manager has to drop the saved intent: by the time DND ends, the
      // restore is bound to the new room and no longer sees that it changed.
      f.manager.current = f.replaceRoom();
      await f.manager.setDoNotDisturb(false);
      await vi.advanceTimersByTimeAsync(0);

      expect(f.media).toEqual({ microphone: false, camera: false });
      expect(f.mic).not.toHaveBeenCalledWith(true);
      expect(f.cam).not.toHaveBeenCalledWith(true);
      expect(f.dnd.state).toMatchObject({ micBeforeDND: false, camBeforeDND: false });
      f.manager.dispose();
      f.releaseLeave();
      await vi.advanceTimersByTimeAsync(6000);
    });
  });

  describe('stopMicOnMute integration (real TrackManager)', () => {
    function makeRoom() {
      const localParticipant = {
        trackPublications: new Map<string, any>(),
        publishTrack: vi.fn((t: any, opts?: any) => {
          localParticipant.trackPublications.set('mic', {
            track: t,
            kind: 'audio',
            source: opts?.source ?? 'microphone',
            muted: false,
          });
        }),
        unpublishTrack: vi.fn((t: any) => {
          for (const [k, pub] of localParticipant.trackPublications.entries()) {
            if (pub?.track === t) localParticipant.trackPublications.delete(k);
          }
        }),
      };
      return { localParticipant } as any;
    }

    function makeDnd(tm: TrackManager) {
      return new DoNotDisturb({
        setMicrophoneEnabled: (enabled) => tm.setMicrophoneEnabled(enabled),
        setCameraEnabled: vi.fn(async () => {}),
        stopScreenshare: vi.fn(async () => {}),
        isMicrophoneEnabled: () => tm.isMicrophoneEnabled,
        isCameraEnabled: () => false,
        muteAllRemote: vi.fn(),
        restoreAllRemote: vi.fn(),
      });
    }

    afterEach(() => {
      useAvSettingsStore.getState().reset();
    });

    it('with stopMicOnMute=true (default), DND-enable soft-mutes instantly and preserves the publication', async () => {
      const room = makeRoom();
      const tm = new TrackManager({
        isDND: () => false,
        getRoom: () => room,
        isSignalOpen: () => true,
        onTrackPublished: vi.fn(),
        onAllTracksUnpublished: vi.fn(),
        ensureConnected: vi.fn(async () => {}),
      });

      await tm.setMicrophoneEnabled(true);
      const firstTrack = room.localParticipant.trackPublications.get('mic')?.track;
      expect(firstTrack).toBeTruthy();

      const dnd = makeDnd(tm);
      await dnd.setEnabled(true);
      await flushDndQueue();

      // Hybrid mute: DND mutes instantly via soft-mute — the publication (and
      // its zone allow-list) survives, the capture is only released later by the
      // grace timer (covered in TrackManager.hybridMute.test.ts). The track is
      // silenced immediately regardless.
      expect(room.localParticipant.unpublishTrack).not.toHaveBeenCalled();
      expect(room.localParticipant.trackPublications.has('mic')).toBe(true);
      expect(firstTrack.mediaStreamTrack.enabled).toBe(false);
    });

    it('with stopMicOnMute=true (default), DND-disable within the grace window soft-unmutes the same track', async () => {
      const room = makeRoom();
      const tm = new TrackManager({
        isDND: () => false,
        getRoom: () => room,
        isSignalOpen: () => true,
        onTrackPublished: vi.fn(),
        onAllTracksUnpublished: vi.fn(),
        ensureConnected: vi.fn(async () => {}),
      });

      await tm.setMicrophoneEnabled(true);
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
      const track = room.localParticipant.trackPublications.get('mic')?.track;

      const dnd = makeDnd(tm);
      await dnd.setEnabled(true);
      await flushDndQueue();

      await dnd.setEnabled(false);
      await flushDndQueue();

      // Restore before the grace release fired: a soft-unmute of the surviving
      // track, no fresh publish, audible again.
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
      expect(room.localParticipant.trackPublications.get('mic')?.track).toBe(track);
      expect(track.mediaStreamTrack.enabled).toBe(true);
    });

    it('with stopMicOnMute=false, DND-enable soft-mutes and DND-disable soft-unmutes (no republish)', async () => {
      useAvSettingsStore.getState().setSetting('stopMicOnMute', false);

      const room = makeRoom();
      const tm = new TrackManager({
        isDND: () => false,
        getRoom: () => room,
        isSignalOpen: () => true,
        onTrackPublished: vi.fn(),
        onAllTracksUnpublished: vi.fn(),
        ensureConnected: vi.fn(async () => {}),
      });

      await tm.setMicrophoneEnabled(true);
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);

      const dnd = makeDnd(tm);
      await dnd.setEnabled(true);
      await flushDndQueue();

      expect(room.localParticipant.unpublishTrack).not.toHaveBeenCalled();
      expect(room.localParticipant.trackPublications.has('mic')).toBe(true);

      await dnd.setEnabled(false);
      await flushDndQueue();

      // Soft-unmute path: still just the one original publish.
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    });
  });
});
