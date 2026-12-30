import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/**
 * The real command, in a home of its own. Its `fetch` is replaced before anything loads, so it cannot reach the SEC.
 * It reports how long after the last lock file it would have sent.
 */
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  import { statSync } from 'node:fs';
  const since = (path) => { try { return Date.now() - statSync(path).mtimeMs; } catch { return Infinity; } };
  globalThis.fetch = async (url) => {
    const waited = Math.min(since(process.env.HOME + '/.activist-radar/.build.lock'), since(process.env.ACTIVIST_DATA_DIR + '/releases/.refresh/.build.lock'));
    console.error('SENT ' + url + ' after ' + Math.round(waited) + ' ms');
    return new Response(null, { status: 404 });
  };`)}`;
const run = (home: string, dataDir: string, cli: string, args: string[]) => new Promise<{ code: unknown; output: string }>((resolve) => {
  execFile(process.execPath, ['--import', NO_NETWORK, '--import', 'tsx', cli, ...args],
    { env: { PATH: process.env.PATH, HOME: home, ACTIVIST_DATA_DIR: dataDir, SEC_USER_AGENT: 'ActivistRadarTest/0.1 test@example.org' } },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
});

it.each([
  ['src/cli/ingest.ts', ['--source', 'form4', '--date', '2026-12-01'], 'A refresh or another ingest is running'],
  ['src/cli/verify-sec.ts', [
    '--live', '--issuer-cik', '0001944048', '--13d-quarter', '2025-Q3', '--13d-quarter', '2025-Q4', '--form4-quarter', '2025-Q4',
    '--13f-archive-quarter', '2026-Q1', '--13f-manager-cik', '0001517137', '--13f-manager-cik', '0001791786',
  ], 'A refresh or another ingest is running'],
  ['src/cli/refresh.ts', ['--from-date', '2026-11-10', '--from-quarter', '2026-Q3'], 'The refresh lock is already held'],
])('%s sends nothing to the SEC while another job may, nor right after it, and leaves the locks free', async (cli, args, refusal) => {
  const home = await mkdtemp(join(tmpdir(), 'ar-ingest-lock-'));
  dirs.push(home);
  const dataDir = join(home, 'data');
  // A job with the same data directory, and one of the same user with another.
  const locks = [join(releasesDirFor(dataDir), '.refresh'), join(home, '.activist-radar')];
  for (const dir of locks) {
    const other = await acquireBuildLock(dir);
    const refused = await run(home, dataDir, cli, args);
    expect(refused.output).not.toContain('SENT');
    expect(refused).toMatchObject({ code: 1, output: expect.stringContaining(refusal) });
    await other.release();
  }

  const [, waited] = /SENT https:\/\/www\.sec\.gov\/\S+ after (\d+) ms/.exec((await run(home, dataDir, cli, args)).output)!;
  expect(Number(waited)).toBeGreaterThanOrEqual(125);
  for (const dir of locks) await (await acquireBuildLock(dir)).release();
}, 60_000);
