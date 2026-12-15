/** Real WorldRoom, PostgreSQL and SDK: delayed joins must not displace a newer attempt. */
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, type Room } from '@colyseus/sdk';
import { ZONE_PRIVACY_PROTOCOL_VERSION } from '@meetropolis/shared';
import { createPrismaClient } from '../../db.js';
import { cleanupTenants, seedMember, seedTenant, type SeededMember } from '../../testUtils/worldSeed.js';
import {
  disposeAllRooms,
  startMatchmakeServer,
  stopMatchmakeServer,
  type MatchmakeTestServer,
} from '../../testUtils/matchmakeHarness.js';
import { getActiveWorldRooms, type WorldRoom } from '../WorldRoom.js';
import { colyseusPlayers } from '../../metrics.js';

if (!process.env.DATABASE_URL) {
  throw new Error('joinAttemptOrder.integration.test.ts needs DATABASE_URL pointing at a migrated test database');
}

const prisma = createPrismaClient();
const instance = 'instance-0123456789';
const otherInstance = 'other-instance-012345';
const packUuid = `jao-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
let server: MatchmakeTestServer;
let tenant: { id: string; slug: string };

interface TrackedJoin {
  room: Room;
  errors: Array<{ code: number; reason: string | undefined }>;
  leaves: number[];
}

async function seedWorldMember(): Promise<SeededMember> {
  const member = await seedMember(prisma, tenant.id);
  await prisma.user.update({ where: { id: member.userId }, data: { avatarId: `${packUuid}:business_man` } });
  return member;
}

async function join(token: string, clientInstance: string, joinAttempt: number): Promise<TrackedJoin> {
  const client = new Client(server.base);
  client.auth.token = token;
  const room = await client.joinOrCreate('world', {
    tenant: tenant.slug,
    avatarId: `${packUuid}:business_man`,
    zonePrivacyVersion: ZONE_PRIVACY_PROTOCOL_VERSION,
    clientInstance,
    joinAttempt,
  });
  room.reconnection.enabled = false;
  const tracked: TrackedJoin = { room, errors: [], leaves: [] };
  room.onMessage('*', () => {});
  room.onError((code, reason) => tracked.errors.push({ code, reason }));
  room.onLeave((code) => tracked.leaves.push(code));
  return tracked;
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} not met within 10000 ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function worldRoom(): WorldRoom {
  const rooms = [...getActiveWorldRooms()];
  expect(rooms).toHaveLength(1);
  const room = rooms[0];
  if (!room) throw new Error('no active world room');
  return room;
}

async function playerGauge(): Promise<number> {
  const metric = await colyseusPlayers.get();
  return metric.values[0]?.value ?? 0;
}

// Lets every queued graceful leave commit (or prove that none is queued).
async function settleLeaves(): Promise<void> {
  const room = worldRoom();
  await new Promise((resolve) => setTimeout(resolve, room.leaveGraceMs * 2));
  await waitFor(() => room.pendingLeaves.size === 0, 'graceful leaves committed');
}

// The gauge counts every joined player once: after the stale or replaced
// session is gone it shows the one live player, and after that player left and
// the room was disposed it is back where the test started.
async function expectGaugeAccounting(baseline: number, live: TrackedJoin): Promise<void> {
  await settleLeaves();
  expect(await playerGauge()).toBe(baseline + 1);
  await live.room.leave(true);
  await waitFor(() => getActiveWorldRooms().size === 0, 'world room disposed');
  expect(await playerGauge()).toBe(baseline);
}

function expectSolePlayer(member: SeededMember, joined: TrackedJoin): void {
  const ids: string[] = [];
  worldRoom().state.players.forEach((player, sid) => {
    if (player.identity === member.userId) ids.push(sid);
  });
  expect(ids).toEqual([joined.room.sessionId]);
  expect(joined.errors).toEqual([]);
  expect(joined.leaves).toEqual([]);
  expect(joined.room.connection.isOpen).toBe(true);
}

beforeAll(async () => {
  tenant = await seedTenant(prisma);
  await prisma.avatarPack.create({
    data: {
      uuid: packUuid,
      name: packUuid,
      description: 'join attempt ordering fixture',
      author: 'fixture',
      version: '1',
      avatars: [{ key: 'business_man' }],
      tenantId: null,
    },
  });
  server = await startMatchmakeServer();
});

beforeEach(async () => disposeAllRooms());

afterAll(async () => {
  if (server) await stopMatchmakeServer(server);
  if (tenant) await cleanupTenants(prisma, [tenant.id]);
  await prisma.avatarPack.deleteMany({ where: { uuid: packUuid } });
  await prisma.$disconnect();
});

describe('world join attempt order with the real SDK', () => {
  it('rejects attempt 1 after attempt 2 without disturbing the newer room', async () => {
    const member = await seedWorldMember();
    const baseline = await playerGauge();
    const newer = await join(member.token, instance, 2);

    // Refusal happens before JOIN_ROOM: the SDK rejects joinOrCreate with
    // ServerError(4011), rather than returning an established room to observe.
    await expect(join(member.token, instance, 1)).rejects.toMatchObject({
      code: 4011,
      message: 'join_attempt_superseded',
    });
    await waitFor(() => worldRoom().clients.length === 1, 'stale client disconnected');
    expectSolePlayer(member, newer);
    // The refused attempt was never counted, so its leave must not uncount anybody.
    await expectGaugeAccounting(baseline, newer);
  });

  it('replaces its own predecessor with onError 4011 and onLeave 1000', async () => {
    const member = await seedWorldMember();
    const baseline = await playerGauge();
    const older = await join(member.token, instance, 1);
    const newer = await join(member.token, instance, 2);

    await waitFor(() => older.leaves.length > 0, 'older attempt ended');
    expect(older.errors).toEqual([{ code: 4011, reason: 'join_attempt_superseded' }]);
    expect(older.leaves).toEqual([1000]);
    expectSolePlayer(member, newer);
    // The replaced session is uncounted once, by the eviction, not again by its leave.
    await expectGaugeAccounting(baseline, newer);
  });

  it('preserves onError 4007 and onLeave 1000 for takeover by another instance', async () => {
    const member = await seedWorldMember();
    const baseline = await playerGauge();
    const older = await join(member.token, instance, 2);
    const newer = await join(member.token, otherInstance, 1);

    await waitFor(() => older.leaves.length > 0, 'other instance took over');
    expect(older.errors).toEqual([{ code: 4007, reason: 'session_taken_over' }]);
    expect(older.leaves).toEqual([1000]);
    expectSolePlayer(member, newer);
    await expectGaugeAccounting(baseline, newer);
  });
});
