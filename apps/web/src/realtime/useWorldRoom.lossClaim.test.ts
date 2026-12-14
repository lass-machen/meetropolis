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

    expect(claimLoss()).toBe(true);
    expect(claimLoss()).toBe(false);
  });

  it('does not claim the loss of a superseded room', () => {
    const room = new Room<WorldRoomState>('world');
    const replacement = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: replacement });

    expect(claimLoss()).toBe(false);
  });

  it('does not claim the loss when no room is current', () => {
    const room = new Room<WorldRoomState>('world');
    const claimLoss = createRoomLossClaim(room, { current: null });

    expect(claimLoss()).toBe(false);
  });
});
