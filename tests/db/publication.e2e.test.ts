/**
 * Phase 0 publication acceptance tests: OS-held writer lock under SIGKILL, failed-build
 * safety, retained `?releaseId=` reads with eviction, and manifest replay
 * with tamper detection. Local PGlite database in temp dirs; child writers are real processes.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  ManifestVerificationError,
  buildRelease,
  readCurrentPointer,
  releasesDirFor,
} from '../../src/db/builder.ts';
import { BuildLockHeldError, acquireBuildLock } from '../../src/db/lock.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import {
  NoReleasePublishedError,
  OverviewDataSchema,
  OverviewItemSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
  type OverviewItem,
} from '../../src/shared/contracts.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKER = fileURLToPath(new URL('./helpers/lock-worker.ts', import.meta.url));
const BUILD_CLI = fileURLToPath(new URL('../../src/cli/build.ts', import.meta.url));
const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/phase0-overview.json', import.meta.url));
const FIXTURE_ITEMS: OverviewItem[] = OverviewItemSchema.array().parse(JSON.parse(await readFile(FIXTURE_PATH, 'utf8')));

const EXTRA_ITEM: OverviewItem = {
  id: '13d-0001104659-25-021828',
  issuerCik: '0001679273',
  ticker: 'LW',
  issuerName: 'Lamb Weston Holdings, Inc.',
  pillar: '13d',
  headline: 'Continental Grain Co filed Schedule 13D/A on Lamb Weston Holdings',
  filedAt: '2025-03-07',
  status: 'verified',
  withheldReason: null,
  edgarUrl: 'https://www.sec.gov/Archives/edgar/data/1679273/000110465925021828/0001104659-25-021828-index.htm',
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-publication-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'raw'), { recursive: true });
  await writeFile(join(dataDir, 'raw', 'overview-items.json'), await readFile(FIXTURE_PATH));
  return dataDir;
}

function startManager(releasesDir: string): SnapshotManager {
  const manager = new SnapshotManager({ releasesDir, pollIntervalMs: 60_000 });
  cleanups.push(() => manager.close());
  return manager;
}

async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Spawns `node --import tsx <script>` directly (no tsx wrapper process between us and the writer). */
function spawnTs(script: string, args: string[]) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<ChildResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => undefined);
  });
  return { child, exited };
}

async function currentReleaseId(releasesDir: string): Promise<string | undefined> {
  return (await readCurrentPointer(releasesDir))?.releaseId;
}

async function expectCompleteRelease(releasesDir: string, releaseId: string): Promise<void> {
  const dir = join(releasesDir, releaseId);
  const files = await readdir(dir);
  expect(files.sort()).toEqual(['manifest.json']);
  const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')));
  expect(manifest.releaseId).toBe(releaseId);
}

