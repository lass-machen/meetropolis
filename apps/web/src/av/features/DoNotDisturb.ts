/**
 * Do Not Disturb (DND) Feature Module
 *
 * Single source of truth for DND state.
 * Handles:
 * - Saving mic/cam state before DND
 * - Disabling all tracks when DND is enabled
 * - Restoring tracks when DND is disabled
 * - Muting remote audio during DND
 */

import type { DNDState, Disposable, Unsubscribe } from '../core/types';
import { AVLogger } from '../AVLogger';
import { ParticipantEvent, PublishTrackError, RoomEvent, type Room } from 'livekit-client';
import { waitForPublishPermission } from '../core/publishPermission';

export type DNDChangeHandler = (enabled: boolean, state: DNDState) => void;

const DND_EXIT_PUBLISH_PERMISSION_WAIT_MS = 5000;

interface PendingRestore {
  room: Room | null | undefined;
  controller: AbortController;
  unsubscribe: Unsubscribe;
  waited: boolean;
  grants: number;
  consumedGrants: number;
}

export interface DNDDeps {
  // Track control
  setMicrophoneEnabled: (enabled: boolean) => Promise<void>;
  setCameraEnabled: (enabled: boolean) => Promise<void>;
  stopScreenshare: () => Promise<void>;
  waitForPublishPermission?: (timeoutMs: number, signal?: AbortSignal) => Promise<boolean>;
  getRoom?: () => Room | null;

  // Get current track state
  isMicrophoneEnabled: () => boolean;
  isCameraEnabled: () => boolean;

  // Remote audio control
  muteAllRemote: () => void;
  restoreAllRemote: () => void;

  /**
   * Force re-application of LiveKit remote subscription states after DND exit.
   *
   * Required because `applySubscriptions()` returns early while DND is
   * active (via `isDND()` guards) and `_lastApplyKey` dedupes
   * otherwise-identical states. Without this, the subscription state can
   * stay stale, leading to users appearing "muted" in the UI even though
   * they aren't.
   *
   * Optional: May be omitted in tests / consumers that don't need it.
   */
  forceResubscribe?: () => void;

  /**
   * Re-sync DOM audio elements (muted flag, volume) of remote participants
   * after DND exit. `useGlobalAudioTracks` sets `muted=true` while DND is
   * enabled; this callback ensures the flag is cleared once DND is disabled
   * again.
   *
   * Optional: May be omitted in tests / environments without a DOM.
   */
  refreshRemoteAudioElements?: () => void;
}

export class DoNotDisturb implements Disposable {
  private _state: DNDState = {
    enabled: false,
    micBeforeDND: false,
    camBeforeDND: false,
  };

  private _listeners: Set<DNDChangeHandler> = new Set();
  private _disposed = false;
  private _op: Promise<void> = Promise.resolve();
  private _restore: PendingRestore | undefined;

  constructor(private readonly deps: DNDDeps) {}

  // ============================================================================
  // Public API
  // ============================================================================

  get enabled(): boolean {
    return this._state.enabled;
  }

  get state(): DNDState {
    return { ...this._state };
  }

  /**
   * Enable or disable DND
   */
  setEnabled(enabled: boolean): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (this._state.enabled === enabled) return Promise.resolve();

    AVLogger.info('dnd.set', { enabled });

    if (enabled) this.prepareEnable();
    else this.prepareDisable();
    const restore = this._restore;
    this.notifyListeners();

    // Side-effects run asynchronously so UI is never blocked by track operations.
    this.enqueue(async () => {
      if (enabled) await this.enableSideEffects();
      else if (restore) await this.disableSideEffects(restore);
    });

