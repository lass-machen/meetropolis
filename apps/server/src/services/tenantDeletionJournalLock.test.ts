import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireLock, assertLockHeld, releaseLock } from './tenantDeletionJournalLock.js';

const createdDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('tenant deletion journal lock takeover', () => {
  it('does not take away the new lock from a competing stale-lock taker', async () => {
    const journalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenant-journal-lock-'));
    createdDirs.push(journalDir);
    const lockDir = path.join(journalDir, 'journal.lock');
    const ownerPath = path.join(lockDir, 'owner');
    await fs.mkdir(lockDir);
    await fs.writeFile(ownerPath, 'foreign-token', 'utf8');
    const stale = new Date(Date.now() - 60_000);
    await fs.utimes(ownerPath, stale, stale);
    await fs.utimes(lockDir, stale, stale);

    let firstRenameEntered!: () => void;
    let allowFirstRename!: () => void;
    let firstRenameFinished!: () => void;
    const firstRenameStarted = new Promise<void>((resolve) => {
      firstRenameEntered = resolve;
    });
    const allowRename = new Promise<void>((resolve) => {
      allowFirstRename = resolve;
    });
    const firstRenameDone = new Promise<void>((resolve) => {
      firstRenameFinished = resolve;
    });
    const realRename = fs.rename;
    let renameCount = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
      renameCount += 1;
      const first = renameCount === 1;
      if (first) {
        firstRenameEntered();
        await allowRename;
      }
      try {
        const result = await realRename(...args);
        if (first) firstRenameFinished();
        return result;
      } catch (error) {
        if (first) firstRenameFinished();
        throw error;
      }
    });

    const tokenBPromise = acquireLock(journalDir).catch((error: unknown) => ({ error }));
    await firstRenameStarted;
    const tokenA = await acquireLock(journalDir);
    allowFirstRename();
    await firstRenameDone;
    await assertLockHeld(journalDir, tokenA);

    await releaseLock(journalDir, tokenA);
    const tokenBResult = await tokenBPromise;
    if (typeof tokenBResult !== 'string') throw tokenBResult.error;
    await assertLockHeld(journalDir, tokenBResult);
    await releaseLock(journalDir, tokenBResult);
    await expect(fs.access(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