describe('Phase 0 publication', () => {
  it('records filing coverage for a release built from curated overview rows', async () => {
    const dataDir = await makeDataDir();
    const manifest = await buildRelease({ dataDir, builtAt: '2026-12-11T12:00:00Z' });
    expect(manifest.filingCoverage).toEqual({
      schedule13d: { earliest: '2025-03-10', latest: '2025-03-10' },
      form4: { earliest: '2025-01-13', latest: '2025-01-14' },
      form13f: { earliest: '2025-05-15', latest: '2025-05-15' },
    });
  });

  it('1. SIGKILLed writer releases the OS lock; exactly one replacement writer publishes and reader sees it', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const barriers = join(dataDir, 'barriers');
    await mkdir(barriers);
    await buildRelease({ dataDir, releaseId: 'rel-seed' });

    // Writer A takes the lock, then dies without any cleanup.
    const aAcquired = join(barriers, 'a.acquired');
    const writerA = spawnTs(WORKER, [dataDir, 'rel-a', aAcquired]);
    await waitForFile(aAcquired);
    await expect(acquireBuildLock(releasesDir)).rejects.toBeInstanceOf(BuildLockHeldError);
    writerA.child.kill('SIGKILL');
    expect((await writerA.exited).signal).toBe('SIGKILL');

    // Writer B reclaims the stale lockfile; only then does Writer C contend.
    const bAcquired = join(barriers, 'b.acquired');
    const bRelease = join(barriers, 'b.release');
    const writerB = spawnTs(WORKER, [dataDir, 'rel-b', bAcquired, bRelease]);
    await waitForFile(bAcquired);

    const writerC = await spawnTs(BUILD_CLI, ['--data-dir', dataDir, '--release-id', 'rel-c']).exited;
    expect(writerC.code).toBe(2);
    expect(writerC.stderr).toMatch(/lock held/i);
    expect(existsSync(join(releasesDir, 'rel-c'))).toBe(false);

    await writeFile(bRelease, 'go');
    const resultB = await writerB.exited;
    expect(resultB.code, resultB.stderr).toBe(0);
    expect(JSON.parse(resultB.stdout)).toEqual({ releaseId: 'rel-b' });
    expect(await currentReleaseId(releasesDir)).toBe('rel-b');
    await expectCompleteRelease(releasesDir, 'rel-b');
    expect(existsSync(join(releasesDir, 'rel-a'))).toBe(false);

    const manager = startManager(releasesDir);
    await manager.start();
    expect((await manager.getCurrentInfo())?.releaseId).toBe('rel-b');
    expect((await manager.getOverview()).releaseId).toBe('rel-b');
    const seeded = await manager.getOverview({ releaseId: 'rel-seed' });
    expect(seeded.releaseId).toBe('rel-seed');
    expect(seeded.data.items).toEqual(
      FIXTURE_ITEMS.slice().sort((a, b) => (a.filedAt === b.filedAt ? (a.id < b.id ? -1 : 1) : a.filedAt > b.filedAt ? -1 : 1)),
    );
  }, 60_000);

  /** Leaves the lock file of a dead process, then starts a writer that pauses while reclaiming it. */
  async function pausedReclaim(pauseAt: 'readFile' | 'unlink') {
    const dataDir = await makeDataDir();
    const lockPath = join(releasesDirFor(dataDir), '.build.lock');
    await mkdir(releasesDirFor(dataDir));
    const dead = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.on('close', resolve));
    await writeFile(lockPath, `${dead.pid}\n`);
    const file = (name: string) => join(dataDir, name);
    const slow = spawnTs(WORKER, [dataDir, 'rel-slow', file('slow.acquired'), file('go'), pauseAt, file('slow.paused')]);
    await waitForFile(file('slow.paused-1'));
    return { dataDir, lockPath, file, slow };
  }

  it('does not delete the lock of a writer that reclaimed the same stale lock file first', async () => {
    const { dataDir, lockPath, file, slow } = await pausedReclaim('readFile');
    const fast = spawnTs(WORKER, [dataDir, 'rel-fast', file('fast.acquired'), file('go')]);
    await waitForFile(file('fast.acquired'));

    await writeFile(file('slow.paused-2.resume'), '');
    await writeFile(file('slow.paused-1.resume'), '');
    // The slow writer must give up while the fast one still holds the lock.
    await Promise.race([slow.exited, waitForFile(file('slow.acquired'))]);
    expect(existsSync(file('slow.acquired'))).toBe(false);
    expect((await slow.exited).stderr).toContain('Another build holds the release lock');
    expect((await readFile(lockPath, 'utf8')).trim()).toBe(String(fast.child.pid));

    await writeFile(file('go'), '');
    const result = await fast.exited;
    expect(result.code, result.stderr).toBe(0);
    expect(await readdir(releasesDirFor(dataDir))).not.toContainEqual(expect.stringContaining('.lock'));
  }, 60_000);

  it('does not delete the lock of a writer that acquired while the previous holder was exiting', async () => {
    const { dataDir, lockPath, file, slow } = await pausedReclaim('readFile');
    const fast = spawnTs(WORKER, [dataDir, 'rel-fast', file('fast.acquired'), file('fast.go')]);
    await waitForFile(file('fast.acquired'));
    await writeFile(file('slow.paused-1.resume'), '');
    await waitForFile(file('slow.paused-2')); // It has read the live PID of `fast` but not checked it yet.
    await writeFile(file('fast.go'), '');
    expect((await fast.exited).code).toBe(0);

    const lock = await acquireBuildLock(releasesDirFor(dataDir));
    try {
      await writeFile(file('slow.paused-2.resume'), '');
      await Promise.race([slow.exited, waitForFile(file('slow.acquired'))]);
      expect(existsSync(file('slow.acquired'))).toBe(false);
      expect((await slow.exited).stderr).toContain('Another build holds the release lock');
      expect((await readFile(lockPath, 'utf8')).trim()).toBe(String(process.pid));
    } finally {
      await lock.release();
    }
  }, 60_000);

  it('recovers when a writer dies while it is reclaiming a stale lock file', async () => {
    const { dataDir, slow } = await pausedReclaim('unlink');
    await expect(acquireBuildLock(releasesDirFor(dataDir))).rejects.toBeInstanceOf(BuildLockHeldError);
    slow.child.kill('SIGKILL');
    await slow.exited;
    await buildRelease({ dataDir, releaseId: 'rel-next' });
    expect(await currentReleaseId(releasesDirFor(dataDir))).toBe('rel-next');
    expect(await readdir(releasesDirFor(dataDir))).not.toContainEqual(expect.stringContaining('.lock'));
  }, 60_000);

  it('2. a build that fails before the swap leaves the release pointer and prior release intact', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    await buildRelease({ dataDir, releaseId: 'rel-1' });
    const pointerBefore = await readCurrentPointer(releasesDir);

    await expect(
      buildRelease({
        dataDir,
        releaseId: 'rel-2',
        onBeforeCommit: () => {
          throw new Error('injected failure before commit');
        },
      }),
    ).rejects.toThrow(/injected failure/);

    expect(await readCurrentPointer(releasesDir)).toEqual(pointerBefore);
    expect(existsSync(join(releasesDir, 'rel-2'))).toBe(false);
    await expectCompleteRelease(releasesDir, 'rel-1');

    const manager = startManager(releasesDir);
    await manager.start();
    const overview = await manager.getOverview();
    expect(overview.releaseId).toBe('rel-1');
    expect(overview.data.items).toHaveLength(FIXTURE_ITEMS.length);

    // The lock was released in `finally`: the next build publishes normally.
    await buildRelease({ dataDir, releaseId: 'rel-3' });
    expect(await currentReleaseId(releasesDir)).toBe('rel-3');
  });

  it('3. each read uses the current release and evicted releases are pruned on publish', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    await buildRelease({ dataDir, releaseId: 'rel-a' });

    const manager = startManager(releasesDir);
    await manager.start();
    const initial = await manager.getOverview();
    expect(initial.releaseId).toBe('rel-a');
    expect(initial.data.summary.totalItems).toBe(FIXTURE_ITEMS.length);
    expect(initial.data.items.map((i) => i.id)).not.toContain(EXTRA_ITEM.id);

    await writeFile(join(dataDir, 'raw', 'overview-items-b.json'), JSON.stringify([EXTRA_ITEM]));
    await buildRelease({ dataDir, releaseId: 'rel-b' });
    await manager.refresh();
    await buildRelease({ dataDir, releaseId: 'rel-c' });
    await manager.refresh();

    expect(manager.getRetainedReleaseIds()).toEqual(['rel-c', 'rel-b']);
    expect(existsSync(join(releasesDir, 'rel-a'))).toBe(false); // pruned on disk

    const latest = await manager.getOverview();
    expect(latest.releaseId).toBe('rel-c');
    expect(latest.data.items.map((i) => i.id)).toContain(EXTRA_ITEM.id);
    await expect(manager.getOverview({ releaseId: 'rel-a' })).rejects.toBeInstanceOf(ReleaseEvictedError);
  });

  it('4. ?releaseId= reads a retained release and raises ReleaseEvictedError once it is evicted', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);

    const empty = startManager(releasesDir);
    await empty.start();
    expect(await empty.getCurrentInfo()).toBeNull();
    await expect(empty.getOverview()).rejects.toBeInstanceOf(NoReleasePublishedError);

    await buildRelease({ dataDir, releaseId: 'rel-a' });
    const manager = startManager(releasesDir);
    await manager.start();
    await writeFile(join(dataDir, 'raw', 'overview-items-b.json'), JSON.stringify([EXTRA_ITEM]));
    await buildRelease({ dataDir, releaseId: 'rel-b' });
    await manager.refresh();

    const pinned = await manager.getOverview({ releaseId: 'rel-a' });
    expect(pinned.releaseId).toBe('rel-a');
    expect(pinned.data.items).toHaveLength(FIXTURE_ITEMS.length);
    expect((await manager.getOverview()).data.items).toHaveLength(FIXTURE_ITEMS.length + 1);

    await buildRelease({ dataDir, releaseId: 'rel-c' });
    await manager.refresh();
    const evicted = await manager.getOverview({ releaseId: 'rel-a' }).catch((error: unknown) => error);
    expect(evicted).toBeInstanceOf(ReleaseEvictedError);
    expect(evicted).toMatchObject({ requestedReleaseId: 'rel-a', currentReleaseId: 'rel-c' });
    expect((await manager.getOverview({ releaseId: 'rel-b' })).releaseId).toBe('rel-b');

    // Restarting SnapshotManager reconciles both current and prior releases recorded in the release pointer.
    const restarted = startManager(releasesDir);
    await restarted.start();
    expect(restarted.getRetainedReleaseIds()).toEqual(['rel-c', 'rel-b']);
    expect((await restarted.getOverview({ releaseId: 'rel-b' })).releaseId).toBe('rel-b');

    // Skipping an intermediate publication evicts the pruned release instead of keeping a stale handle.
    await buildRelease({ dataDir, releaseId: 'rel-d' });
    await buildRelease({ dataDir, releaseId: 'rel-e' });
    await restarted.refresh();
    expect(restarted.getRetainedReleaseIds()).toEqual(['rel-e', 'rel-d']);
    await expect(restarted.getOverview({ releaseId: 'rel-c' })).rejects.toBeInstanceOf(ReleaseEvictedError);
    expect((await restarted.getOverview({ releaseId: 'rel-d' })).releaseId).toBe('rel-d');

    // Previously pruned release IDs remain permanently reserved and cannot be reused.
    await expect(buildRelease({ dataDir, releaseId: 'rel-a' })).rejects.toThrow(/already been used/);
  });

  it('rejects re-acquiring the writer lock via a symlinked releases directory in the same process', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    await mkdir(releasesDir, { recursive: true });
    const aliasDir = join(dataDir, 'releases-link');
    await symlink(releasesDir, aliasDir);

    const lock = await acquireBuildLock(releasesDir);
    try {
      await expect(acquireBuildLock(aliasDir)).rejects.toBeInstanceOf(BuildLockHeldError);
    } finally {
      await lock.release();
    }
  });

  it('filters by q, pillar and status while the summary reflects the whole release (no BigInt)', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, releaseId: 'rel-1', builtAt: '2026-12-06T12:00:00.000Z' });
    const manager = startManager(releasesDirFor(dataDir));
    await manager.start();

    const all = await manager.getOverview();
    expect(all.builtAt).toBe('2026-12-06T12:00:00.000Z');
    expect(OverviewDataSchema.parse(JSON.parse(JSON.stringify(all.data)))).toEqual(all.data);
    expect(all.data.summary).toEqual({
      totalItems: 6,
      verifiedCount: 4,
      withheldCount: 2,
      pillars: { d13: 3, form4: 2, f13: 1 },
    });
    expect(all.data.items.map((i) => i.filedAt)).toEqual(['2025-05-15', '2025-03-10', '2025-03-10', '2025-03-10', '2025-01-14', '2025-01-13']);

    expect((await manager.getOverview({ q: 'SABA' })).data.items.map((i) => i.id)).toEqual([
      '13f-0001062993-25-009540',
      '13d-0001062993-25-005057',
    ]);
    expect((await manager.getOverview({ q: 'plrx' })).data.items).toHaveLength(1);
    expect((await manager.getOverview({ q: '0001679273' })).data.items).toHaveLength(2);
    expect((await manager.getOverview({ pillar: 'form4', status: 'withheld' })).data.items.map((i) => i.id)).toEqual([
      'form4-0001679273-25-000002',
    ]);
    const none = await manager.getOverview({ q: 'no such issuer' });
    expect(none.data.items).toEqual([]);
    expect(none.data.summary.totalItems).toBe(6);
  });

  it('5. --from-manifest replays the exact inputs and refuses a mutated input', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const profile = 'anthropic:claude-sonnet-5-5-20260929';
    await mkdir(join(dataDir, 'cache', 'extractions'), { recursive: true });
    await writeFile(join(dataDir, 'raw', 'company_tickers-0001.json'), '{"0":{"cik_str":1746473,"ticker":"PLRX"}}');
    await writeFile(
      join(dataDir, 'cache', 'extractions', 'mistras-anthropic.json'),
      JSON.stringify({
        itemId: '13d-0000950170-25-036701',
        aiProfile: profile,
        status: 'verified',
        headline: 'Mill Road Capital III amended its Schedule 13D on Mistras Group',
        withheldReason: null,
      }),
    );

    const release1 = await buildRelease({ dataDir, releaseId: 'rel-1', activeAiProfile: profile });
    expect(release1.inputs.map((i) => [i.path, i.kind])).toEqual([
      ['cache/extractions/mistras-anthropic.json', 'extraction'],
      ['raw/company_tickers-0001.json', 'raw'],
      ['raw/overview-items.json', 'raw'],
    ]);
    expect(release1.stats).toEqual({ watchlistCount: 5, withheldCount: 1, filingCount: 6 });

    const manager = startManager(releasesDir);
    await manager.start();
    const original = await manager.getOverview();

    // New inputs arrive after release 1: another model's sidecar and a new raw file.
    await writeFile(
      join(dataDir, 'cache', 'extractions', 'mistras-openai.json'),
      JSON.stringify({ itemId: '13d-0000950170-25-036701', aiProfile: 'openai:gpt-6.2-sol', headline: 'different model' }),
    );
    await writeFile(join(dataDir, 'raw', 'overview-items-late.json'), JSON.stringify([EXTRA_ITEM]));

    const release1Manifest = join(releasesDir, 'rel-1', MANIFEST_FILE);
    const replay = await buildRelease({ dataDir, releaseId: 'rel-replay', fromManifestPath: release1Manifest, activeAiProfile: 'ignored' });
    expect(replay.inputs).toEqual(release1.inputs);
    expect(replay.stats).toEqual(release1.stats);
    expect(replay.activeAiProfile).toBe(profile);
    await manager.refresh();
    const replayed = await manager.getOverview();
    expect(replayed.releaseId).toBe('rel-replay');
    expect(replayed.data).toEqual(original.data);
    expect((await manager.getOverview({ releaseId: 'rel-1' })).data).toEqual(original.data);

    // Flip one byte (same size) in a raw input listed in the manifest.
    const rawPath = join(dataDir, 'raw', 'overview-items.json');
    const bytes = await readFile(rawPath);
    const at = bytes.indexOf('PLRX');
    bytes[at] = 'Q'.charCodeAt(0);
    await writeFile(rawPath, bytes);

    const tampered = await buildRelease({ dataDir, releaseId: 'rel-tampered', fromManifestPath: release1Manifest }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    expect((tampered as ManifestVerificationError).problems).toEqual([expect.stringMatching(/^raw\/overview-items\.json: sha256 /)]);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);
    expect(await currentReleaseId(releasesDir)).toBe('rel-replay');

    const cli = await spawnTs(BUILD_CLI, ['--data-dir', dataDir, '--from-manifest', release1Manifest, '--release-id', 'rel-cli']).exited;
    expect(cli.code).toBe(3);
    expect(cli.stderr).toMatch(/Manifest verification failed.*raw\/overview-items\.json: sha256/);
    expect(existsSync(join(releasesDir, 'rel-cli'))).toBe(false);

    await rm(join(dataDir, 'raw', 'company_tickers-0001.json'));
    await expect(buildRelease({ dataDir, fromManifestPath: release1Manifest })).rejects.toThrow(/company_tickers-0001\.json: missing/);
    expect(await currentReleaseId(releasesDir)).toBe('rel-replay');
  }, 30_000);
});
