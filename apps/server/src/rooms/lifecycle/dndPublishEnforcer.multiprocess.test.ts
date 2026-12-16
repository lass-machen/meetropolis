import { afterEach, expect, it, vi } from 'vitest';
import { ParticipantInfo, ParticipantPermission } from 'livekit-server-sdk';
import type { WorldRoom } from '../WorldRoom.js';
import { avSessionMetadata } from './avSessionRef.js';
import { createDndPublishEnforcer } from './dndPublishEnforcer.js';

const findSessions = vi.hoisted(() => vi.fn());
vi.mock('../../db.js', () => ({ createPrismaClient: () => ({ session: { findMany: findSessions } }) }));
vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'dnd-multiprocess-fixed-value' }));

afterEach(() => {
  globalThis.activeWorldRooms = undefined;
});

/** One SFU participant, seen by every server process. */
function sfu(canPublish: boolean) {
  const participant = new ParticipantInfo({
    identity: 'user',
    metadata: avSessionMetadata('login'),
    permission: new ParticipantPermission({ canPublish }),
  });
  return {
    participant,
    getParticipant: vi.fn(() => Promise.resolve(participant as ParticipantInfo | null)),
    updatePermission: vi.fn((_room: string, _identity: string, permission: ParticipantPermission) => {
      participant.permission = permission;
      return Promise.resolve('updated' as const);
    }),
  };
}

function presenceRoom(dnd: boolean): WorldRoom {
  return {
    state: { players: new Map([['sid', { identity: 'user', isNpc: false, dnd }]]) },
    worldAccess: { entryFor: () => ({ userId: 'user', tenantSlug: 'acme', authSessionId: 'login' }) },
  } as unknown as WorldRoom;
}

/** One sync pass with the production policy; the registry decides which process this is. */
async function sync(admin: ReturnType<typeof sfu>, rooms: WorldRoom[]): Promise<void> {
  globalThis.activeWorldRooms = new Set(rooms);
  const enforcer = createDndPublishEnforcer({ admin });
  enforcer.request('acme', 'user');
  await vi.waitFor(() => expect(enforcer.pendingCount()).toBe(0));
  await enforcer.stop();
}

function durableDnd(dnd: boolean): void {
  findSessions.mockResolvedValue([{ id: 'login', avDoNotDisturb: dnd ? [{ tenantId: 'tenant' }] : [] }]);
}

it('never grants publishing from the database alone', async () => {
  durableDnd(false);
  const admin = sfu(false);
  await sync(admin, []);
  expect(admin.getParticipant).toHaveBeenCalledTimes(1);
  expect(admin.updatePermission).not.toHaveBeenCalled();
  expect(admin.participant.permission?.canPublish).toBe(false);
});

it('revokes publishing from the database alone', async () => {
  durableDnd(true);
  const admin = sfu(true);
  await sync(admin, []);
  expect(admin.participant.permission?.canPublish).toBe(false);
});

it('grants again from the presence process after DND ends there', async () => {
  durableDnd(true);
  const admin = sfu(true);
  await sync(admin, []);
  expect(admin.participant.permission?.canPublish).toBe(false);
  // The durable row still says DND: the live presence decides.
  await sync(admin, [presenceRoom(false)]);
  expect(admin.participant.permission?.canPublish).toBe(true);
});
