import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParticipantInfo, ParticipantPermission, TrackSource } from 'livekit-server-sdk';
import { avSessionMetadata, avSessionRef } from './avSessionRef.js';
import {
  createDndPublishEnforcer,
  type DndPublishEnforcer,
  type DndPublishEnforcerOptions,
} from './dndPublishEnforcer.js';

vi.mock('../../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../api/utils/authHelpers.js', () => ({ getJwtSecret: () => 'dnd-unit-test-secret' }));
import { logger } from '../../logger.js';

const created: DndPublishEnforcer[] = [];

function fixture(canPublish = true) {
  const participant = new ParticipantInfo({
    identity: 'user',
    metadata: avSessionMetadata('login'),
    permission: new ParticipantPermission({
      canPublish,
      canSubscribe: true,
      canPublishData: true,
      canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA],
      canUpdateMetadata: true,
    }),
  });
  const getParticipant = vi.fn((_room: string, _identity: string) =>
    Promise.resolve(participant as ParticipantInfo | null),
  );
  const updatePermission = vi.fn(
    (_room: string, _identity: string, permission: ParticipantPermission): Promise<'updated' | 'absent'> => {
      participant.permission = permission;
      return Promise.resolve('updated');
    },
  );
  return { participant, getParticipant, updatePermission };
}

function enforcer(admin: ReturnType<typeof fixture>, options: Partial<DndPublishEnforcerOptions> = {}) {
  const result = createDndPublishEnforcer({ admin, resolve: () => true, ...options });
  created.push(result);
  return result;
}

const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(async () => {
  for (const next of created.splice(0)) await next.stop();
  vi.useRealTimers();
});

