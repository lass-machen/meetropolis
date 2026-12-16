import { createPrismaClient } from '../../db.js';
import { logger } from '../../logger.js';
import { dndPersistFailures } from '../../metrics.js';
import type { WorldRoom } from '../WorldRoom.js';

type WriteDnd = (sessionId: string, tenantId: string, dnd: boolean) => Promise<void>;

/** Each login/tenant has one ordered chain, including retries of earlier toggles. */
export function createDndPersistence(write: WriteDnd, retryMs = [100, 500, 2000]) {
  const pending = new Map<string, Promise<boolean>>();
  const attempt = async (sessionId: string, tenantId: string, dnd: boolean): Promise<boolean> => {
    for (let index = 0; ; index++) {
      try {
        await write(sessionId, tenantId, dnd);
        return true;
      } catch (error: unknown) {
        dndPersistFailures.inc();
        // The class tells a missing table or stale client apart from an outage;
        // database messages are not logged.
        const errorName = error instanceof Error ? error.name : typeof error;
        logger.warn({ event: 'av.dnd_persist_failed', tenantId, attempt: index + 1, errorName });
        const gap = retryMs[index];
        if (gap === undefined) return false;
        await new Promise<void>((resolve) => setTimeout(resolve, gap));
      }
    }
  };
  return (sessionId: string, tenantId: string, dnd: boolean): Promise<boolean> => {
    const key = JSON.stringify([sessionId, tenantId]);
    const task = (pending.get(key) ?? Promise.resolve(true))
      .then(() => attempt(sessionId, tenantId, dnd))
      .finally(() => {
        if (pending.get(key) === task) pending.delete(key);
      });
    pending.set(key, task);
    return task;
  };
}

let prisma: ReturnType<typeof createPrismaClient> | undefined;
export function dndPrisma() {
  return (prisma ??= createPrismaClient());
}

export const persistSessionDnd = createDndPersistence(async (sessionId, tenantId, dnd) => {
  const db = dndPrisma();
  if (dnd) {
    await db.sessionAvDoNotDisturb.upsert({
      where: { sessionId_tenantId: { sessionId, tenantId } },
      create: { sessionId, tenantId },
      update: {},
    });
  } else {
    await db.sessionAvDoNotDisturb.deleteMany({ where: { sessionId, tenantId } });
  }
});

/** Capture primitive state now; later toggles must not mutate this queued write. */
export function persistDndForPresence(room: WorldRoom, sessionId: string): Promise<boolean> {
  const player = room.state.players.get(sessionId);
  const entry = room.worldAccess?.entryFor(sessionId);
  if (!player || player.isNpc || !entry?.authSessionId || !entry.tenantId) return Promise.resolve(false);
  return persistSessionDnd(entry.authSessionId, entry.tenantId, player.dnd === true);
}
