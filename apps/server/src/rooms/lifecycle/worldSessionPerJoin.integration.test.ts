/**
 * Every world join gets its own Colyseus session id, also when one login
 * session joins twice (reconnect, second window, orphaned room).
 *
 * A real Colyseus server with the real `WorldRoom` (see
 * testUtils/matchmakeHarness.ts), a real PostgreSQL database and real
 * @colyseus/sdk clients. Before the fix Colyseus adopted the login session id
 * from the auth data as the room session id: both joins shared one id, the
 * newest-wins takeover found nothing to replace, and the late leave of the
 * older client deleted the registration of the newer one.
 */

import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, type Room } from '@colyseus/sdk';
import { ZONE_PRIVACY_PROTOCOL_VERSION } from '@meetropolis/shared';
import { createPrismaClient } from '../../db.js';
import { cleanupTenants, issueSession, seedMember, seedTenant, type SeededMember } from '../../testUtils/worldSeed.js';
import {
  disposeAllRooms,
  startMatchmakeServer,
  stopMatchmakeServer,
  type MatchmakeTestServer,
} from '../../testUtils/matchmakeHarness.js';
import { getActiveWorldRooms, type WorldRoom } from '../WorldRoom.js';
import { resolveAvWorldPresence } from './avWorldPresence.js';

if (!process.env.DATABASE_URL) {
  throw new Error('worldSessionPerJoin.integration.test.ts needs DATABASE_URL pointing at a migrated test database');
}

const TAKEN_OVER_CODE = 4007;

const prisma = createPrismaClient();
let server: MatchmakeTestServer;
let tenant: { id: string; slug: string };
let packUuid = '';
const extraSessionIds: string[] = [];

interface TrackedJoin {
  room: Room;
  errors: number[];
  leftWith: number | undefined;
}

