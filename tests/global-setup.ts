import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Gives each run a temp folder of its own and removes it at the end. Vitest can stop a worker before its `exit` handlers
 * run, and each worker would then leave its template databases behind, about 20 to 40 MB every time.
 */
export default async function ownTempFolder(): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), 'ar-test-run-'));
  process.env.TMPDIR = dir;
  return () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