describe('DND publish enforcer', () => {
  it('revokes publishing while preserving every other permission and the original snapshot', async () => {
    const admin = fixture();
    const original = admin.participant.permission!;
    const resolve = vi.fn(() => true);
    const sync = enforcer(admin, { resolve });
    expect(sync.request('acme', 'user')).toBe(true);
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledWith('acme:world', 'user');
    expect(resolve).toHaveBeenCalledWith('acme', 'user', avSessionRef('login'));
    expect(admin.updatePermission).toHaveBeenCalledWith('acme:world', 'user', expect.any(ParticipantPermission));
    expect(admin.participant.permission).toEqual(
      new ParticipantPermission({
        canPublish: false,
        canSubscribe: true,
        canPublishData: true,
        canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA],
        canUpdateMetadata: true,
      }),
    );
    expect(original.canPublish).toBe(true);
    expect(sync.pendingCount()).toBe(0);
  });
  it('restores publishing when DND ends', async () => {
    const admin = fixture(false);
    const sync = enforcer(admin, { resolve: () => false });
    sync.request('acme', 'user');
    await flush();
    expect(admin.participant.permission!.canPublish).toBe(true);
  });
  it('does not replace permissions that already match', async () => {
    const admin = fixture(false);
    const sync = enforcer(admin);
    sync.request('acme', 'user');
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(1);
    expect(admin.updatePermission).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(0);
  });
  it('rechecks absent participants at each configured gap and then finishes', async () => {
    const admin = fixture();
    admin.getParticipant.mockResolvedValue(null);
    const sync = enforcer(admin, { absentRecheckMs: [1000, 3000, 10000] });
    sync.request('acme', 'user');
    await flush();
    for (const [index, gap] of [1000, 3000, 10000].entries()) {
      await vi.advanceTimersByTimeAsync(gap - 1);
      expect(admin.getParticipant).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(admin.getParticipant).toHaveBeenCalledTimes(index + 2);
    }
    expect(sync.pendingCount()).toBe(0);
    expect(admin.updatePermission).not.toHaveBeenCalled();
  });
  it.each(['read', 'write', 'missing permission'])('retries %s failures with bounded backoff', async (failure) => {
    const admin = fixture();
    if (failure === 'read') admin.getParticipant.mockRejectedValue(new Error('offline'));
    if (failure === 'write') admin.updatePermission.mockRejectedValue(new Error('offline'));
    if (failure === 'missing permission') admin.participant.permission = undefined;
    const sync = enforcer(admin, { retryMs: [500, 1000] });
    sync.request('acme', 'user');
    await flush();
    await vi.advanceTimersByTimeAsync(499);
    expect(admin.getParticipant).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(admin.getParticipant).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(admin.getParticipant).toHaveBeenCalledTimes(3);
    expect(sync.pendingCount()).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'av.dnd_publish_gave_up' }));
  });
  it.each(['failed', 'absent'])('renews the full %s retry budget on a new request', async (outcome) => {
    const admin = fixture();
    if (outcome === 'failed') admin.getParticipant.mockRejectedValue(new Error('offline'));
    else admin.getParticipant.mockResolvedValue(null);
    const sync = enforcer(admin, { retryMs: [500, 1000], absentRecheckMs: [500, 1000] });
    sync.request('acme', 'user');
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(admin.getParticipant).toHaveBeenCalledTimes(2);
    sync.request('acme', 'user');
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(499);
    expect(admin.getParticipant).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(admin.getParticipant).toHaveBeenCalledTimes(4);
    expect(sync.pendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(admin.getParticipant).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(admin.getParticipant).toHaveBeenCalledTimes(5);
    expect(sync.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('resolves DND only after the participant read completes', async () => {
    const admin = fixture();
    let release!: (value: ParticipantInfo) => void;
    admin.getParticipant.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    let dnd = true;
    const sync = enforcer(admin, { resolve: () => dnd });
    sync.request('acme', 'user');
    await flush();
    dnd = false;
    release(admin.participant);
    await flush();
    expect(admin.updatePermission).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(0);
  });
  it('rechecks at the absence gap when the participant disappears during the write', async () => {
    const admin = fixture();
    admin.updatePermission.mockResolvedValueOnce('absent');
    const sync = enforcer(admin, { retryMs: [500], absentRecheckMs: [1000] });
    sync.request('acme', 'user');
    await flush();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(admin.getParticipant).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(admin.getParticipant).toHaveBeenCalledTimes(3);
    expect(admin.participant.permission!.canPublish).toBe(false);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(sync.pendingCount()).toBe(0);
  });
  it('runs again with the newest state after a request during an in-flight write', async () => {
    const admin = fixture();
    let release!: () => void;
    admin.updatePermission.mockImplementationOnce(async (_room, _identity, permission) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      admin.participant.permission = permission;
      return 'updated';
    });
    let dnd = true;
    const sync = enforcer(admin, { resolve: () => dnd });
    sync.request('acme', 'user');
    await flush();
    dnd = false;
    sync.request('acme', 'user');
    release();
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(4);
    expect(admin.participant.permission!.canPublish).toBe(true);
    expect(admin.updatePermission).toHaveBeenCalledTimes(2);
  });
  it('wakes an absent recheck immediately when requested again', async () => {
    const admin = fixture();
    admin.getParticipant.mockResolvedValueOnce(null);
    const sync = enforcer(admin);
    sync.request('acme', 'user');
    await flush();
    sync.request('acme', 'user');
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(3);
    expect(admin.participant.permission!.canPublish).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('retries asynchronous policy failures without changing permissions', async () => {
    const admin = fixture();
    const sync = enforcer(admin, {
      resolve: () => Promise.reject(new Error('database offline')),
    });
    sync.request('acme', 'user');
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(1);
    expect(admin.updatePermission).not.toHaveBeenCalled();
    expect(sync.pendingCount()).toBe(1);
  });
  it('ignores every reserved identity', async () => {
    const admin = fixture();
    const sync = enforcer(admin);
    for (const identity of ['npc-agent', 'svc-transcriber', 'probe'])
      expect(sync.request('acme', identity)).toBe(false);
    await flush();
    expect(admin.getParticipant).not.toHaveBeenCalled();
  });
  it('stops sleepers and accepts no further requests', async () => {
    const admin = fixture();
    admin.getParticipant.mockResolvedValue(null);
    const sync = enforcer(admin);
    sync.request('acme', 'user');
    await flush();
    await sync.stop();
    expect(sync.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(sync.request('acme', 'other')).toBe(false);
    await vi.advanceTimersByTimeAsync(30000);
    expect(admin.getParticipant).toHaveBeenCalledTimes(1);
  });
  it('rejects overflow while retaining existing work', async () => {
    const admin = fixture();
    admin.getParticipant.mockResolvedValue(null);
    const sync = enforcer(admin, { maxEntries: 1 });
    expect(sync.request('acme', 'user')).toBe(true);
    expect(sync.request('acme', 'other')).toBe(false);
    expect(sync.pendingCount()).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'av.dnd_publish_overflow' }));
    await flush();
  });
  it('limits concurrent passes and wakes queued work on stop', async () => {
    const admin = fixture();
    const releases: Array<() => void> = [];
    admin.getParticipant.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve(null));
        }),
    );
    const sync = enforcer(admin, { maxConcurrent: 2 });
    for (let i = 0; i < 5; i++) sync.request('acme', `user-${i}`);
    await flush();
    expect(admin.getParticipant).toHaveBeenCalledTimes(2);
    const stopping = sync.stop();
    releases.forEach((release) => release());
    await stopping;
    expect(admin.getParticipant).toHaveBeenCalledTimes(2);
    expect(sync.pendingCount()).toBe(0);
  });
});

