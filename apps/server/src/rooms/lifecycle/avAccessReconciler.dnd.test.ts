import { afterEach, expect, it, vi } from 'vitest';
import { ParticipantInfo, ParticipantPermission } from 'livekit-server-sdk';
import type { WorldRoom } from '../WorldRoom.js';
import { avSessionMetadata } from './avSessionRef.js';

const mocks = vi.hoisted(() => ({
  listRooms: vi.fn(),
  listParticipants: vi.fn(),
  request: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('livekit-server-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('livekit-server-sdk')>()),
  RoomServiceClient: class {
    listRooms = mocks.listRooms;
    listParticipants = mocks.listParticipants;
  },
}));
vi.mock('./dndPublishEnforcer.js', () => ({ requestDndPublishSync: mocks.request }));
vi.mock('./avPendingRevocations.js', () => ({
  enqueueAvRevocation: mocks.remove,
  ensureAvPendingRevocations: vi.fn(),
}));
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'dnd-reconciler-test-secret' }));
import { startAvAccessReconciler } from './avAccessReconciler.js';

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  globalThis.activeWorldRooms = undefined;
});

function participant(identity: string, canPublish: boolean) {
  return new ParticipantInfo({
    identity,
    metadata: avSessionMetadata(identity),
    permission: new ParticipantPermission({ canPublish }),
  });
}

it('reconciles mismatches only for session-bound users who retain tenant access', async () => {
  vi.stubEnv('LIVEKIT_URL', 'ws://127.0.0.1:9');
  vi.stubEnv('LIVEKIT_API_KEY', 'test-key');
  vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret');
  mocks.listRooms.mockResolvedValue([{ name: 'acme:world' }]);
  const users = ['deny', 'restore', 'matching', 'absent', 'removed', 'expired', 'ceiling'];
  mocks.listParticipants.mockResolvedValue(
    users.map((user) => {
      const next = participant(user, user !== 'restore' && user !== 'ceiling');
      if (user === 'ceiling') next.metadata = JSON.stringify({ ...JSON.parse(next.metadata), canPublish: false });
      return next;
    }),
  );
  globalThis.activeWorldRooms = new Set([
    {
      state: {
        players: new Map(
          users
            .filter((user) => user !== 'absent')
            .map((user) => [
              user,
              { identity: user, dnd: user !== 'restore' && user !== 'matching' && user !== 'ceiling', isNpc: false },
            ]),
        ),
      },
      worldAccess: { entryFor: (sid: string) => ({ userId: sid, tenantSlug: 'acme', authSessionId: sid }) },
    } as unknown as WorldRoom,
  ]);
  const prisma = {
    tenant: {
      findMany: vi.fn().mockResolvedValue([{ id: 'tenant', slug: 'acme' }]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    session: {
      findMany: vi.fn().mockResolvedValue(
        users
          .filter((user) => user !== 'expired')
          .map((user) => ({
            id: user,
            userId: user,
            avDoNotDisturb: user === 'absent' ? [{ tenantId: 'tenant' }] : [],
          })),
      ),
    },
    membership: {
      findUnique: vi.fn((args: { where: { tenantId_userId: { userId: string } } }) =>
        Promise.resolve(args.where.tenantId_userId.userId === 'removed' ? null : { role: 'member', expiresAt: null }),
      ),
    },
  } as unknown as Parameters<typeof startAvAccessReconciler>[0];
  const reconciler = startAvAccessReconciler(prisma);
  try {
    await reconciler.runRound();
    expect(mocks.request.mock.calls).toEqual([
      ['acme', 'deny'],
      ['acme', 'restore'],
      ['acme', 'absent'],
    ]);
    expect(mocks.remove.mock.calls).toEqual([
      ['acme:world', 'expired'],
      ['acme:world', 'removed'],
    ]);
  } finally {
    await reconciler.stop();
  }
});

it('applies durable DND only to the tenant it was set in', async () => {
  vi.stubEnv('LIVEKIT_URL', 'ws://127.0.0.1:9');
  vi.stubEnv('LIVEKIT_API_KEY', 'unit-value');
  vi.stubEnv('LIVEKIT_API_SECRET', 'unit-value');
  mocks.listRooms.mockResolvedValue([{ name: 'alpha:world' }, { name: 'beta:world' }]);
  mocks.listParticipants.mockImplementation(() => Promise.resolve([participant('user', true)]));
  const prisma = {
    tenant: {
      findMany: vi.fn().mockResolvedValue([
        { id: 'tenant-a', slug: 'alpha' },
        { id: 'tenant-b', slug: 'beta' },
      ]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    session: {
      findMany: vi.fn().mockResolvedValue([{ id: 'user', userId: 'user', avDoNotDisturb: [{ tenantId: 'tenant-b' }] }]),
    },
    membership: { findUnique: vi.fn().mockResolvedValue({ role: 'member', expiresAt: null }) },
  } as unknown as Parameters<typeof startAvAccessReconciler>[0];
  const reconciler = startAvAccessReconciler(prisma);
  try {
    await reconciler.runRound();
    expect(mocks.request.mock.calls).toEqual([['beta', 'user']]);
    expect(mocks.remove).not.toHaveBeenCalled();
  } finally {
    await reconciler.stop();
  }
});
