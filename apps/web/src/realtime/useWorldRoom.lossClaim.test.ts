import { describe, expect, it, vi } from 'vitest';
import { Room } from '@colyseus/sdk';
import type { WorldRoomState } from '../types/colyseus';

vi.mock('./handlers/sessionDialogs', () => ({
  showServerRestartDialog: vi.fn(),
  showReconnectFailedDialog: vi.fn(),
}));
vi.mock('./handlers/playerHandlers', () => ({ setupPlayerHandlers: vi.fn() }));
vi.mock('./handlers/bubbleHandlers', () => ({ setupBubbleHandlers: vi.fn() }));
vi.mock('./handlers/editorHandlers', () => ({ setupEditorHandlers: vi.fn() }));
vi.mock('./handlers/remoteControlHandlers', () => ({ setupRemoteControlHandlers: vi.fn() }));
vi.mock('./handlers/presenceHandlers', () => ({
  setupPresenceHandlers: vi.fn(),
  createRosterRefresher: () => () => {},
}));
vi.mock('./handlers/zoneLockHandlers', () => ({ setupZoneLockHandlers: vi.fn() }));
vi.mock('./handlers/audioZonePermissionsHandler', () => ({ setupAudioZonePermissionsHandler: vi.fn() }));
vi.mock('./handlers/initialSync', () => ({ forceInitialPlayerSync: vi.fn() }));
vi.mock('./handlers/rosterStateChange', () => ({ setupRosterOnStateChange: vi.fn() }));

import { createRoomLossClaim } from './useWorldRoom';

describe('createRoomLossClaim', () => {
  it('claims the current room loss exactly once', () => {
    const room = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: room });

    expect(claimLoss(false)).toBe(true);
    expect(claimLoss(false)).toBe(false);
  });

  it('does not claim the loss of a superseded room', () => {
    const room = new Room<WorldRoomState>('world');
    const replacement = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: replacement });

    expect(claimLoss(false)).toBe(false);
  });

  it('does not claim the loss when no room is current', () => {
    const room = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: null });

    expect(claimLoss(false)).toBe(false);
  });
});

describe('createRoomLossClaim terminal escalation', () => {
  it('accepts a terminal error after non-terminal loss while no successor is installed, once', () => {
    const room = new Room<WorldRoomState>('world');
    const ref: { current: Room<WorldRoomState> | null } = { current: room };
    const claimLoss = createRoomLossClaim(room, ref);
    expect(claimLoss(false)).toBe(true);
    ref.current = null;
    expect(claimLoss(true)).toBe(true);
    expect(claimLoss(true)).toBe(false);
  });

  it('rejects terminal escalation after a successor was installed', () => {
    const room = new Room<WorldRoomState>('world');
    const ref = { current: room };
    const claimLoss = createRoomLossClaim(room, ref);
    expect(claimLoss(false)).toBe(true);
    ref.current = new Room<WorldRoomState>('world');
    expect(claimLoss(true)).toBe(false);
  });

  it.each([false, true])('rejects all events of a disposed scope after first loss=%s', (loseFirst) => {
    const room = new Room<WorldRoomState>('world');
    const ref: { current: Room<WorldRoomState> | null } = { current: room };
    let disposed = false;
    const claimLoss = createRoomLossClaim(room, ref, () => disposed);
    if (loseFirst) {
      expect(claimLoss(false)).toBe(true);
      ref.current = null;
    }
    disposed = true;
    expect(claimLoss(false)).toBe(false);
    expect(claimLoss(true)).toBe(false);
  });

  it('rejects a second terminal error after an immediately terminal first loss', () => {
    const room = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: room });
    expect(claimLoss(true)).toBe(true);
    expect(claimLoss(true)).toBe(false);
  });
});
