/**
 * Exclusive build lock supporting two backends with zero native dependencies:
 * - Remote Postgres / Supabase: session-scoped advisory lock (`pg_try_advisory_lock`).
 * - Local / offline mode: pure-Node exclusive lockfile (`open(path, 'wx')`) containing the
 *   holder PID, with stale-PID recovery if a prior holder died without cleanup (e.g. SIGKILL).
 *
 * In-process registries keyed by realpath (or advisory lock key) reject re-entrant acquisition
 * inside one process, including via symlinked directories.
 */
import { mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Client } from 'pg';
import { pgConnectionConfig } from './pg-client.ts';

export const BUILD_LOCK_FILE = '.build.lock';
const INPUT_COMMIT_LOCK_FILE = '.input-commit.lock';
const DEFAULT_ADVISORY_LOCK_NAME = 'activist_radar:build';

export interface BuildLockHandle {
  lockPath: string;
  release(): Promise<void>;
}

export interface AcquireBuildLockOptions {
  databaseUrl?: string;
  lockName?: string;
}

export class BuildLockHeldError extends Error {
  override readonly name = 'BuildLockHeldError';
  readonly lockPath: string;

  constructor(lockPath: string, options?: { cause?: unknown }) {
    const detail = options?.cause instanceof Error ? ` (${options.cause.message})` : '';
    super(`Another build holds the release lock ${lockPath}; try again when it finishes${detail}`, options);
    this.lockPath = lockPath;
  }
}

const heldInProcess = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function acquireAdvisoryLock(databaseUrl: string, lockName: string): Promise<BuildLockHandle> {
  const lockKey = `pg-advisory:${lockName}`;
  if (heldInProcess.has(lockKey)) throw new BuildLockHeldError(lockKey);
  heldInProcess.add(lockKey);

  let client: Client;
  let connected = false;
  try {
    // The constructor throws on a malformed URL.
    client = new Client(pgConnectionConfig(databaseUrl));
    client.on('error', (error) => {
      console.error('[pg] advisory lock connection error', error);
    });
    await client.connect();
    connected = true;
    const result = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
      [lockName],
    );
    if (!result.rows[0]?.acquired) {
      throw new BuildLockHeldError(lockKey);
    }
  } catch (error) {
    heldInProcess.delete(lockKey);
    if (connected) await client!.end().catch(() => undefined);
    throw error;
  }

  let released = false;
  return {
    lockPath: lockKey,
    async release() {
      if (released) return;
      released = true;
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]).catch(() => undefined);
        await client.end().catch(() => undefined);
      } finally {
        heldInProcess.delete(lockKey);
      }
    },
  };
}

export async function acquireBuildLock(
  releasesDir: string,
  options?: AcquireBuildLockOptions,
): Promise<BuildLockHandle> {
  const databaseUrl = options?.databaseUrl?.trim();
  if (databaseUrl) {
    // The advisory lock needs no disk, but its holders write here and an ephemeral runner starts empty.
    // Best effort: callers that only touch the database must still work on a read-only filesystem.
    await mkdir(releasesDir, { recursive: true }).catch(() => undefined);
    return acquireAdvisoryLock(databaseUrl, options?.lockName ?? DEFAULT_ADVISORY_LOCK_NAME);
  }
  return acquireFileLock(releasesDir, BUILD_LOCK_FILE);
}

export function acquireInputCommitLock(releasesDir: string): Promise<BuildLockHandle> {
  return acquireFileLock(releasesDir, INPUT_COMMIT_LOCK_FILE);
}

/** Serialize input renames with the final sample eligibility check. Never acquires the build lock. */
export async function commitLiveInput(releasesDir: string, commit: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (true) {
    let lock: BuildLockHandle;
    try {
      lock = await acquireInputCommitLock(releasesDir);
    } catch (error) {
      if (!(error instanceof BuildLockHeldError) || Date.now() >= deadline) throw error;
      await setTimeout(25);
      continue;
    }
    try {
      await commit();
      return;
    } finally {
      await lock.release();
    }
  }
}

async function tryCreateLockfile(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx');
    try {
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function reclaimStaleLockfile(lockPath: string): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return false;
  }
  const trimmed = content.trim();
  const pid = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid)) {
    return false;
  }
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function acquireFileLock(releasesDir: string, file: string): Promise<BuildLockHandle> {
  await mkdir(releasesDir, { recursive: true });
  const canonicalDir = await realpath(releasesDir);
  const lockPath = join(canonicalDir, file);
  if (heldInProcess.has(lockPath)) throw new BuildLockHeldError(lockPath);
  heldInProcess.add(lockPath);

  let acquired = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await tryCreateLockfile(lockPath)) {
        acquired = true;
        break;
      }
      const reclaimed = await reclaimStaleLockfile(lockPath);
      if (!reclaimed) break;
    }
    if (!acquired) throw new BuildLockHeldError(lockPath);
  } catch (error) {
    heldInProcess.delete(lockPath);
    throw error;
  }

  let released = false;
  return {
    lockPath,
    async release() {
      if (released) return;
      released = true;
      try {
        await unlink(lockPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      } finally {
        heldInProcess.delete(lockPath);
      }
    },
  };
}
