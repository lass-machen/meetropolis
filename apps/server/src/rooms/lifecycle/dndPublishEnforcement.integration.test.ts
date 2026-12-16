import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { AudioSource, LocalAudioTrack, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import type { Client } from '@colyseus/core';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { WorldRoom, WorldState, Player } from '../WorldRoom.js';
import { createPrismaClient } from '../../db.js';
import { seedTenant, seedMember, cleanupTenants } from '../../testUtils/worldSeed.js';
import { registerLivekitDndWebhook } from '../../api/routes/livekitDndWebhook.js';
import { dndPrisma, persistDndForPresence, persistSessionDnd } from './dndPersistence.js';
import { handleDndStatus } from '../handlers/dndHandler.js';
import { mapLivekitUrlToHttp } from '../audioZones/livekitAdmin.js';
import { connectParticipant, disconnectAll, mintServiceToken, sfuConfig } from '../../testUtils/sfuHarness.js';
import { avSessionMetadata } from './avSessionRef.js';
import { ensureDndPublishEnforcement, requestDndPublishSync, stopDndPublishEnforcement } from './dndPublishEnforcer.js';
import { worldLivekitRoomName } from './dndPublishPolicy.js';

// A teststack slot server shares the SFU with this test and treats every
// `<slug>:world` room as its own: on a LiveKit webhook or a reconciler round it
// cannot bind the participants of this process to a login, so it revokes and
// removes them. The enforcer and webhook under test therefore use a private
// room namespace that no server acts on.
const privateRooms = vi.hoisted(() => ({ suffix: ':world-itest' }));
vi.mock('./dndPublishPolicy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dndPublishPolicy.js')>()),
  worldLivekitRoomName: (slug: string) => `${slug}${privateRooms.suffix}`,
}));
vi.mock('./avAccessReconciler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./avAccessReconciler.js')>()),
  parseWorldSlug: (roomName: string) =>
    roomName.endsWith(privateRooms.suffix) ? roomName.slice(0, -privateRooms.suffix.length) : null,
}));

const previousRooms = globalThis.activeWorldRooms;
const tracks: LocalAudioTrack[] = [];
const sources: AudioSource[] = [];
const prisma = createPrismaClient();
const tenants: string[] = [];
beforeAll(async () => {
  const policy = await vi.importActual<typeof import('./dndPublishPolicy.js')>('./dndPublishPolicy.js');
  const server = await vi.importActual<typeof import('./avAccessReconciler.js')>('./avAccessReconciler.js');
  // The mocks above replace this production naming contract, so assert it on the originals.
  expect(server.parseWorldSlug(policy.worldLivekitRoomName('acme')), 'production world room naming').toBe('acme');
  expect(
    server.parseWorldSlug(worldLivekitRoomName('acme')),
    'slot server isolation broken: a server would treat the private test rooms as world rooms',
  ).toBeNull();
});
afterAll(async () => {
  await prisma.$disconnect();
  await dndPrisma().$disconnect();
});

function microphone(name: string): LocalAudioTrack {
  const source = new AudioSource(48000, 1);
  sources.push(source);
  const track = LocalAudioTrack.createAudioTrack(name, source);
  tracks.push(track);
  return track;
}

async function waitForPermission(
  admin: RoomServiceClient,
  room: string,
  identity: string,
  canPublish: boolean,
  trackCount?: number,
) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const participant = await admin.getParticipant(room, identity);
    if (
      participant.permission?.canPublish === canPublish &&
      (canPublish || participant.tracks.length === 0) &&
      (trackCount === undefined || participant.tracks.length === trackCount)
    )
      return participant;
    if (Date.now() >= deadline)
      throw new Error(`DND publish enforcement did not reach canPublish=${canPublish} within 10 seconds`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

afterEach(async () => {
  await stopDndPublishEnforcement();
  globalThis.activeWorldRooms = previousRooms;
  await disconnectAll();
  for (const track of tracks.splice(0)) await track.close(false);
  for (const source of sources.splice(0)) await source.close();
  await cleanupTenants(prisma, tenants.splice(0));
});

it('removes a published microphone, rejects republishing in DND, and permits publishing when DND ends', async () => {
  const { url, apiKey, apiSecret } = sfuConfig();
  const admin = new RoomServiceClient(mapLivekitUrlToHttp(url), apiKey, apiSecret, { requestTimeout: 5 });
  const { world, member, roomName } = await durableWorld();
  const identity = member.userId;
  const sessionId = member.sessionId;
  const metadata = avSessionMetadata(sessionId);
  const rtcRoom = await connectParticipant(await mintServiceToken(roomName, identity, { metadata }));
  const local = rtcRoom.localParticipant;
  if (!local) throw new Error('Connected SFU room has no local participant');
  const options = new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE });
  await local.publishTrack(microphone('before-dnd'), options);
  const before = await waitForPermission(admin, roomName, identity, true, 1);
  expect(before.permission?.canPublish).toBe(true);
  expect(before.tracks).toHaveLength(1);
  globalThis.activeWorldRooms = new Set([world]);
  ensureDndPublishEnforcement();
  const client = { sessionId: 'world-sid' } as Client;

  handleDndStatus(world, client, { dnd: true });
  const denied = await waitForPermission(admin, roomName, identity, false);
  expect(denied.tracks).toHaveLength(0);
  expect(denied.metadata).toBe(metadata);
  expect(denied.permission?.canSubscribe).toBe(before.permission?.canSubscribe);
  await expect(local.publishTrack(microphone('denied-during-dnd'), options)).rejects.toBeDefined();

  handleDndStatus(world, client, { dnd: false });
  await waitForPermission(admin, roomName, identity, true);
  await local.publishTrack(microphone('after-dnd'), options);
  const restored = await waitForPermission(admin, roomName, identity, true, 1);
  expect(restored.permission?.canPublish).toBe(true);
  expect(restored.tracks).toHaveLength(1);
  expect(restored.metadata).toBe(metadata);
}, 60000);

