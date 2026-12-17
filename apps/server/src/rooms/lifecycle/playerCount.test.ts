import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../metrics.js', () => ({ colyseusPlayers: { inc: vi.fn(), dec: vi.fn() } }));

import { countPlayerJoin, releaseAllPlayerCounts, releasePlayerCount } from './playerCount.js';
import { colyseusPlayers } from '../../metrics.js';
import { logger } from '../../logger.js';
import type { WorldRoom } from '../WorldRoom.js';

function makeRoom(): WorldRoom {
  return {} as WorldRoom;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('playerCount', () => {
  it('counts a session once, however often its join is reported', () => {
    const room = makeRoom();

    countPlayerJoin(room, 'sid-1');
    countPlayerJoin(room, 'sid-1');

    expect(colyseusPlayers.inc).toHaveBeenCalledOnce();
  });

  it('releases a counted session exactly once', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');

    releasePlayerCount(room, 'sid-1');
    releasePlayerCount(room, 'sid-1');

    expect(colyseusPlayers.dec).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('never decrements for a session that was not counted', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');

    releasePlayerCount(room, 'sid-2');
    releasePlayerCount(makeRoom(), 'sid-1');

    expect(colyseusPlayers.dec).not.toHaveBeenCalled();
  });

  it('keeps the counts of different rooms apart', () => {
    const roomA = makeRoom();
    const roomB = makeRoom();
    countPlayerJoin(roomA, 'sid-1');
    countPlayerJoin(roomB, 'sid-1');

    releasePlayerCount(roomA, 'sid-1');
    releasePlayerCount(roomB, 'sid-1');

    expect(colyseusPlayers.inc).toHaveBeenCalledTimes(2);
    expect(colyseusPlayers.dec).toHaveBeenCalledTimes(2);
  });

  it('releases every remaining session of a disposed room in one step, then nothing more', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');
    countPlayerJoin(room, 'sid-2');
    countPlayerJoin(room, 'sid-3');
    releasePlayerCount(room, 'sid-1');
    vi.mocked(colyseusPlayers.dec).mockClear();

    releaseAllPlayerCounts(room);
    releaseAllPlayerCounts(room);
    releasePlayerCount(room, 'sid-2');

    expect(colyseusPlayers.dec).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('does not decrement when a disposed room has no counted session left', () => {
    const room = makeRoom();
    countPlayerJoin(room, 'sid-1');
    releasePlayerCount(room, 'sid-1');
    vi.mocked(colyseusPlayers.dec).mockClear();

    releaseAllPlayerCounts(room);
    releaseAllPlayerCounts(makeRoom());

    expect(colyseusPlayers.dec).not.toHaveBeenCalled();
  });

  it('keeps the bookkeeping when the metric throws', () => {
    const room = makeRoom();
    vi.mocked(colyseusPlayers.inc).mockImplementationOnce(() => {
      throw new Error('registry gone');
    });

    countPlayerJoin(room, 'sid-1');
    releasePlayerCount(room, 'sid-1');

    expect(logger.debug).toHaveBeenCalledWith(
      '[WorldRoom] Failed to increment colyseusPlayers metric',
      expect.any(Error),
    );
    expect(colyseusPlayers.dec).toHaveBeenCalledExactlyOnceWith(1);
  });
});