it('never restores publishing above the token endpoint ceiling', async () => {
  const admin = fixture(false);
  admin.participant.metadata = JSON.stringify({ sessionRef: avSessionRef('login'), canPublish: false });
  const sync = enforcer(admin, { resolve: () => false });
  sync.request('acme', 'user');
  await flush();
  expect(admin.participant.permission?.canPublish).toBe(false);
  expect(admin.updatePermission).not.toHaveBeenCalled();
});

it('repairs a successor that joins during a permission write using its own session decision', async () => {
  const admin = fixture();
  admin.participant.sid = 'old';
  const successor = new ParticipantInfo({
    sid: 'new',
    metadata: avSessionMetadata('successor'),
    permission: new ParticipantPermission({ canPublish: false }),
  });
  admin.updatePermission.mockImplementationOnce(() => {
    admin.getParticipant.mockResolvedValue(successor);
    return Promise.resolve('updated');
  });
  const sync = enforcer(admin, { resolve: (_slug, _identity, ref) => ref === avSessionRef('login') });
  sync.request('acme', 'user');
  await flush();
  expect(admin.updatePermission).toHaveBeenLastCalledWith(
    'acme:world',
    'user',
    expect.objectContaining({ canPublish: true }),
  );
  expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'av.dnd_publish_sid_changed' }));
});

it('serves high-priority waiters first and evicts a waiting normal entry on overload', async () => {
  const admin = fixture();
  let release!: () => void;
  admin.getParticipant.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(null);
      }),
  );
  const sync = enforcer(admin, { maxConcurrent: 1, maxEntries: 3, absentRecheckMs: [] });
  sync.request('acme', 'active');
  sync.request('acme', 'normal-1');
  sync.request('acme', 'normal-2');
  const accepted = sync.request('acme', 'urgent', 'high');
  await flush();
  release();
  expect(accepted).toBe(true);
  await flush();
  expect(admin.getParticipant.mock.calls.map((call) => call[1])).toEqual(['active', 'urgent', 'urgent', 'normal-2']);
});

it('admits urgent work even when every capacity entry is active or high priority', async () => {
  const admin = fixture();
  const sync = enforcer(admin, { maxEntries: 1 });
  sync.request('acme', 'first', 'high');
  expect(sync.request('acme', 'second', 'high')).toBe(true);
  await flush();
});
