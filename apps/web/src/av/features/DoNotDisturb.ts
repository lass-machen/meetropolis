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

export type DNDChangeHandler = (enabled: boolean, state: DNDState) => void;

const DND_EXIT_PUBLISH_PERMISSION_WAIT_MS = 5000;

export interface DNDDeps {
  // Track control
  setMicrophoneEnabled: (enabled: boolean) => Promise<void>;
  setCameraEnabled: (enabled: boolean) => Promise<void>;
  stopScreenshare: () => Promise<void>;
  waitForPublishPermission?: (timeoutMs: number) => Promise<boolean>;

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
    this.notifyListeners();

    // Side-effects run asynchronously so UI is never blocked by track operations.
    this.enqueue(async () => {
      if (enabled) await this.enableSideEffects();
      else await this.disableSideEffects();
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
    this._listeners.clear();
  }

  // ============================================================================
  // Private
  // ============================================================================

  private enqueue(task: () => Promise<void>): void {
    this._op = this._op.catch(() => {}).then(task);
  }

  private prepareEnable(): void {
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

  private async disableSideEffects(): Promise<void> {
    if (this._disposed) return;
    if (this._state.enabled) return;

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

    if (this._state.micBeforeDND || this._state.camBeforeDND) {
      try {
        const allowed = await this.deps.waitForPublishPermission?.(DND_EXIT_PUBLISH_PERMISSION_WAIT_MS);
        if (allowed === false) AVLogger.warn('dnd.publish_permission_wait_timeout');
      } catch (error) {
        AVLogger.warn('dnd.publish_permission_wait.error', { error: String(error) });
      }
    }
    if (this._state.enabled) return;

    // Restore local tracks based on saved state
    if (this._state.micBeforeDND) {
      try {
        await this.deps.setMicrophoneEnabled(true);
      } catch (error) {
        AVLogger.warn('dnd.mic_restore.error', { error: String(error) });
      }
    }

    if (this._state.enabled) return;

    if (this._state.camBeforeDND) {
      try {
        await this.deps.setCameraEnabled(true);
      } catch (error) {
        AVLogger.warn('dnd.cam_restore.error', { error: String(error) });
      }
    }

    // Reset saved state
    if (!this._state.enabled) {
      this._state.micBeforeDND = false;
      this._state.camBeforeDND = false;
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
