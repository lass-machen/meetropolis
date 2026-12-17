/**
 * A joined room that never delivers its initial state must be left. Otherwise
 * it stays connected behind the next join of the reconnect loop: nobody holds
 * a reference to it, and the server keeps its seat.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ joinOrCreate: vi.fn() }));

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
import { logger } from './logger';

function fakeRoom(state: unknown) {
  return { state, reconnection: { enabled: true }, leave: vi.fn(() => Promise.resolve(4000)) };
}

async function joinError(): Promise<unknown> {
  const pending = joinWorld('http://localhost:2567', 'user-1', 'User').then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(6_000);
  return pending;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('joinWorld without an initial state', () => {
  it.each([
    ['no state at all', undefined],
    ['a state without players', {}],
  ])('leaves the room once and reports the timeout for %s', async (_label, state) => {
    const room = fakeRoom(state);
    sdk.joinOrCreate.mockResolvedValue(room);

    expect(await joinError()).toMatchObject({ message: 'colyseus_state_timeout' });

    expect(room.leave).toHaveBeenCalledTimes(1);
    // Consented: the server removes the seat and the SDK stops retrying.
    expect(room.leave).toHaveBeenCalledWith(true);
    expect(room.reconnection.enabled).toBe(false);
  });

  it('still reports the timeout when leaving fails', async () => {
    const room = fakeRoom(undefined);
    room.leave.mockRejectedValue(new Error('socket gone'));
    sdk.joinOrCreate.mockResolvedValue(room);

    expect(await joinError()).toMatchObject({ message: 'colyseus_state_timeout' });
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: 'socket gone' }));
  });

  it('still reports the timeout when leave throws synchronously', async () => {
    const room = fakeRoom(undefined);
    room.leave.mockImplementation(() => {
      throw new Error('not connected');
    });
    sdk.joinOrCreate.mockResolvedValue(room);

    expect(await joinError()).toMatchObject({ message: 'colyseus_state_timeout' });
  });

  it('returns a usable room with SDK auto-reconnection disabled', async () => {
    const room = fakeRoom({ players: new Map() });
    sdk.joinOrCreate.mockResolvedValue(room);

    const pending = joinWorld('http://localhost:2567', 'user-1', 'User');
    await vi.advanceTimersByTimeAsync(200);
    const joined = await pending;

    expect(joined).toBe(room);
    expect(joined.state.players).toBeInstanceOf(Map);
    expect(joined.reconnection.enabled).toBe(false);
    expect(room.leave).not.toHaveBeenCalled();
  });

  it('keeps a room that delivers its state in time', async () => {
    const room = fakeRoom(undefined);
    sdk.joinOrCreate.mockResolvedValue(room);
    const pending = joinWorld('http://localhost:2567', 'user-1', 'User');
    await vi.advanceTimersByTimeAsync(1_000);
    room.state = { players: new Map() };
    await vi.advanceTimersByTimeAsync(200);

    expect(await pending).toBe(room);
    expect(room.leave).not.toHaveBeenCalled();
    expect(room.reconnection.enabled).toBe(false);
  });
});
