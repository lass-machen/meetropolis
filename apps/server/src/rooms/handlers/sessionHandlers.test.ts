/**
 * Unit tests for sessionHandlers.ts: takeOverExistingSessions (newest-wins).
 *
 * The helper removes every OTHER live session for an identity across all rooms
 * and MUST kick the old client with client.error(4007, 'session_taken_over')
 * (N4). The new session (newSid) is never touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../metrics.js', () => ({
  colyseusPlayers: { inc: vi.fn(), dec: vi.fn() },
}));

vi.mock('../utils/broadcastHelpers.js', () => ({
  broadcastToMap: vi.fn(),
}));

import { evictSupersededJoin, takeOverExistingSessions } from './sessionHandlers.js';
import { rememberJoinAttempt } from '../lifecycle/joinAttempt.js';
import { countPlayerJoin, releasePlayerCount } from '../lifecycle/playerCount.js';
import { colyseusPlayers } from '../../metrics.js';
import { broadcastToMap } from '../utils/broadcastHelpers.js';
import type { WorldRoom } from '../WorldRoom.js';
import type { Client } from '@colyseus/core';

interface StatePlayer {
  identity: string;
  mapId?: string;
}

function makeRoom(players: Array<{ sid: string; identity: string; mapId?: string; client?: Client }>): WorldRoom {
  const map = new Map<string, StatePlayer>();
  const clients: Client[] = [];
  const room = {
    state: { players: map },
    lastSeen: new Map<string, number>(),
    pendingLeaves: new Map(),
    playerTenantKey: new Map<string, string>(),
    clients,
    broadcast: vi.fn(),
  } as unknown as WorldRoom;
  for (const p of players) {
    map.set(p.sid, { identity: p.identity, mapId: p.mapId });
    // Every player in the state completed its join, which counted it once.
    countPlayerJoin(room, p.sid);
    if (p.client) clients.push(p.client);
  }
  return room;
}

function makeClient(sessionId: string): Client {
  return { sessionId, error: vi.fn(), leave: vi.fn() } as unknown as Client;
}

describe('takeOverExistingSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('kicks the old client with 4007 and removes the old player, leaving newSid untouched', () => {
    const oldClient = makeClient('old-sid');
    const room = makeRoom([
      { sid: 'old-sid', identity: 'user-1', mapId: 'map-a', client: oldClient },
      { sid: 'new-sid', identity: 'user-1', mapId: 'map-a', client: makeClient('new-sid') },
    ]);
    const activeRooms = new Set<WorldRoom>([room]);

    takeOverExistingSessions(activeRooms, 'user-1', 'new-sid');

    // Old session removed, new session kept.
    expect(room.state.players.has('old-sid')).toBe(false);
    expect(room.state.players.has('new-sid')).toBe(true);
    // N4: terminal 4007 kick on the old client.
    expect(oldClient.error).toHaveBeenCalledWith(4007, 'session_taken_over');
    expect(oldClient.leave).toHaveBeenCalledWith(1000);
    // player_left broadcast on the old player's map.
    expect(broadcastToMap).toHaveBeenCalledWith(room, 'map-a', 'player_left', { id: 'old-sid' });
    expect(colyseusPlayers.dec).toHaveBeenCalledTimes(1);
  });

  it('does not kick or remove sessions of a DIFFERENT identity', () => {
    const otherClient = makeClient('other-sid');
    const room = makeRoom([
      { sid: 'other-sid', identity: 'user-2', mapId: 'map-a', client: otherClient },
      { sid: 'new-sid', identity: 'user-1', mapId: 'map-a', client: makeClient('new-sid') },
    ]);
    takeOverExistingSessions(new Set<WorldRoom>([room]), 'user-1', 'new-sid');

    expect(room.state.players.has('other-sid')).toBe(true);
    expect(otherClient.error).not.toHaveBeenCalled();
  });

  it('takes over old sessions of the identity across MULTIPLE rooms', () => {
    const oldA = makeClient('old-a');
    const oldB = makeClient('old-b');
    const roomA = makeRoom([
      { sid: 'old-a', identity: 'user-1', mapId: 'm1', client: oldA },
      { sid: 'new-sid', identity: 'user-1', mapId: 'm1', client: makeClient('new-sid') },
    ]);
    const roomB = makeRoom([{ sid: 'old-b', identity: 'user-1', mapId: 'm2', client: oldB }]);

    takeOverExistingSessions(new Set<WorldRoom>([roomA, roomB]), 'user-1', 'new-sid');

    expect(roomA.state.players.has('old-a')).toBe(false);
    expect(roomA.state.players.has('new-sid')).toBe(true);
    expect(roomB.state.players.has('old-b')).toBe(false);
    expect(oldA.error).toHaveBeenCalledWith(4007, 'session_taken_over');
    expect(oldB.error).toHaveBeenCalledWith(4007, 'session_taken_over');
  });

  it('is a no-op (no kicks) when only the new session exists', () => {
    const newClient = makeClient('new-sid');
    const room = makeRoom([{ sid: 'new-sid', identity: 'user-1', mapId: 'm1', client: newClient }]);
    takeOverExistingSessions(new Set<WorldRoom>([room]), 'user-1', 'new-sid');
    expect(room.state.players.has('new-sid')).toBe(true);
    expect(newClient.error).not.toHaveBeenCalled();
    expect(colyseusPlayers.dec).not.toHaveBeenCalled();
  });
});

describe('ordered join session eviction', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['instance-0123456789', 4011, 'join_attempt_superseded'],
    ['other-instance-012345', 4007, 'session_taken_over'],
  ])('kicks the predecessor of %s with %s', (newInstance, code, reason) => {
    const previous = makeClient('previous');
    const current = makeClient('current');
    rememberJoinAttempt(previous, { instance: 'instance-0123456789', seq: 1 });
    rememberJoinAttempt(current, { instance: newInstance, seq: 2 });
    const room = makeRoom([
      { sid: 'previous', identity: 'user-1', mapId: 'map-a', client: previous },
      { sid: 'current', identity: 'user-1', mapId: 'map-a', client: current },
    ]);

    takeOverExistingSessions(new Set([room]), 'user-1', 'current', current);

    expect(previous.error).toHaveBeenCalledExactlyOnceWith(code, reason);
    expect(previous.leave).toHaveBeenCalledExactlyOnceWith(1000);
    expect(current.error).not.toHaveBeenCalled();
    expect(room.state.players.has('previous')).toBe(false);
    expect(room.state.players.has('current')).toBe(true);
    expect(colyseusPlayers.dec).toHaveBeenCalledTimes(1);
    // The kicked client's own leave commit releases again: still one decrement.
    releasePlayerCount(room, 'previous');
    expect(colyseusPlayers.dec).toHaveBeenCalledTimes(1);
  });

  it('evicts a superseded join without a player without broadcasting or decrementing players', () => {
    const joining = makeClient('joining');
    const room = makeRoom([]);
    room.clients.push(joining);
    room.lastSeen.set(joining.sessionId, 123);
    room.playerTenantKey.set(joining.sessionId, 'tenant');

    evictSupersededJoin(room, joining, 'user-1');

    expect(joining.error).toHaveBeenCalledExactlyOnceWith(4011, 'join_attempt_superseded');
    expect(joining.leave).toHaveBeenCalledExactlyOnceWith(1000);
    expect(room.lastSeen.has(joining.sessionId)).toBe(false);
    expect(room.playerTenantKey.has(joining.sessionId)).toBe(false);
    expect(room.broadcast).not.toHaveBeenCalled();
    expect(broadcastToMap).not.toHaveBeenCalled();
    expect(colyseusPlayers.dec).not.toHaveBeenCalled();
  });
});
