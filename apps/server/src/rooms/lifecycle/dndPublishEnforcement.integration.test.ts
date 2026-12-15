import { randomUUID } from 'node:crypto';
import { AudioSource, LocalAudioTrack, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import type { Client } from '@colyseus/core';
import { afterEach, expect, it } from 'vitest';
import { RoomServiceClient } from 'livekit-server-sdk';
import type { WorldRoom } from '../WorldRoom.js';
import { handleDndStatus } from '../handlers/dndHandler.js';
import { mapLivekitUrlToHttp } from '../audioZones/livekitAdmin.js';
import { connectParticipant, disconnectAll, mintServiceToken, sfuConfig } from '../../testUtils/sfuHarness.js';
import { avSessionMetadata } from './avSessionRef.js';
import { ensureDndPublishEnforcement, stopDndPublishEnforcement } from './dndPublishEnforcer.js';

const previousRooms = globalThis.activeWorldRooms;
const tracks: LocalAudioTrack[] = [];
const sources: AudioSource[] = [];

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
});

it('removes a published microphone, rejects republishing in DND, and permits publishing when DND ends', async () => {
  const { url, apiKey, apiSecret } = sfuConfig();
  const admin = new RoomServiceClient(mapLivekitUrlToHttp(url), apiKey, apiSecret, { requestTimeout: 5 });
  const slug = `dnd-${randomUUID()}`;
  const identity = randomUUID();
  const sessionId = randomUUID();
  const roomName = `${slug}:world`;
  const metadata = avSessionMetadata(sessionId);
  const rtcRoom = await connectParticipant(await mintServiceToken(roomName, identity, { metadata }));
  const local = rtcRoom.localParticipant;
  if (!local) throw new Error('Connected SFU room has no local participant');
  const options = new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE });
  await local.publishTrack(microphone('before-dnd'), options);
  const before = await waitForPermission(admin, roomName, identity, true, 1);
  expect(before.permission?.canPublish).toBe(true);
  expect(before.tracks).toHaveLength(1);
  const player = { identity, isNpc: false, dnd: false, mapId: 'office' };
  const world = {
    state: { players: new Map([['world-sid', player]]) },
    worldAccess: { entryFor: () => ({ tenantSlug: slug, userId: identity, authSessionId: sessionId }) },
    clients: [],
  } as unknown as WorldRoom;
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