async function durableWorld() {
  const tenant = await seedTenant(prisma);
  tenants.push(tenant.id);
  const member = await seedMember(prisma, tenant.id);
  const world = new WorldRoom();
  world.setState(new WorldState());
  const player = new Player();
  player.identity = member.userId;
  player.mapId = 'office';
  world.state.players.set('world-sid', player);
  world.worldAccess.register('world-sid', {
    identity: member.userId,
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    authSessionId: member.sessionId,
    isNpc: false,
    zonePrivacyVersion: 1,
  });
  return { world, tenant, member, roomName: worldLivekitRoomName(tenant.slug) };
}

async function signedWebhook(event: string, roomName: string, identity: string) {
  const { apiKey, apiSecret } = sfuConfig();
  const body = JSON.stringify({ event, room: { name: roomName }, participant: { identity } });
  const token = new AccessToken(apiKey, apiSecret);
  token.sha256 = createHash('sha256').update(body).digest('base64');
  const app = express();
  registerLivekitDndWebhook(app);
  return request(app)
    .post('/internal/livekit/webhook')
    .set('Content-Type', 'application/webhook+json')
    .set('Authorization', await token.toJwt())
    .send(body);
}

it.each(['participant_joined', 'track_published'])(
  'closes the old-token join window through signed %s after absent rechecks expire',
  async (event) => {
    const { world, member, roomName } = await durableWorld();
    const { url, apiKey, apiSecret } = sfuConfig();
    const admin = new RoomServiceClient(mapLivekitUrlToHttp(url), apiKey, apiSecret);
    const oldToken = await mintServiceToken(roomName, member.userId, { metadata: avSessionMetadata(member.sessionId) });
    globalThis.activeWorldRooms = new Set([world]);
    ensureDndPublishEnforcement();
    handleDndStatus(world, { sessionId: 'world-sid' } as Client, { dnd: true });
    expect(await persistDndForPresence(world, 'world-sid')).toBe(true);
    // The production absence net ends after 1 + 3 + 10 seconds.
    await new Promise((resolve) => setTimeout(resolve, 15500));
    const rtc = await connectParticipant(oldToken);
    if (!rtc.localParticipant) throw new Error('Missing local participant');
    await rtc.localParticipant.publishTrack(
      microphone('old-token'),
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );
    expect((await waitForPermission(admin, roomName, member.userId, true, 1)).tracks).toHaveLength(1);
    expect((await signedWebhook(event, roomName, member.userId)).status).toBe(204);
    expect((await waitForPermission(admin, roomName, member.userId, false)).tracks).toHaveLength(0);
  },
  45000,
);

it('revokes publishing from durable DND after all process-local presence is lost', async () => {
  const { member, tenant, roomName } = await durableWorld();
  expect(await persistSessionDnd(member.sessionId, tenant.id, true)).toBe(true);
  globalThis.activeWorldRooms = new Set();
  const { url, apiKey, apiSecret } = sfuConfig();
  const admin = new RoomServiceClient(mapLivekitUrlToHttp(url), apiKey, apiSecret);
  const rtc = await connectParticipant(
    await mintServiceToken(roomName, member.userId, { metadata: avSessionMetadata(member.sessionId) }),
  );
  if (!rtc.localParticipant) throw new Error('Missing local participant');
  await rtc.localParticipant.publishTrack(
    microphone('before-restart-sync'),
    new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
  );
  expect((await waitForPermission(admin, roomName, member.userId, true, 1)).permission?.canPublish).toBe(true);
  ensureDndPublishEnforcement();
  expect(requestDndPublishSync(tenant.slug, member.userId)).toBe(true);
  expect((await waitForPermission(admin, roomName, member.userId, false)).tracks).toHaveLength(0);
}, 30000);