async function seedAvatarPack(): Promise<void> {
  packUuid = `wspj-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await prisma.avatarPack.create({
    data: {
      uuid: packUuid,
      name: packUuid,
      description: 'session per join fixture',
      author: 'fixture',
      version: '1',
      avatars: [{ key: 'business_man' }],
      tenantId: null,
    },
  });
}

async function seedWorldMember(): Promise<SeededMember> {
  const member = await seedMember(prisma, tenant.id);
  await prisma.user.update({ where: { id: member.userId }, data: { avatarId: `${packUuid}:business_man` } });
  return member;
}

async function join(token: string): Promise<TrackedJoin> {
  const client = new Client(server.base);
  client.auth.token = token;
  const room = await client.joinOrCreate('world', {
    tenant: tenant.slug,
    avatarId: `${packUuid}:business_man`,
    zonePrivacyVersion: ZONE_PRIVACY_PROTOCOL_VERSION,
  });
  const tracked: TrackedJoin = { room, errors: [], leftWith: undefined };
  room.onMessage('*', () => {});
  room.onError((code) => {
    tracked.errors.push(code);
  });
  room.onLeave((code) => {
    tracked.leftWith = code;
  });
  // The SDK would retry on its own after a drop; these tests model the joins themselves.
  room.reconnection.enabled = false;
  return tracked;
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function worldRoom(): WorldRoom {
  const rooms = [...getActiveWorldRooms()];
  expect(rooms, 'exactly one active world room').toHaveLength(1);
  const [room] = rooms;
  if (!room) throw new Error('no active world room');
  return room;
}

function playerIdsOf(userId: string): string[] {
  const ids: string[] = [];
  worldRoom().state.players.forEach((player, sessionId) => {
    if (player.identity === userId) ids.push(sessionId);
  });
  return ids;
}

function presenceOf(member: SeededMember, authSessionId = member.sessionId) {
  return resolveAvWorldPresence({
    userId: member.userId,
    authSessionId,
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
  });
}

beforeAll(async () => {
  tenant = await seedTenant(prisma);
  await seedAvatarPack();
  server = await startMatchmakeServer();
});

beforeEach(async () => {
  await disposeAllRooms();
});

afterAll(async () => {
  await stopMatchmakeServer(server);
  await prisma.session.deleteMany({ where: { id: { in: extraSessionIds } } });
  await cleanupTenants(prisma, [tenant.id]);
  await prisma.avatarPack.deleteMany({ where: { uuid: packUuid } });
  await prisma.$disconnect();
});

describe('a second join of the same login session', () => {
  it('gets its own room session id and takes the older client over', async () => {
    const member = await seedWorldMember();

    const first = await join(member.token);
    const second = await join(member.token);

    expect(second.room.roomId).toBe(first.room.roomId);
    expect(second.room.sessionId).not.toBe(first.room.sessionId);
    expect(first.room.sessionId).not.toBe(member.sessionId);
    expect(second.room.sessionId).not.toBe(member.sessionId);

    await waitFor(() => first.leftWith !== undefined, 'older client is kicked');
    expect(first.errors).toContain(TAKEN_OVER_CODE);
    expect(second.leftWith).toBeUndefined();
    expect(playerIdsOf(member.userId)).toEqual([second.room.sessionId]);

    await second.room.leave();
  });

  it('leaves exactly one AV world presence, before and after the older leave commits', async () => {
    const member = await seedWorldMember();

    const first = await join(member.token);
    expect(presenceOf(member)?.colyseusSessionId).toBe(first.room.sessionId);

    const second = await join(member.token);
    expect(presenceOf(member)?.colyseusSessionId).toBe(second.room.sessionId);

    // The older client's leave and its grace timer must not touch the newer registration.
    await waitFor(() => first.leftWith !== undefined, 'older client is kicked');
    await waitFor(() => !worldRoom().pendingLeaves.has(first.room.sessionId), 'older leave committed');
    expect(presenceOf(member)?.colyseusSessionId).toBe(second.room.sessionId);
    expect(playerIdsOf(member.userId)).toEqual([second.room.sessionId]);

    await second.room.leave();
  });

  it('rejoins after an abrupt drop with a new id and one presence', async () => {
    const member = await seedWorldMember();
    // Keeps the room alive while the only other client is gone.
    const observer = await seedWorldMember();
    const observerJoin = await join(observer.token);

    const first = await join(member.token);
    // 1001 is a drop for the SDK (not a consented leave), like a lost connection.
    worldRoom().clients.get(first.room.sessionId)?.leave(1001);
    await waitFor(() => first.leftWith !== undefined, 'dropped client ended');

    const second = await join(member.token);
    expect(second.room.sessionId).not.toBe(first.room.sessionId);
    await waitFor(() => !worldRoom().pendingLeaves.has(first.room.sessionId), 'older leave committed');

    expect(playerIdsOf(member.userId)).toEqual([second.room.sessionId]);
    expect(presenceOf(member)?.colyseusSessionId).toBe(second.room.sessionId);

    await second.room.leave();
    await observerJoin.room.leave();
  });

  it('keeps the login session on the access entry, not on the room session id', async () => {
    const member = await seedWorldMember();

    const joined = await join(member.token);

    const entry = worldRoom().worldAccess.entryFor(joined.room.sessionId);
    expect(entry).toMatchObject({ sessionId: joined.room.sessionId, authSessionId: member.sessionId });

    await joined.room.leave();
  });
});

describe('two login sessions of the same user', () => {
  it('lets the newer login take over and binds the presence to it', async () => {
    const member = await seedWorldMember();
    const other = await issueSession(prisma, member.userId, tenant.id);
    extraSessionIds.push(other.sessionId);

    const first = await join(member.token);
    const second = await join(other.token);

    await waitFor(() => first.leftWith !== undefined, 'older client is kicked');
    expect(playerIdsOf(member.userId)).toEqual([second.room.sessionId]);
    expect(presenceOf(member, other.sessionId)?.colyseusSessionId).toBe(second.room.sessionId);
    expect(presenceOf(member)).toBeNull();

    await second.room.leave();
  });
});
