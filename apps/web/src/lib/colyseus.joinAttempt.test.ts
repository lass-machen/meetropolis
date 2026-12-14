import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseJoinAttempt } from '@meetropolis/shared';

const sdk = vi.hoisted(() => ({
  joinOrCreate: vi.fn<(name: string, options: { clientInstance?: string; joinAttempt?: number }) => Promise<unknown>>(),
}));

vi.mock('@colyseus/sdk', () => ({
  Client: class {
    auth = { token: '' };
    joinOrCreate = sdk.joinOrCreate;
  },
}));
vi.mock('./logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { joinWorld } from './colyseus';

function fakeRoom() {
  return {
    state: { players: new Map() },
    reconnection: { enabled: true },
    leave: vi.fn(() => Promise.resolve(4000)),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  sdk.joinOrCreate.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('joinWorld attempt ordering', () => {
  it('sends one valid client instance and consecutive attempts across world joins', async () => {
    sdk.joinOrCreate.mockImplementation(() => Promise.resolve(fakeRoom()));
    const first = joinWorld('http://localhost:2567', 'user-1', 'User');
    await vi.advanceTimersByTimeAsync(0);
    await first;
    const second = joinWorld('http://localhost:2567', 'user-1', 'User');
    await vi.advanceTimersByTimeAsync(0);
    await second;

    expect(sdk.joinOrCreate).toHaveBeenCalledTimes(2);
    const attempts = sdk.joinOrCreate.mock.calls.map(([name, options]) => {
      expect(name).toBe('world');
      const attempt = parseJoinAttempt(options.clientInstance, options.joinAttempt);
      expect(attempt).not.toBeNull();
      return attempt;
    });
    expect(attempts[1]?.instance).toBe(attempts[0]?.instance);
    expect(attempts[1]?.seq).toBe((attempts[0]?.seq ?? 0) + 1);
  });

  it('discards a room that arrives after the 15 second join timeout', async () => {
    const room = fakeRoom();
    let resolveJoin!: (room: ReturnType<typeof fakeRoom>) => void;
    sdk.joinOrCreate.mockReturnValue(new Promise((resolve) => (resolveJoin = resolve)));
    const outcome = joinWorld('http://localhost:2567', 'user-1', 'User').catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(15_001);
    expect(await outcome).toMatchObject({ message: 'colyseus_join_timeout' });
    expect(room.leave).not.toHaveBeenCalled();
    resolveJoin(room);
    await vi.advanceTimersByTimeAsync(0);

    expect(room.reconnection.enabled).toBe(false);
    expect(room.leave).toHaveBeenCalledExactlyOnceWith(true);
  });
});
