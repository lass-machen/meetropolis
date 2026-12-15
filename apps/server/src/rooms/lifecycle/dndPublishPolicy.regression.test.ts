import { describe, expect, it, vi } from 'vitest';
import { avSessionRef } from './avSessionRef.js';
import { resolveParticipantDnd, resolveDndPublish } from './dndPublishPolicy.js';
const findSessions = vi.hoisted(() => vi.fn());
vi.mock('../../db.js', () => ({ createPrismaClient: () => ({ session: { findMany: findSessions } }) }));
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'policy-test-secret' }));

describe('session-bound durable DND policy', () => {
  it('uses the database after local presence is lost', async () => {
    expect(await resolveParticipantDnd([], avSessionRef('a'), () => Promise.resolve(true))).toBe(true);
    await expect(resolveParticipantDnd([], avSessionRef('a'), () => Promise.resolve(false))).resolves.toBe(false);
  });
  it('does not let login B override login A after a takeover', async () => {
    expect(
      await resolveParticipantDnd([{ authSessionId: 'b', dnd: false }], avSessionRef('a'), () => Promise.resolve(true)),
    ).toBe(true);
  });
  it('lets matching presences decide without a database read', async () => {
    const load = vi.fn(() => Promise.reject(new Error('offline')));
    await expect(resolveParticipantDnd([{ authSessionId: 'a', dnd: false }], avSessionRef('a'), load)).resolves.toBe(
      false,
    );
    expect(load).not.toHaveBeenCalled();
  });
  it('fails closed without a session reference or a living session', async () => {
    await expect(resolveParticipantDnd([{ authSessionId: 'b', dnd: false }], null)).resolves.toBe(true);
    await expect(resolveParticipantDnd([], avSessionRef('dead'))).resolves.toBe(true);
  });
  it('propagates database failures for the sync retry', async () => {
    await expect(
      resolveParticipantDnd([], avSessionRef('a'), () => Promise.reject(new Error('offline'))),
    ).rejects.toThrow('offline');
  });
});

it('loads only live sessions of the subject with tenant-scoped durable DND', async () => {
  findSessions.mockResolvedValue([{ id: 'a', avDoNotDisturb: [{ tenantId: 'tenant' }] }]);
  expect(await resolveDndPublish('acme', 'user', avSessionRef('a'))).toBe(true);
  expect(findSessions).toHaveBeenLastCalledWith({
    where: { userId: 'user', expiresAt: { gt: expect.any(Date) } },
    select: { id: true, avDoNotDisturb: { where: { tenant: { slug: 'acme' } }, select: { tenantId: true } } },
  });
  findSessions.mockResolvedValue([{ id: 'a', avDoNotDisturb: [] }]);
  expect(await resolveDndPublish('acme', 'user', avSessionRef('a'))).toBe(false);
  expect(await resolveDndPublish('acme', 'user', avSessionRef('other'))).toBe(true);
  findSessions.mockResolvedValue([]);
  expect(await resolveDndPublish('acme', 'user', avSessionRef('a'))).toBe(true);
  findSessions.mockRejectedValue(new Error('database offline'));
  await expect(resolveDndPublish('acme', 'user', avSessionRef('a'))).rejects.toThrow('database offline');
});
