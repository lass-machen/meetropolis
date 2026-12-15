import type { WorldRoom } from '../WorldRoom.js';
import { avSessionRefMatches } from './avSessionRef.js';

/**
 * Server-side Do Not Disturb policy for LiveKit publishing.
 *
 * DND is decided by the world room (`Player.dnd`, set by `dnd_status` and
 * re-asserted on every join). This module turns that state into the publish
 * decision for one LiveKit participant: a participant whose world presence is
 * in DND must not publish microphone, camera or screen share, whatever its
 * client does. It is pure over the live room registry and never touches
 * LiveKit itself (see dndPublishEnforcer.ts).
 */

/** Name of the per-tenant LiveKit room; mirrors /livekit/token in api/routes/health.ts. */
export function worldLivekitRoomName(tenantSlug: string): string {
  return `${tenantSlug}:world`;
}

/** One live human world presence of a user. */
export interface DndPresence {
  dnd: boolean;
  /** Login session behind the presence; null never binds a participant. */
  authSessionId: string | null;
}

type PresenceRoom = Pick<WorldRoom, 'state' | 'worldAccess'>;

function presencesInRoom(room: PresenceRoom, tenantSlug: string, userId: string): DndPresence[] {
  const found: DndPresence[] = [];
  const registry = room.worldAccess;
  const players = room.state?.players;
  if (!registry || !players) return found;
  players.forEach((player, sessionId) => {
    if (player.isNpc === true || player.identity !== userId) return;
    const entry = registry.entryFor(sessionId);
    if (!entry || entry.userId !== userId || entry.tenantSlug !== tenantSlug) return;
    found.push({ dnd: player.dnd === true, authSessionId: entry.authSessionId });
  });
  return found;
}

/**
 * Every human world presence of `userId` in tenant `tenantSlug`, across all
 * world room shards of this process. NPC players are never included.
 */
export function collectDndPresences(
  tenantSlug: string,
  userId: string,
  rooms: Iterable<PresenceRoom> | undefined = globalThis.activeWorldRooms,
): DndPresence[] {
  const found: DndPresence[] = [];
  if (!rooms) return found;
  for (const room of rooms) {
    if (room) found.push(...presencesInRoom(room, tenantSlug, userId));
  }
  return found;
}

/**
 * DND state that governs one LiveKit participant, or null when no world
 * presence decides it (the participant is then left as it is).
 *
 * The participant's session reference (its metadata, written by the server)
 * names the login session that minted its token. Presences of that session
 * decide; without such a presence, every presence of the user does. Either
 * way a single presence in DND is enough: the policy fails closed.
 */
export function resolveParticipantDnd(presences: DndPresence[], sessionRef: string | null): boolean | null {
  if (presences.length === 0) return null;
  const bound =
    sessionRef === null
      ? []
      : presences.filter(
          (presence) => presence.authSessionId && avSessionRefMatches(sessionRef, presence.authSessionId),
        );
  const deciding = bound.length > 0 ? bound : presences;
  return deciding.some((presence) => presence.dnd);
}
