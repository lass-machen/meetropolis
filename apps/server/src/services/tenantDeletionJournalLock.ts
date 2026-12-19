import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../logger.js';

/**
 * Writer lock of the tenant deletion journal directory: a lock directory
 * published atomically with an owner-<token> file, with stale takeover by
 * renaming only that owner file.
 */

/** Lock directory of the journal; only one writer at a time. */
const LOCK_DIR_NAME = 'journal.lock';
/** Legacy owner file name accepted for taking over old locks. */
const LOCK_OWNER_FILE = 'owner';
/** Prefix of the owner file used by new locks. */
const LOCK_OWNER_PREFIX = 'owner-';
/** Longest a writer waits for the lock before the journal is unavailable. */
const LOCK_WAIT_MS = 10_000;
/** A lock that is older than this counts as orphaned. */
const LOCK_STALE_MS = 30_000;
/** Pause between two attempts to take the lock. */
const LOCK_POLL_MS = 50;

/** Thrown for any unreadable, unwritable or inconsistent journal state. */
export class JournalUnavailableError extends Error {
  constructor() {
    super('tenant deletion journal is unavailable');
    this.name = 'JournalUnavailableError';
  }
}

function lockDirPath(journalDir: string): string {
  return path.join(journalDir, LOCK_DIR_NAME);
}

function lockOwnerPath(lockDir: string, token: string): string {
  return path.join(lockDir, `${LOCK_OWNER_PREFIX}${token}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reads the owner file name, accepting both the legacy and current formats. */
async function readOwnerName(lockDir: string): Promise<string | null> {
  try {
    const entries = await fs.readdir(lockDir);
    return (
      entries.find((entry) => entry === LOCK_OWNER_FILE) ??
      entries.find((entry) => entry.startsWith(LOCK_OWNER_PREFIX)) ??
      null
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new JournalUnavailableError();
  }
}

/** Writes and flushes the owner token in the given lock directory. */
async function writeOwnerToken(lockDir: string, token: string): Promise<void> {
  const handle = await fs.open(lockOwnerPath(lockDir, token), 'w');
  try {
    await handle.writeFile(token, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Reads the modification time of the lock directory; null when it is gone. */
async function statLockDir(lockDir: string): Promise<{ mtimeMs: number } | null> {
  try {
    const stats = await fs.stat(lockDir);
    return { mtimeMs: stats.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new JournalUnavailableError();
  }
}

/** Removes a temporary publication directory after a failed attempt. */
async function removeTempLockDir(tempLockDir: string): Promise<void> {
  await fs.rm(tempLockDir, { recursive: true, force: true }).catch(() => undefined);
}

/** Publishes a complete lock, returning false when another owner won. */
async function publishLock(lockDir: string, token: string): Promise<boolean> {
  const tempLockDir = `${lockDir}.new-${randomBytes(8).toString('hex')}`;
  try {
    await fs.mkdir(tempLockDir);
    await writeOwnerToken(tempLockDir, token);
  } catch {
    await removeTempLockDir(tempLockDir);
    throw new JournalUnavailableError();
  }
  try {
    await fs.rename(tempLockDir, lockDir);
    return true;
  } catch (error) {
    await removeTempLockDir(tempLockDir);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw new JournalUnavailableError();
  }
}

/**
 * Takes over a stale lock by renaming only the owner file that was observed.
 * Any race or filesystem error leaves the current lock untouched.
 */
async function takeOverStaleLock(lockDir: string, ownerName: string, token: string): Promise<boolean> {
  try {
    await fs.rename(path.join(lockDir, ownerName), lockOwnerPath(lockDir, token));
  } catch {
    return false;
  }
  logger.warn({ event: 'tenant_delete.journal_lock_taken_over' });
  return true;
}

/**
 * Takes the write lock of the journal directory and returns the owner token.
 * A lock that is older than the stale window is taken over; otherwise the
 * writer waits for the holder.
 */
export async function acquireLock(journalDir: string): Promise<string> {
  const lockDir = lockDirPath(journalDir);
  const token = `${process.pid}-${randomBytes(16).toString('hex')}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const ownerName = await readOwnerName(lockDir);
    if (ownerName === null) {
      if (await publishLock(lockDir, token)) return token;
    } else {
      // Read the owner first: a replacement after this read has fresh mtime;
      // an old mtime therefore belongs to this name and targets only that lock.
      const stats = await statLockDir(lockDir);
      if (stats !== null && Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
        if (await takeOverStaleLock(lockDir, ownerName, token)) return token;
      }
    }
    if (Date.now() > deadline) throw new JournalUnavailableError();
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * Checks that the lock is still held with the own token. Every other state
 * fails closed: the journal is unavailable.
 */
export async function assertLockHeld(journalDir: string, token: string): Promise<void> {
  try {
    await fs.access(lockOwnerPath(lockDirPath(journalDir), token));
  } catch {
    throw new JournalUnavailableError();
  }
}

/**
 * Releases the lock. The owner file is removed first; only its empty lock
 * directory is then removed, so a foreign owner is never touched.
 */
export async function releaseLock(journalDir: string, token: string): Promise<void> {
  const lockDir = lockDirPath(journalDir);
  try {
    await fs.unlink(lockOwnerPath(lockDir, token));
  } catch {
    return;
  }
  await fs.rmdir(lockDir).catch(() => undefined);
}
