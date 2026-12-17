import { logger } from '../../logger.js';
import { colyseusPlayers } from '../../metrics.js';
import type { WorldRoom } from '../WorldRoom.js';

/**
 * Bookkeeping for the `colyseusPlayers` gauge.
 *
 * A session is removed from a world room on several paths: the graceful leave
 * commit, a cancelled pending leave on reconnect, ghost cleanup, a takeover
 * (4007), a superseded join attempt (4011) and room disposal. Some sessions pass
 * through more than one of them (an evicted client still runs onLeave), and some
 * never reached the point of being counted (a join refused before
 * completePendingJoin). Every path therefore releases through this module, which
 * decrements the gauge only for a session it counted and only once.
 */

// Counted session ids per room. Server-only and released with the room object.
const countedSessions = new WeakMap<WorldRoom, Set<string>>();

/** Counts a session whose player was just admitted to the room state. Idempotent per session. */
export function countPlayerJoin(room: WorldRoom, sessionId: string): void {
  let sessions = countedSessions.get(room);
  if (!sessions) {
    sessions = new Set();
    countedSessions.set(room, sessions);
  }
  if (sessions.has(sessionId)) return;
  sessions.add(sessionId);
  try {
    colyseusPlayers.inc();
  } catch (e) {
    logger.debug('[WorldRoom] Failed to increment colyseusPlayers metric', e);
  }
}

/** Releases a counted session; a no-op for a session that was never counted or is already released. */
export function releasePlayerCount(room: WorldRoom, sessionId: string): void {
  const sessions = countedSessions.get(room);
  if (!sessions?.delete(sessionId)) return;
  decrementGauge(1);
}

/** Releases every session still counted for the room (room disposal with pending leaves). */
export function releaseAllPlayerCounts(room: WorldRoom): void {
  const sessions = countedSessions.get(room);
  if (!sessions) return;
  countedSessions.delete(room);
  if (sessions.size > 0) decrementGauge(sessions.size);
}

function decrementGauge(amount: number): void {
  try {
    colyseusPlayers.dec(amount);
  } catch (e) {
    logger.debug('[WorldRoom] Failed to decrement colyseusPlayers metric', e);
  }
}
