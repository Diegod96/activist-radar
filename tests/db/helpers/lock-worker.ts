/**
 * Child-process writer for the SIGKILL contention test. Run with `node --import tsx` (one
 * process, so SIGKILL hits the lock holder itself, not a wrapper).
 *
 *   lock-worker.ts <dataDir> <releaseId> <acquiredFile> [releaseFile]
 *
 * Acquires the build lock through `buildRelease`, writes <acquiredFile> once it holds the lock,
 * then waits: forever when no <releaseFile> is given (to be SIGKILLed), otherwise until
 * <releaseFile> exists, and then publishes the release.
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { buildRelease } from '../../../src/db/builder.ts';

const [dataDir, releaseId, acquiredFile, releaseFile] = process.argv.slice(2);
if (!dataDir || !releaseId || !acquiredFile) {
  console.error('usage: lock-worker.ts <dataDir> <releaseId> <acquiredFile> [releaseFile]');
  process.exit(64);
}

const keepAlive = setInterval(() => undefined, 1 << 30);

async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 20));
}

try {
  const manifest = await buildRelease({
    dataDir,
    releaseId,
    async onLockAcquired() {
      await writeFile(acquiredFile, String(process.pid));
      if (releaseFile) await waitForFile(releaseFile);
      else await new Promise<never>(() => undefined); // held until the parent SIGKILLs us
    },
  });
  console.log(JSON.stringify({ releaseId: manifest.releaseId }));
} catch (error) {
  console.error(`[lock-worker] ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  clearInterval(keepAlive);
}
