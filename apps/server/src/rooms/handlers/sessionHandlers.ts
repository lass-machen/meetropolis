import type { Client } from '@colyseus/core';
import { JOIN_ATTEMPT_SUPERSEDED_CODE, JOIN_ATTEMPT_SUPERSEDED_REASON } from '@meetropolis/shared';
import { logger } from '../../logger.js';
import type { WorldRoom } from '../WorldRoom.js';
import { broadcastToMap } from '../utils/broadcastHelpers.js';
import { clientStringForLog } from '../lifecycle/logSafe.js';
import { isSameClientInstance } from '../lifecycle/joinAttempt.js';
import { releasePlayerCount } from '../lifecycle/playerCount.js';

const SESSION_TAKEN_OVER_CODE = 4007;
const SESSION_TAKEN_OVER_REASON = 'session_taken_over';

/**
 * Removes one player session from `worldRoom` and terminates its client with
 * `client.error(code, reason)` followed by `leave(1000)`. Peers see `player_left`
 * when the session already had a player.
 */
function evictSession(worldRoom: WorldRoom, sid: string, kick: (client: Client) => [number, string]): void {
  const player = worldRoom.state.players.get(sid);
  const mapId = player?.mapId;
  const pendingTimer = worldRoom.pendingLeaves.get(sid);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    worldRoom.pendingLeaves.delete(sid);
  }
  worldRoom.lastSeen.delete(sid);
  worldRoom.playerTenantKey.delete(sid);
  // Released here, so the evicted client's later onLeave finds nothing left to
  // release; a join refused before completePendingJoin was never counted.
  releasePlayerCount(worldRoom, sid);
  // A join refused before completePendingJoin has no player yet: nothing to announce.
  if (player) {
    worldRoom.state.players.delete(sid);
    if (mapId) {
      broadcastToMap(worldRoom, mapId, 'player_left', { id: sid });
    } else {
      worldRoom.broadcast('player_left', { id: sid });
    }
  }
  const client = worldRoom.clients.find((c: Client) => c.sessionId === sid);
  if (client) {
    const [code, reason] = kick(client);
    try {
      client.error(code, reason);
    } catch {
      /* best-effort */
    }
    try {
      client.leave(1000);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Newest-wins takeover (E3.4). Remove every OTHER live session for `identity`
 * across all rooms and terminate the old client(s).
 *
 * N4 (verbindlich): an old client of another device or tab MUST be kicked with
 * `client.error(4007, 'session_taken_over')`. That code is terminal on the
 * client — it shows the "taken over" overlay and does NOT auto-reconnect (see
 * useColyseusConnection.ts). Dropping the 4007 kick would leave the old client
 * reconnecting in a loop and racing the new session back.
 *
 * An old session of the SAME client instance (an earlier join attempt of the
 * joining tab, see packages/shared/src/joinAttempt.ts) is the client's own
 * predecessor, not another device: it gets JOIN_ATTEMPT_SUPERSEDED_CODE, so
 * 4007 always means "another device or tab" on the client.
 *
 * Extracted from the former dialog-driven `handleSessionTakeover` so onJoin can
 * call it directly, right after completing the NEW client's join. Because the
 * new player is already in room state when this runs, the swap is atomic from
 * every other client's point of view (add-then-remove, never a visible gap).
 */
export function takeOverExistingSessions(
  activeRooms: Set<WorldRoom>,
  identity: string,
  newSid: string,
  newClient?: Client,
): void {
  for (const r of activeRooms) {
    const worldRoom = r;
    const toRemove: string[] = [];
    worldRoom.state.players.forEach((p, sid) => {
      if (p.identity === identity && sid !== newSid) toRemove.push(sid);
    });
    for (const oldSid of toRemove) {
      let ownPredecessor = false;
      evictSession(worldRoom, oldSid, (oldClient) => {
        ownPredecessor = newClient !== undefined && isSameClientInstance(oldClient, newClient);
        return ownPredecessor
          ? [JOIN_ATTEMPT_SUPERSEDED_CODE, JOIN_ATTEMPT_SUPERSEDED_REASON]
          : [SESSION_TAKEN_OVER_CODE, SESSION_TAKEN_OVER_REASON];
      });
      logger.info(
        ownPredecessor
          ? '[WorldRoom] Session replaced by a newer join attempt of the same client for identity:'
          : '[WorldRoom] Session taken over for identity:',
        clientStringForLog(identity),
        'oldSid:',
        oldSid,
        'newSid:',
        newSid,
      );
    }
  }
}

/**
 * Ends a join whose client instance has meanwhile started a newer attempt: the
 * join that timed out on the client and reached the server late. Removes the
 * player it may already have created and kicks the client with
 * JOIN_ATTEMPT_SUPERSEDED_CODE; the newer attempt stays untouched.
 */
export function evictSupersededJoin(worldRoom: WorldRoom, client: Client, identity: string): void {
  evictSession(worldRoom, client.sessionId, () => [JOIN_ATTEMPT_SUPERSEDED_CODE, JOIN_ATTEMPT_SUPERSEDED_REASON]);
  logger.info(
    '[WorldRoom] Join refused, a newer join attempt of the same client exists for identity:',
    clientStringForLog(identity),
    'sid:',
    client.sessionId,
  );
}
