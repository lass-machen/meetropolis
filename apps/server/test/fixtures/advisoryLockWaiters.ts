import { Prisma, type PrismaClient } from '../../src/generated/prisma/index.js';

/**
 * Counts waiters on exactly this advisory lock key (bigint key: classid =
 * upper, objid = lower 32 bits, objsubid 1).
 */
export async function countAdvisoryLockWaiters(db: Pick<PrismaClient, '$queryRaw'>, key: string): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: number }>>(Prisma.sql`
    WITH k AS (SELECT hashtextextended(${key}, 0) AS h)
    SELECT count(*)::int AS n
    FROM pg_locks l, k
    WHERE l.locktype = 'advisory'
      AND NOT l.granted
      AND l.objsubid = 1
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.classid = ((k.h >> 32) & 4294967295)::oid
      AND l.objid = (k.h & 4294967295)::oid
  `);
  return rows[0]?.n ?? 0;
}

export async function waitForAdvisoryLockWaiters(
  db: Pick<PrismaClient, '$queryRaw'>,
  key: string,
  minCount: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await countAdvisoryLockWaiters(db, key)) >= minCount) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${minCount} waiting advisory lock(s)`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