    return Promise.resolve();
  }

  /**
   * Toggle DND state
   */
  async toggle(): Promise<boolean> {
    await this.setEnabled(!this._state.enabled);
    return this._state.enabled;
  }

  /**
   * Subscribe to DND changes
   */
  subscribe(handler: DNDChangeHandler): Unsubscribe {
    this._listeners.add(handler);
    return () => this._listeners.delete(handler);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.cancelPendingRestore();
    this._listeners.clear();
  }

  /** A manual toggle supersedes the saved intent for that input. */
  cancelPendingRestore(kind?: 'microphone' | 'camera'): void {
    if (!kind || kind === 'microphone') this._state.micBeforeDND = false;
    if (!kind || kind === 'camera') this._state.camBeforeDND = false;
    if (this._state.micBeforeDND || this._state.camBeforeDND) return;
    const restore = this._restore;
    this._restore = undefined;
    restore?.unsubscribe();
    restore?.controller.abort();
  }

  // ============================================================================
  // Private
  // ============================================================================

  private enqueue(task: () => Promise<void>): void {
    this._op = this._op.then(task).catch((error) => AVLogger.error('dnd.operation.error', { error: String(error) }));
  }

  private prepareEnable(): void {
    this.cancelPendingRestore();
    // IMPORTANT: Save state BEFORE disabling anything
    this._state.micBeforeDND = this.deps.isMicrophoneEnabled();
    this._state.camBeforeDND = this.deps.isCameraEnabled();

    AVLogger.debug('dnd.enable', {
      micBefore: this._state.micBeforeDND,
      camBefore: this._state.camBeforeDND,
    });

    this._state.enabled = true;
  }

  private prepareDisable(): void {
    this._state.enabled = false;
    const restore: PendingRestore = {
      room: this.deps.getRoom?.(),
      controller: new AbortController(),
      unsubscribe: () => {},
      waited: false,
      grants: 0,
      consumedGrants: 0,
    };
    this._restore = restore;
    if (!restore.room) return;
    const room = restore.room;
    const onGrant = () => {
      if (!this.isCurrentRestore(restore) || room.localParticipant.permissions?.canPublish !== true) return;
      restore.grants++;
      if (restore.waited) this.enqueue(() => this.retryRestore(restore));
    };
    const onDisconnect = () => {
      if (this._restore === restore) this.cancelPendingRestore();
    };
    room.localParticipant.on(ParticipantEvent.ParticipantPermissionsChanged, onGrant);
    room.on(RoomEvent.Disconnected, onDisconnect);
    restore.unsubscribe = () => {
      room.localParticipant.off(ParticipantEvent.ParticipantPermissionsChanged, onGrant);
      room.off(RoomEvent.Disconnected, onDisconnect);
    };
  }

  private isCurrentRestore(restore: PendingRestore): boolean {
    if (this._disposed || this._state.enabled || this._restore !== restore) return false;
    if (this.deps.getRoom && (!restore.room || this.deps.getRoom() !== restore.room)) {
      this.cancelPendingRestore();
      return false;
    }
    return true;
  }

  private async enableSideEffects(): Promise<void> {
    if (this._disposed) return;
    if (!this._state.enabled) return;

    // Disable local tracks
    try {
      await this.deps.setMicrophoneEnabled(false);
    } catch (error) {
      AVLogger.warn('dnd.mic_disable.error', { error: String(error) });
    }

    if (!this._state.enabled) return;

    try {
      await this.deps.setCameraEnabled(false);
    } catch (error) {
      AVLogger.warn('dnd.cam_disable.error', { error: String(error) });
    }

    if (!this._state.enabled) return;

    try {
      await this.deps.stopScreenshare();
    } catch (error) {
      AVLogger.warn('dnd.screenshare_stop.error', { error: String(error) });
    }

    if (!this._state.enabled) return;

    // Mute all remote audio immediately
    this.deps.muteAllRemote();
  }

  private async disableSideEffects(restore: PendingRestore): Promise<void> {
    if (!this.isCurrentRestore(restore)) return;

    AVLogger.debug('dnd.disable', {
      restoreMic: this._state.micBeforeDND,
      restoreCam: this._state.camBeforeDND,
    });

    // Restore remote audio first
    this.deps.restoreAllRemote();

    // Re-sync DOM audio elements & LiveKit subscription state.
    // Order: DOM first (cheap, synchronous), then force re-subscribe so the
    // subsequent subscription events land on freshly restored <audio> nodes.
    try {
      this.deps.refreshRemoteAudioElements?.();
    } catch (error) {
      AVLogger.warn('dnd.refresh_audio_elements.error', { error: String(error) });
    }

    try {
      this.deps.forceResubscribe?.();
    } catch (error) {
      AVLogger.warn('dnd.force_resubscribe.error', { error: String(error) });
    }

    let allowed = true;
    if (this._state.micBeforeDND || this._state.camBeforeDND) {
      try {
        const wait =
          this.deps.waitForPublishPermission ??
          ((ms: number, signal?: AbortSignal) => waitForPublishPermission(restore.room, ms, signal));
        allowed = await wait(DND_EXIT_PUBLISH_PERMISSION_WAIT_MS, restore.controller.signal);
        if (!allowed && !restore.controller.signal.aborted) AVLogger.warn('dnd.publish_permission_wait_timeout');
      } catch (error) {
        allowed = false;
        AVLogger.warn('dnd.publish_permission_wait.error', { error: String(error) });
      }
    }
    restore.waited = true;
    if (allowed || restore.grants > restore.consumedGrants) await this.restoreTracks(restore);
  }

  private async retryRestore(restore: PendingRestore): Promise<void> {
    if (restore.grants > restore.consumedGrants) await this.restoreTracks(restore);
  }

  private async restoreTracks(restore: PendingRestore): Promise<void> {
    if (!this.isCurrentRestore(restore)) return;
    // Consume every grant already observed, including the event that ended the wait.
    restore.consumedGrants = restore.grants;
    await this.restoreTrack(restore, 'micBeforeDND', this.deps.setMicrophoneEnabled, 'mic');
    await this.restoreTrack(restore, 'camBeforeDND', this.deps.setCameraEnabled, 'cam');
    if (this.isCurrentRestore(restore) && !this._state.micBeforeDND && !this._state.camBeforeDND) {
      this.cancelPendingRestore();
    }
  }

  private async restoreTrack(
    restore: PendingRestore,
    key: 'micBeforeDND' | 'camBeforeDND',
    setEnabled: (enabled: boolean) => Promise<void>,
    name: 'mic' | 'cam',
  ): Promise<void> {
    if (!this.isCurrentRestore(restore) || !this._state[key]) return;
    try {
      await setEnabled(true);
      if (this.isCurrentRestore(restore)) this._state[key] = false;
    } catch (error) {
      AVLogger.warn(`dnd.${name}_restore.error`, { error: String(error) });
      const denied =
        (error instanceof PublishTrackError && error.status === 403) ||
        restore.room?.localParticipant.permissions?.canPublish === false;
      if (this.isCurrentRestore(restore) && !denied) this._state[key] = false;
    }
  }

  private notifyListeners(): void {
    const state = this.state;
    for (const handler of this._listeners) {
      try {
        handler(this._state.enabled, state);
      } catch (error) {
        AVLogger.error('dnd.listener.error', { error: String(error) });
      }
    }
  }
}
