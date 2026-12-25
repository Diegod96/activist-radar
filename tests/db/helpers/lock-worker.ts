/**
 * Child-process writer for the SIGKILL contention test. Run with `node --import tsx` (one
 * process, so SIGKILL hits the lock holder itself, not a wrapper).
 *
 *   lock-worker.ts <dataDir> <releaseId> <acquiredFile> [releaseFile] [readFile|unlink] [pausedFile]
 *
 * Acquires the build lock through `buildRelease`, writes <acquiredFile> once it holds the lock,
 * then waits: forever when no <releaseFile> is given (to be SIGKILLed), otherwise until
 * <releaseFile> exists, and then publishes the release.
 *
 * The last two arguments pause each `readFile` (after reading) or `unlink` (before unlinking) of the
 * build lock file: the nth writes <pausedFile>-n and continues once <pausedFile>-n.resume exists.
 */
import { existsSync } from 'node:fs';
import fsPromises, { writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { buildRelease } from '../../../src/db/builder.ts';

const [dataDir, releaseId, acquiredFile, releaseFile, pauseAt, pausedFile] = process.argv.slice(2);
if (!dataDir || !releaseId || !acquiredFile) {
  console.error('usage: lock-worker.ts <dataDir> <releaseId> <acquiredFile> [releaseFile] [readFile|unlink] [pausedFile]');
  process.exit(64);
}

const keepAlive = setInterval(() => undefined, 1 << 30);

async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 20));
}

if (pausedFile && (pauseAt === 'readFile' || pauseAt === 'unlink')) {
  const original = fsPromises[pauseAt] as (...args: unknown[]) => Promise<unknown>;
  let count = 0;
  const pause = async (path: unknown) => {
    if (!String(path).endsWith('/.build.lock')) return;
    const file = `${pausedFile}-${++count}`;
    await writeFile(file, '');
    await waitForFile(`${file}.resume`);
  };
  const patched = async (...args: unknown[]) => {
    if (pauseAt === 'unlink') await pause(args[0]);
    const result = await original(...args);
    if (pauseAt === 'readFile') await pause(args[0]);
    return result;
  };
  Object.assign(fsPromises, { [pauseAt]: patched });
  syncBuiltinESMExports(); // `import { unlink } from 'node:fs/promises'` now sees the patched function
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
