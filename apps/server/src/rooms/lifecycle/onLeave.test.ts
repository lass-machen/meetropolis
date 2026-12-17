/**
 * Finding 5: the presence write on leave must be scoped by the JWT-verified
 * auth.tenantId, never by room.metadata.tenant. In a shared apex/'default' room
 * the room slug is 'default', which is NOT the leaving player's real tenant, so
 * scoping by it would persist the position under the wrong tenant (and stay
 * inconsistent with the join-path PII scoping). Falls back to the room slug only
 * for a token-less / NPC leave with no verified tenant.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../metrics.js', () => ({ colyseusPlayers: { inc: vi.fn(), dec: vi.fn() } }));
vi.mock('../utils/broadcastHelpers.js', () => ({ broadcastToMap: vi.fn() }));
vi.mock('../utils/bubbleHelpers.js', () => ({ broadcastBubbleState: vi.fn() }));
vi.mock('../handlers/zoneLockHandler.js', () => ({ onPlayerLeaveZoneLock: vi.fn() }));
vi.mock('../audioZones/runtime.js', () => ({ trackLeave: vi.fn() }));

const requestDndPublishSyncMock = vi.fn();
vi.mock('./dndPublishEnforcer.js', () => ({
  requestDndPublishSync: (...args: unknown[]) => requestDndPublishSyncMock(...args),
}));

import { describeLeaveCode, performOnLeave } from './onLeave.js';
import { countPlayerJoin, releasePlayerCount } from './playerCount.js';
import { logger } from '../../logger.js';
import { colyseusPlayers } from '../../metrics.js';
import type { WorldRoom } from '../WorldRoom.js';
import type { Client } from '@colyseus/core';

const presenceUpdateMany = vi.fn(() => Promise.resolve({ count: 1 }));
const tenantFindUnique = vi.fn(() => Promise.resolve({ id: 'from-slug' }));
const fakePrisma = {
  presence: { updateMany: presenceUpdateMany },
  tenant: { findUnique: tenantFindUnique },
};

function makeRoom(): WorldRoom {
  const players = new Map<string, unknown>();
  players.set('sid-1', {
    id: 'sid-1',
    identity: 'user-a',
    x: 12.6,
    y: 7.2,
    direction: 'down',
    mapName: 'office',
    mapId: 'm1',
  });
  return {
    state: { players },
    prismaForPresence: fakePrisma,
    // Shared-room slug that is deliberately NOT the leaving player's real tenant.
    metadata: { tenant: 'default' },
    pendingLeaves: new Map(),
    lastSeen: new Map(),
    playerTenantKey: new Map(),
    bubbleGroups: {},
    zoneLockState: { locks: new Map() },
    broadcast: vi.fn(),
    // Large grace so the commit timer never fires during the synchronous asserts.
    leaveGraceMs: 100000,
  } as unknown as WorldRoom;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('performOnLeave: presence scoped by the verified auth tenant (Finding 5)', () => {
  it('writes presence under auth.tenantId, never the shared room-metadata tenant', () => {
    const room = makeRoom();
    const client = {
      sessionId: 'sid-1',
      auth: { identity: 'user-a', isNpc: false, zonePrivacyVersion: 1, tenantId: 'tid-a' },
    } as unknown as Client;

    performOnLeave(room, client);

    expect(presenceUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: 'user-a', tenantId: 'tid-a' }) }),
    );
    // The room slug ('default') was NOT resolved for the write.
    expect(tenantFindUnique).not.toHaveBeenCalled();
  });

  it('falls back to the room slug for a leave with no verified tenant (NPC / token-less)', () => {
    const room = makeRoom();
    const client = { sessionId: 'sid-1', auth: undefined } as unknown as Client;

    performOnLeave(room, client);

    expect(tenantFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ slug: 'default' }) }),
    );
  });
});

afterEach(() => {
  vi.useRealTimers();
});
it('syncs the captured tenant and user only after the graceful deletion', async () => {
  vi.useFakeTimers();
  requestDndPublishSyncMock.mockClear();
  const room = makeRoom();
  let entry: { tenantSlug: string; userId: string } | undefined = { tenantSlug: 'acme', userId: 'user-a' };
  room.worldAccess = { entryFor: () => entry } as unknown as WorldRoom['worldAccess'];
  performOnLeave(room, { sessionId: 'sid-1' } as Client);
  entry = undefined;
  expect(requestDndPublishSyncMock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(room.leaveGraceMs);
  expect(room.state.players.has('sid-1')).toBe(false);
  expect(requestDndPublishSyncMock).toHaveBeenCalledWith('acme', 'user-a');
});

describe('performOnLeave: player gauge', () => {
  const client = { sessionId: 'sid-1', auth: undefined } as unknown as Client;

  it('does not decrement for a session that was never counted (join refused before completion, 4011)', () => {
    const room = makeRoom();
    room.state.players.delete('sid-1');

    performOnLeave(room, client, 1000);
    vi.advanceTimersByTime(room.leaveGraceMs);

    expect(room.pendingLeaves.size).toBe(0);
    expect(colyseusPlayers.dec).not.toHaveBeenCalled();
  });

  it('decrements once when the leave of a counted session commits', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');

    performOnLeave(room, client, 1000);
    vi.advanceTimersByTime(room.leaveGraceMs);
    performOnLeave(room, client, 1000);
    vi.advanceTimersByTime(room.leaveGraceMs);

    expect(colyseusPlayers.dec).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not decrement again for a session an eviction already released (4007, 4011)', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');
    // What evictSession does before it kicks the client.
    releasePlayerCount(room, 'sid-1');
    room.state.players.delete('sid-1');

    performOnLeave(room, client, 1000);
    vi.advanceTimersByTime(room.leaveGraceMs);

    expect(colyseusPlayers.dec).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('describeLeaveCode', () => {
  it.each([
    [1000, 'normal_closure'],
    [1001, 'going_away'],
    [1005, 'no_status_received'],
    [1006, 'abnormal_closure'],
    [4000, 'consented'],
    [4001, 'server_shutdown'],
    [4002, 'with_error'],
    [4003, 'failed_to_reconnect'],
    [4010, 'may_try_reconnect'],
    [undefined, 'unknown'],
    [4007, 'other'],
    [4999, 'other'],
  ] as const)('describes code %s as %s', (code, kind) => {
    expect(describeLeaveCode(code)).toBe(kind);
  });
});

describe('performOnLeave close-code logging', () => {
  it('logs the abnormal close code and kind when queuing a leave', () => {
    const room = makeRoom();
    const client = { sessionId: 'sid-1', auth: undefined } as Client;

    performOnLeave(room, client, 1006);

    expect(logger.info).toHaveBeenCalledWith(
      '[WorldRoom] Player leave queued (grace):',
      'sid-1',
      'code:',
      1006,
      'kind:',
      'abnormal_closure',
    );
  });
});
