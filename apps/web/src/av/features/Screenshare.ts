/**
 * Screenshare Feature Module
 *
 * Handles screen sharing logic including:
 * - Web browser screenshare via getDisplayMedia
 * - Electron app screenshare via custom picker
 * - Auto-stop when user ends share via browser UI
 */

import type { Room, LocalTrack, LocalVideoTrack as LocalVideoTrackType, Track as TrackNs } from 'livekit-client';
import type { Disposable } from '../core/types';
import { AVLogger } from '../AVLogger';
import { listPublications, readPubSource, type TrackLike } from '../../types/livekit';

interface DesktopBridge {
  pickDisplaySource?: (opts: { types: string[] }) => Promise<{ id?: string } | null>;
  beginActivityAssertion?: (reason: string) => Promise<unknown>;
  endActivityAssertion?: () => Promise<unknown>;
}

interface ChromeMediaConstraints {
  mandatory: {
    chromeMediaSource: 'desktop';
    chromeMediaSourceId: string;
    maxFrameRate?: number;
  };
}

export interface ScreenshareDeps {
  getRoom: () => Room | null;
  isSignalOpen: () => boolean;
  isDND: () => boolean;
  ensureConnected: () => Promise<void>;
  waitForConnected: (timeoutMs?: number) => Promise<boolean>;
}

export class Screenshare implements Disposable {
  private _isSharing = false;
  private _isPending = false;
  private _desiredSharing = false;
  private _tracks: LocalTrack[] = [];
  private _trackEndedCleanups: Array<() => void> = [];
  private _disposed = false;

  constructor(private readonly deps: ScreenshareDeps) {}

  // ============================================================================
  // Public API
  // ============================================================================

  get isSharing(): boolean {
    return this._isSharing;
  }

  get isPending(): boolean {
    return this._isPending;
  }

  get desiredSharing(): boolean {
    return this._desiredSharing;
  }

  /**
   * Start screen sharing
   * Returns true if sharing started successfully
   */
  async start(): Promise<boolean> {
    if (this._disposed || this.deps.isDND() || this._isPending) return false;
    if (this._isSharing) return true;
    if (this.checkIsSharing()) {
      this._isSharing = true;
      return true;
    }

    this._desiredSharing = true;
    this._isPending = true;
    let tracks: LocalTrack[] = [];
    let room: Room | null = null;
    let started = false;
    AVLogger.info('screenshare.start');

    try {
      tracks = await this.captureTracks();
      if (!this.canShare() || tracks.length === 0) return false;
      for (const track of tracks) this.watchTrackEnded(track);

      room = await this.connectedRoom();
      if (!room || !this.canShare()) return false;

      for (const track of tracks) {
        if (!this.canShare()) return false;
        await room.localParticipant.publishTrack(track);
        if (!this.canShare()) return false;
        try {
          const mst = (track as TrackLike).mediaStreamTrack;
          if (mst && 'contentHint' in mst) mst.contentHint = 'detail';
        } catch (error) {
          AVLogger.debug('screenshare.content_hint.error', { error: String(error) });
        }
      }

      this._tracks = tracks;
      this._isSharing = true;
      started = true;
      void this._beginAppNapPrevention();
      AVLogger.info('screenshare.started');
      return true;
    } catch (error) {
      AVLogger.error('screenshare.start.error', { error: String(error) });
      return false;
    } finally {
      if (!started) {
        this._cleanupTrackEndedHandlers();
        this.cleanupTracks(tracks);
        await this.discardPublications(room, tracks);
      }
      this._isPending = false;
    }
  }

  private canShare(): boolean {
    return !this._disposed && this._desiredSharing && !this.deps.isDND();
  }

  private async connectedRoom(): Promise<Room | null> {
    const room = this.deps.getRoom();
    if (room && this.deps.isSignalOpen()) return room;

    await this.deps.ensureConnected();
    if (!this.canShare()) return null;
    const connected = await this.deps.waitForConnected(20000);
    if (!this.canShare() || !connected) return null;
    return this.deps.getRoom();
  }

  private async discardPublications(room: Room | null, tracks: LocalTrack[]): Promise<void> {
    if (!room) return;
    for (const track of tracks) {
      try {
        await room.localParticipant.unpublishTrack(track);
      } catch (error) {
        AVLogger.warn('screenshare.unpublish.error', { error: String(error) });
      }
    }
  }

  /**
   * Stop screen sharing
   * @param options.preserveDesired - If true, keep _desiredSharing so screenshare
   *   can be restored after reconnect or system interruption.
   */
  async stop(options?: { preserveDesired?: boolean }): Promise<void> {
    if (this._disposed) return;

    if (!options?.preserveDesired) {
      this._desiredSharing = false;
    }

    if (!this._isSharing && this._tracks.length === 0) {
      // Best-effort cleanup for desync cases where we didn't create the tracks locally
      const room = this.deps.getRoom();
      if (!room) return;
      await this.unpublishPublishedTracks(room);
      return;
    }

    AVLogger.info('screenshare.stop', { preserveDesired: !!options?.preserveDesired });

    const room = this.deps.getRoom();

    // Cleanup ended handlers
    this._cleanupTrackEndedHandlers();

    // Unpublish and stop all tracks we created
    for (const track of this._tracks) {
      try {
        if (room) {
          await room.localParticipant.unpublishTrack(track);
        }
        track.stop();
      } catch (error) {
        AVLogger.warn('screenshare.track_stop.error', { error: String(error) });
      }
    }

    this._tracks = [];
    this._isSharing = false;
    void this._endAppNapPrevention();

    // Also ensure any currently published screenshare tracks are cleaned up
    if (room) {
      await this.unpublishPublishedTracks(room);
    }

    AVLogger.info('screenshare.stopped');
  }

