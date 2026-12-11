/**
 * Exclusive build lock held by the OS kernel. Opening `<releasesDir>/.build.lock.duckdb` in
 * DuckDB's default READ_WRITE mode takes an `fcntl(F_WRLCK)` lock on the file; a second
 * process gets DuckDB's "Could not set lock on file" error immediately, and the kernel drops
 * the lock the moment the holder exits, even on SIGKILL. No PID files, no unlinking.
 *
 * POSIX fcntl locks are per process: opening and then closing the same file a second time
 * inside one process would silently drop the lock. An in-process registry refuses that case.
 */
import { DuckDBInstance } from '@duckdb/node-api';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const BUILD_LOCK_FILE = '.build.lock.duckdb';
const INPUT_COMMIT_LOCK_FILE = '.input-commit.lock.duckdb';

export interface BuildLockHandle {
  lockPath: string;
  release(): Promise<void>;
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

function isLockConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /could not set lock|conflicting lock/i.test(message);
}

export async function acquireBuildLock(releasesDir: string): Promise<BuildLockHandle> {
  return acquireLock(releasesDir, BUILD_LOCK_FILE);
}

export function acquireInputCommitLock(releasesDir: string): Promise<BuildLockHandle> {
  return acquireLock(releasesDir, INPUT_COMMIT_LOCK_FILE);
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

async function acquireLock(releasesDir: string, file: string): Promise<BuildLockHandle> {
  await mkdir(releasesDir, { recursive: true });
  const canonicalDir = await realpath(releasesDir);
  const lockPath = join(canonicalDir, file);
  if (heldInProcess.has(lockPath)) throw new BuildLockHeldError(lockPath);
  heldInProcess.add(lockPath);
  let instance: DuckDBInstance;
  try {
    instance = await DuckDBInstance.create(lockPath);
  } catch (error) {
    heldInProcess.delete(lockPath);
    if (isLockConflict(error)) throw new BuildLockHeldError(lockPath, { cause: error });
    throw error;
  }
  let released = false;
  return {
    lockPath,
    async release() {
      if (released) return;
      released = true;
      try {
        instance.closeSync();
      } finally {
        heldInProcess.delete(lockPath);
      }
    },
  };
}
