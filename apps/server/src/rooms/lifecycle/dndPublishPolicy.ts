import type { WorldRoom } from '../WorldRoom.js';
import { dndPrisma } from './dndPersistence.js';
import { avSessionRefMatches } from './avSessionRef.js';

/**
 * Server-side Do Not Disturb policy for LiveKit publishing.
 *
 * DND is decided by the world room (`Player.dnd`, set by `dnd_status` and
 * re-asserted on every join). This module turns that state into the publish
 * decision for one LiveKit participant: a participant whose world presence is
 * in DND must not publish microphone, camera or screen share, whatever its
 * client does. It reads the registry and durable login state, never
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

/**
 * Publish decision for one participant. `true`: it must not publish. `false`: a
 * local presence of its login allows publishing. `null`: only the database
 * allows it, which grants nothing, so the current permission stays.
 */
export type DndDecision = boolean | null;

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
 * Local presences decide only for their own login. Absence alone must not
 * revoke tracks: presence is process-local, and another process or a restart
 * would otherwise erase every user's tracks through SetPermission.
 * Absence must not grant either: another process may hold the presence with a
 * toggle whose durable write is still pending.
 * Database errors propagate to the enforcer's bounded retry.
 */
export async function resolveParticipantDnd(
  presences: DndPresence[],
  sessionRef: string | null,
  loadSessionDnd: () => Promise<boolean> = () => Promise.resolve(true),
): Promise<DndDecision> {
  if (sessionRef === null) return true;
  const bound = presences.filter(
    (presence) => presence.authSessionId && avSessionRefMatches(sessionRef, presence.authSessionId),
  );
  if (bound.length > 0) return bound.some((presence) => presence.dnd);
  return (await loadSessionDnd()) ? true : null;
}

/**
 * One query binds a live login and its durable tenant-specific DND state.
 * The token route calls this only after proving a local presence of the login,
 * so it never receives `null`.
 */
export async function resolveDndPublish(tenantSlug: string, userId: string, ref: string | null): Promise<DndDecision> {
  return resolveParticipantDnd(collectDndPresences(tenantSlug, userId), ref, async () => {
    const sessions = await dndPrisma().session.findMany({
      where: { userId, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        avDoNotDisturb: { where: { tenant: { slug: tenantSlug } }, select: { tenantId: true } },
      },
    });
    const session = sessions.find((row) => ref !== null && avSessionRefMatches(ref, row.id));
    return !session || session.avDoNotDisturb.length > 0;
  });
}