  /**
   * Check if currently sharing by examining published tracks
   */
  checkIsSharing(): boolean {
    const room = this.deps.getRoom();
    if (!room) return false;

    try {
      const publications = listPublications(room.localParticipant);
      return publications.some((pub) => {
        const source = readPubSource(pub);
        return source === 'screen_share' || source === 'screen_share_audio';
      });
    } catch {
      return false;
    }
  }

  dispose(): void {
    if (this._disposed) return;
    // stop() must enter before disposal closes the public API.
    void this.stop().catch((error) => {
      AVLogger.warn('screenshare.dispose.error', { error: String(error) });
    });
    this._disposed = true;
  }

  // ============================================================================
  // Private
  // ============================================================================

  /**
   * Prevent macOS App Nap while screen sharing (Tauri desktop only).
   */
  private async _beginAppNapPrevention(): Promise<void> {
    try {
      const win = window as Window & { desktop?: DesktopBridge };
      if (typeof win.desktop?.beginActivityAssertion === 'function') {
        await win.desktop.beginActivityAssertion('Screen sharing active');
        AVLogger.debug('screenshare.app_nap_prevention.started');
      }
    } catch {}
  }

  /**
   * Allow App Nap again after screen sharing stops.
   */
  private async _endAppNapPrevention(): Promise<void> {
    try {
      const win = window as Window & { desktop?: DesktopBridge };
      if (typeof win.desktop?.endActivityAssertion === 'function') {
        await win.desktop.endActivityAssertion();
        AVLogger.debug('screenshare.app_nap_prevention.ended');
      }
    } catch {}
  }

  private async captureTracks(): Promise<LocalTrack[]> {
    const isElectron = this.isElectronEnvironment();

    if (isElectron) {
      return this.captureElectron();
    } else {
      return this.captureWeb();
    }
  }

  private isElectronEnvironment(): boolean {
    try {
      const win = window as Window & { desktop?: DesktopBridge };
      // Tauri doesn't have pickDisplaySource
      return !!(win.desktop && typeof win.desktop.pickDisplaySource === 'function');
    } catch {
      return false;
    }
  }

  private async captureElectron(): Promise<LocalTrack[]> {
    try {
      const win = window as Window & { desktop?: DesktopBridge };
      const choice = await win.desktop?.pickDisplaySource?.({ types: ['screen', 'window'] });

      if (!choice || !choice.id) {
        return [];
      }

      // Get stream using Electron's desktop capturer
      const videoConstraint: ChromeMediaConstraints = {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: choice.id,
          maxFrameRate: 30,
        },
      };
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraint as unknown as MediaTrackConstraints,
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        return [];
      }

      // Create LiveKit track with correct source
      const { LocalVideoTrack, Track } = await import('livekit-client');
      const lkTrack = new LocalVideoTrack(videoTrack, undefined, false);
      (lkTrack as LocalVideoTrackType & { source?: TrackNs.Source }).source = Track.Source.ScreenShare;

      return [lkTrack];
    } catch (error) {
      AVLogger.error('screenshare.electron.error', { error: String(error) });
      return [];
    }
  }

  private async unpublishPublishedTracks(room: Room): Promise<void> {
    try {
      const publications = listPublications(room.localParticipant);
      for (const pub of publications) {
        const source = readPubSource(pub);
        const track = pub.track;
        if (!track) continue;
        if (source !== 'screen_share' && source !== 'screen_share_audio') continue;

        try {
          await room.localParticipant.unpublishTrack(track as unknown as LocalTrack);
        } catch {}
        try {
          track.stop?.();
        } catch {}
      }
    } catch {}
  }

  private async captureWeb(): Promise<LocalTrack[]> {
    try {
      const { createLocalScreenTracks } = await import('livekit-client');

      // Try with audio first
      const videoOpts = { frameRate: 30, resolution: { width: 1920, height: 1080 } };
      try {
        const tracks = await createLocalScreenTracks({ video: videoOpts, audio: true } as unknown as Parameters<
          typeof createLocalScreenTracks
        >[0]);
        return tracks;
      } catch {
        // Fallback without audio
        const tracks = await createLocalScreenTracks({ video: videoOpts, audio: false } as unknown as Parameters<
          typeof createLocalScreenTracks
        >[0]);
        return tracks;
      }
    } catch (error) {
      // User cancelled or permission denied
      AVLogger.debug('screenshare.web.cancelled', { error: String(error) });
      return [];
    }
  }

  private watchTrackEnded(track: LocalTrack): void {
    const mst = (track as TrackLike).mediaStreamTrack;
    if (!mst) return;

    const handler = () => {
      // Any ended event finishes the desired share: the user or the system
      // stopped the capture, and page visibility alone proves no intent
      // to share again. Only an explicit start() may capture anew.
      AVLogger.warn('screenshare.track_ended', {
        readyState: mst.readyState,
      });

      this._desiredSharing = false;
      this.stop().catch(() => {});
    };

    mst.addEventListener('ended', handler, { once: true });

    this._trackEndedCleanups.push(() => {
      mst.removeEventListener('ended', handler);
    });
  }

  /**
   * Remove all track-ended event listeners.
   */
  private _cleanupTrackEndedHandlers(): void {
    for (const cleanup of this._trackEndedCleanups) {
      try {
        cleanup();
      } catch {}
    }
    this._trackEndedCleanups = [];
  }

  private cleanupTracks(tracks: LocalTrack[]): void {
    for (const track of tracks) {
      try {
        track.stop();
      } catch {}
    }
  }
}
