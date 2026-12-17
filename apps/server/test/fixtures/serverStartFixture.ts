import { createPrismaClient } from '../../src/db.js';
import { BASE_AVATAR_KEY, BASE_AVATAR_PACK_UUID } from '../../src/services/startupInvariant.js';
import { DISPOSABLE_TEST_DATABASE_HINT, isDisposableTestDatabase } from './testDatabaseGuard.js';

/**
 * Tests that start the real server process need two rows a deployment gets
 * from `prisma db seed`: the base avatar, without which the server refuses to
 * start (services/startupInvariant.ts), and the default tenant, which a
 * production server never creates on its own (tenancy.ts). The order of the
 * database test files is not part of any contract, so such a test must not
 * rely on another file having run the seed first.
 *
 * Creates each row only when it is missing, with the values the seed uses for
 * the fields the server reads. Existing rows are left untouched and nothing is
 * removed afterwards: the result is the state the seed leaves, and the seed's
 * own upserts still apply on top of it.
 */
export async function ensureServerStartRows(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('This test requires the assigned isolated DATABASE_URL');
  if (!isDisposableTestDatabase(new URL(databaseUrl))) {
    throw new Error(`This test may only use ${DISPOSABLE_TEST_DATABASE_HINT}`);
  }
  const prisma = createPrismaClient();
  try {
    // tenantId stays at its column default (NULL = platform catalog), like the seed.
    await prisma.avatarPack.upsert({
      where: { uuid: BASE_AVATAR_PACK_UUID },
      create: {
        uuid: BASE_AVATAR_PACK_UUID,
        name: 'Default Characters',
        description: 'server start fixture',
        author: 'test-fixture',
        version: '0.0.0-test',
        type: 'full',
        avatars: [{ key: BASE_AVATAR_KEY }],
      },
      update: {},
    });
    await prisma.tenant.upsert({
      where: { slug: 'default' },
      create: { slug: 'default', name: 'Default', concurrentLimit: 50 },
      update: {},
    });
  } finally {
    await prisma.$disconnect();
  }
}
