import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ParticipantInfo, ParticipantPermission } from 'livekit-server-sdk';
import { createDndPublishEnforcer, type DndPublishEnforcer } from './dndPublishEnforcer.js';
import { dndPublishPending, dndPublishQueueEvents, dndPublishResults } from '../../metrics.js';
vi.mock('../../logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));
const created: DndPublishEnforcer[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  dndPublishPending.reset();
  dndPublishQueueEvents.reset();
  dndPublishResults.reset();
});
afterEach(async () => {
  for (const sync of created.splice(0)) await sync.stop();
  vi.useRealTimers();
});
function fixture(maxEntries = 8) {
  const getParticipant = vi.fn((_room: string, _identity: string): Promise<ParticipantInfo | null> =>
    Promise.resolve(null),
  );
  const sync = createDndPublishEnforcer({
    admin: { getParticipant, updatePermission: () => Promise.resolve('updated') },
    resolve: () => true,
    maxConcurrent: 1,
    maxEntries,
    retryMs: [],
    absentRecheckMs: [],
  });
  created.push(sync);
  return { sync, getParticipant };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
it('orders urgent waiters ahead of normal waiters and promotes repeated requests', async () => {
  const { sync, getParticipant } = fixture();
  let release!: () => void;
  getParticipant.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(null);
      }),
  );
  sync.request('acme', 'active');
  sync.request('acme', 'normal');
  sync.request('acme', 'promoted');
  sync.request('acme', 'promoted', 'high');
  sync.request('acme', 'urgent', 'high');
  await flush();
  const pending = (await dndPublishPending.get()).values[0].value;
  release();
  await flush();
  expect(pending).toBe(4);
  expect(getParticipant.mock.calls.map((call) => call[1])).toEqual(['active', 'promoted', 'urgent', 'normal']);
  expect((await dndPublishPending.get()).values[0].value).toBe(0);
  expect((await dndPublishResults.get()).values).toContainEqual(
    expect.objectContaining({ labels: { result: 'absent' }, value: 4 }),
  );
});
it('counts rejected, displaced and accepted urgent overflow separately', async () => {
  const { sync, getParticipant } = fixture(2);
  let release!: () => void;
  getParticipant.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(null);
      }),
  );
  sync.request('acme', 'active');
  sync.request('acme', 'normal');
  const rejected = sync.request('acme', 'rejected');
  const displaced = sync.request('acme', 'urgent', 'high');
  const overflow = sync.request('acme', 'overflow', 'high');
  await flush();
  release();
  expect([rejected, displaced, overflow]).toEqual([false, true, true]);
  await flush();
  const values = (await dndPublishQueueEvents.get()).values;
  for (const result of ['rejected', 'displaced', 'urgent_overflow'])
    expect(values).toContainEqual(expect.objectContaining({ labels: { result }, value: 1 }));
  expect(getParticipant.mock.calls.map((call) => call[1])).toEqual(['active', 'urgent', 'overflow']);
});
it('counts successful and failed passes, including retry exhaustion', async () => {
  const { sync, getParticipant } = fixture();
  getParticipant.mockResolvedValueOnce(
    new ParticipantInfo({ permission: new ParticipantPermission({ canPublish: false }) }),
  );
  sync.request('acme', 'done');
  await flush();
  getParticipant.mockRejectedValueOnce(new Error('offline'));
  sync.request('acme', 'failure');
  await flush();
  const values = (await dndPublishResults.get()).values;
  for (const result of ['done', 'failed', 'gave_up'])
    expect(values).toContainEqual(expect.objectContaining({ labels: { result }, value: 1 }));
  expect((await dndPublishPending.get()).values[0].value).toBe(0);
});
