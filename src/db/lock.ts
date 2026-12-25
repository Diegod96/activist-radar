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
import { pgConnectionConfig, type SqlExecutor } from './pg-client.ts';

const BUILD_LOCK_FILE = '.build.lock';
const INPUT_COMMIT_LOCK_FILE = '.input-commit.lock';
const DEFAULT_ADVISORY_LOCK_NAME = 'activist_radar:build';
/** Bounds each statement on the lock session, so a silently dropped connection fails instead of hanging. */
const LOCK_QUERY_TIMEOUT_MS = 30_000;

export interface BuildLockHandle {
  lockPath: string;
  /**
   * Call inside a write transaction, right before the write this lock protects. Throws
   * `BuildLockLostError` if the lock is gone. Otherwise no other process can acquire the lock until
   * that transaction ends, even if the lock session dies before COMMIT.
   */
  fence(conn: SqlExecutor): Promise<void>;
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

/** The lock's database session ended while its holder was still working. */
export class BuildLockLostError extends Error {
  override readonly name = 'BuildLockLostError';

  constructor(lockPath: string, options?: { cause?: unknown }) {
    super(`The release lock was lost (${lockPath}), so nothing was published. Retry the attempt.`, options);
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
  // Held only by a transaction that is about to commit under this lock; see `fence`.
  const fenceName = `${lockName}:commit`;

  let client: Client;
  let connected = false;
  try {
    // The constructor throws on a malformed URL.
    client = new Client({ ...pgConnectionConfig(databaseUrl), query_timeout: LOCK_QUERY_TIMEOUT_MS });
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
    // A previous holder may have lost its session after fencing a commit that is still running.
    const fence = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired',
      [fenceName],
    );
    if (!fence.rows[0]?.acquired) throw new BuildLockHeldError(lockKey);
  } catch (error) {
    heldInProcess.delete(lockKey);
    if (connected) await client!.end().catch(() => undefined);
    throw error;
  }

  let released = false;
  return {
    lockPath: lockKey,
    async fence(conn) {
      // Order matters. Once the fence is held, a new holder is refused when it checks the fence, so
      // a lock session that is still alive after this point proves that there is no new holder.
      await conn.query('SELECT pg_advisory_xact_lock(hashtext($1))', [fenceName]);
      let held;
      try {
        // This session holds no other advisory lock. Reading `pg_locks` also catches a pooler that reconnected.
        held = await client.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()");
      } catch (error) {
        throw new BuildLockLostError(lockKey, { cause: error });
      }
      if (held.rows.length === 0) throw new BuildLockLostError(lockKey);
    },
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

async function readLockfileState(lockPath: string): Promise<'absent' | 'stale' | 'held'> {
  let content: string;
  try {
    content = await readFile(lockPath, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'held';
  }
  const trimmed = content.trim();
  const pid = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  return !Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid) ? 'held' : 'stale';
}

/**
 * Only the holder of `<lockPath>.reclaim` may unlink a stale lockfile, and it rereads the file first.
 * Otherwise a process that paused after reading the dead PID could delete its successor's live lock.
 * The guard is claimed the same way, so one left by a crash is itself reclaimed.
 */
async function reclaimStaleLockfile(lockPath: string): Promise<boolean> {
  const state = await readLockfileState(lockPath);
  if (state !== 'stale') return state === 'absent';
  const guardPath = `${lockPath}.reclaim`;
  if (!(await claimLockfile(guardPath))) return false;
  try {
    const current = await readLockfileState(lockPath);
    if (current === 'stale') await unlink(lockPath);
    return current !== 'held';
  } finally {
    await unlink(guardPath);
  }
}

async function claimLockfile(lockPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await tryCreateLockfile(lockPath)) return true;
    if (!(await reclaimStaleLockfile(lockPath))) return false;
  }
  return false;
}

async function acquireFileLock(releasesDir: string, file: string): Promise<BuildLockHandle> {
  await mkdir(releasesDir, { recursive: true });
  const canonicalDir = await realpath(releasesDir);
  const lockPath = join(canonicalDir, file);
  if (heldInProcess.has(lockPath)) throw new BuildLockHeldError(lockPath);
  heldInProcess.add(lockPath);

  try {
    if (!(await claimLockfile(lockPath))) throw new BuildLockHeldError(lockPath);
  } catch (error) {
    heldInProcess.delete(lockPath);
    throw error;
  }

  let released = false;
  return {
    lockPath,
    // The lockfile lives as long as this process, so it cannot be lost while a commit is running.
    async fence() {},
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
