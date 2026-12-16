import { afterEach, expect, it, vi } from 'vitest';
import { createDndPersistence } from './dndPersistence.js';
import { dndPersistFailures } from '../../metrics.js';
vi.mock('../../logger.js', () => ({ logger: { warn: vi.fn() } }));
afterEach(() => vi.useRealTimers());

it('serializes rapid toggles per session and tenant, without blocking other sessions', async () => {
  const writes: string[] = [];
  let release!: () => void;
  const persist = createDndPersistence(async (session, tenant, dnd) => {
    if (session === 'a' && dnd)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    writes.push(`${session}/${tenant}/${dnd}`);
  });
  const first = persist('a', 't', true);
  const second = persist('a', 't', false);
  await persist('b', 't', true);
  const intermediate = [...writes];
  release();
  await Promise.all([first, second]);
  expect(intermediate).toEqual(['b/t/true']);
  expect(writes).toEqual(['b/t/true', 'a/t/true', 'a/t/false']);
});

it('bounds retries, counts failed writes and lets the next toggle proceed', async () => {
  vi.useFakeTimers();
  dndPersistFailures.reset();
  let calls = 0;
  const persist = createDndPersistence(
    (_session, _tenant, dnd) => {
      calls++;
      return dnd ? Promise.reject(new Error('offline')) : Promise.resolve();
    },
    [10, 20],
  );
  const first = persist('a', 't', true);
  const next = persist('a', 't', false);
  await vi.runAllTimersAsync();
  expect(await first).toBe(false);
  expect(await next).toBe(true);
  expect(calls).toBe(4);
  expect((await dndPersistFailures.get()).values[0]?.value).toBe(3);
});

it('logs the failure class of a write without its message', async () => {
  const { logger } = await import('../../logger.js');
  vi.mocked(logger.warn).mockClear();
  const persist = createDndPersistence(() => Promise.reject(new TypeError('db.x is not a function: detail')), []);
  expect(await persist('a', 't', true)).toBe(false);
  expect(logger.warn).toHaveBeenCalledWith({
    event: 'av.dnd_persist_failed',
    tenantId: 't',
    attempt: 1,
    errorName: 'TypeError',
  });
});
