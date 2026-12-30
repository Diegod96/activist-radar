/**
 * Phase 0 publication acceptance tests: OS-held writer lock under SIGKILL, failed-build
 * safety, retained `?releaseId=` reads with eviction, and manifest replay
 * with tamper detection. Local PGlite database in temp dirs; child writers are real processes.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  MANIFEST_FILE,
  ManifestVerificationError,
  type RawCampaignBundleSchema,
  buildRelease,
  readCurrentPointer,
  releasesDirFor,
} from '../../src/db/builder.ts';
import { BuildLockHeldError, acquireBuildLock } from '../../src/db/lock.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { fixture, writeFixtureFiles } from '../restore/fixture.ts';
import { releaseFiles } from './helpers/filings.ts';
import {
  NoReleasePublishedError,
  OverviewDataSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
  type Form4FilingInput,
} from '../../src/shared/contracts.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKER = fileURLToPath(new URL('./helpers/lock-worker.ts', import.meta.url));
const BUILD_CLI = fileURLToPath(new URL('../../src/cli/build.ts', import.meta.url));
const FIXTURE_IDS = ['campaign-0009990001:0009991001', 'cluster-0009990001:14d:2026-12-18', '13f:edge:2026Q3:0009991001:0009991002'];

const [baseCampaign] = [...releaseFiles()].find(([path]) => path.startsWith('raw/13d/'))![1] as z.infer<typeof RawCampaignBundleSchema>;
/** One more campaign, in a bundle of its own. */
const EXTRA_ID = 'campaign-0009990002:0009991001';
const EXTRA_BUNDLE = JSON.stringify([{
  ...baseCampaign!, campaignKey: '0009990002:0009991001', issuerCik: '0009990002', ticker: null, issuerName: 'Fixture Inlet Corp.',
  filings: [{ ...baseCampaign!.filings[0]!, accession: '0009991001-26-000050', filingDate: '2026-12-21', edgarAcceptanceTime: '2026-12-21T16:05:00-05:00', edgarUrl: 'urn:activist-radar:fixture:0009991001-26-000050' }],
}]);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-publication-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  for (const name of ['p', 'a', 'b'] as const) await writeFixtureFiles(dataDir, name);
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
  it('records the filing coverage of a release', async () => {
    const dataDir = await makeDataDir();
    const manifest = await buildRelease({ dataDir, builtAt: '2026-12-11T12:00:00Z' });
    expect(manifest.filingCoverage).toEqual({
      schedule13d: { earliest: '2026-12-16', latest: '2026-12-22' },
      form4: { earliest: '2026-12-17', latest: '2026-12-21' },
      form13f: { earliest: '2026-08-13', latest: '2026-11-13' },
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
    expect(seeded.data.items.map(({ id }) => id)).toEqual(FIXTURE_IDS);
    expect((await manager.getOverview()).data.items).toEqual(seeded.data.items);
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
    expect(overview.data.items).toHaveLength(FIXTURE_IDS.length);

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
    expect(initial.data.summary.totalItems).toBe(FIXTURE_IDS.length);
    expect(initial.data.items.map((i) => i.id)).not.toContain(EXTRA_ID);

    await writeFile(join(dataDir, 'raw', '13d', 'campaign-extra.json'), EXTRA_BUNDLE);
    await buildRelease({ dataDir, releaseId: 'rel-b' });
    await manager.refresh();
    await buildRelease({ dataDir, releaseId: 'rel-c' });
    await manager.refresh();

    expect(manager.getRetainedReleaseIds()).toEqual(['rel-c', 'rel-b']);
    expect(existsSync(join(releasesDir, 'rel-a'))).toBe(false); // pruned on disk

    const latest = await manager.getOverview();
    expect(latest.releaseId).toBe('rel-c');
    expect(latest.data.items.map((i) => i.id)).toContain(EXTRA_ID);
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
    await writeFile(join(dataDir, 'raw', '13d', 'campaign-extra.json'), EXTRA_BUNDLE);
    await buildRelease({ dataDir, releaseId: 'rel-b' });
    await manager.refresh();

    const pinned = await manager.getOverview({ releaseId: 'rel-a' });
    expect(pinned.releaseId).toBe('rel-a');
    expect(pinned.data.items).toHaveLength(FIXTURE_IDS.length);
    expect((await manager.getOverview()).data.items).toHaveLength(FIXTURE_IDS.length + 1);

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
    await writeFile(join(dataDir, 'raw', '13d', 'campaign-extra.json'), EXTRA_BUNDLE);
    // One of the two officers leaves the cluster in doubt.
    const [[path, [purchase]]] = [...releaseFiles()].filter(([name]) => name.startsWith('raw/form4/')) as [[string, [Form4FilingInput]]];
    await writeFile(join(dataDir, path), JSON.stringify([{ ...purchase, formType: '4/A', dateOfOrigSub: null }]));
    await buildRelease({ dataDir, releaseId: 'rel-1', builtAt: '2026-12-06T12:00:00.000Z' });
    const manager = startManager(releasesDirFor(dataDir));
    await manager.start();

    const all = await manager.getOverview();
    expect(all.builtAt).toBe('2026-12-06T12:00:00.000Z');
    expect(OverviewDataSchema.parse(JSON.parse(JSON.stringify(all.data)))).toEqual(all.data);
    expect(all.data.summary).toEqual({
      totalItems: 4,
      verifiedCount: 3,
      withheldCount: 1,
      pillars: { d13: 2, form4: 1, f13: 1 },
    });
    expect(all.data.items.map((i) => [i.id, i.filedAt])).toEqual([
      [FIXTURE_IDS[0], '2026-12-22'], [EXTRA_ID, '2026-12-21'], [FIXTURE_IDS[1], '2026-12-21'], [FIXTURE_IDS[2], '2026-11-13'],
    ]);

    expect((await manager.getOverview({ q: 'LANTERN' })).data.items.map((i) => i.id)).toEqual([FIXTURE_IDS[0], EXTRA_ID, FIXTURE_IDS[2]]);
    expect((await manager.getOverview({ q: 'fxhr' })).data.items).toHaveLength(3);
    expect((await manager.getOverview({ q: '0009990002' })).data.items.map((i) => i.id)).toEqual([EXTRA_ID]);
    expect((await manager.getOverview({ pillar: 'form4', status: 'withheld' })).data.items.map((i) => i.id)).toEqual([FIXTURE_IDS[1]]);
    const none = await manager.getOverview({ q: 'no such issuer' });
    expect(none.data.items).toEqual([]);
    expect(none.data.summary.totalItems).toBe(4);
  });

  it('5. --from-manifest replays the exact inputs and refuses a mutated input', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const profile = fixture.activeAiProfile;
    await writeFile(join(dataDir, 'raw', 'company_tickers-0001.json'), '{"0":{"cik_str":1746473,"ticker":"PLRX"}}');
    const release1 = await buildRelease({ dataDir, releaseId: 'rel-1', activeAiProfile: profile });
    // Of the two saved summaries, only the one of the current evidence is part of the release.
    const [stale, summary] = [...releaseFiles().keys()].filter((path) => path.startsWith('cache/extractions/'));
    const kinds = new Map<string, string>(release1.inputs.map((i) => [i.path, i.kind]));
    expect([kinds.get(summary!), kinds.get(stale!), kinds.get('raw/company_tickers-0001.json')]).toEqual(['extraction', undefined, 'raw']);
    expect(release1.inputs).toHaveLength(releaseFiles().size);
    expect(release1.stats).toEqual({ watchlistCount: 1, withheldCount: 0, filingCount: 3 });

    const manager = startManager(releasesDir);
    await manager.start();
    const original = await manager.getOverview();

    // New inputs arrive after release 1: another model's summary and a new raw file.
    const otherModel = { ...(releaseFiles().get(summary!) as object), aiProfile: 'openai:gpt-6.2-sol' };
    await writeFile(join(dataDir, 'cache', 'extractions', `${'b'.repeat(64)}.json`), JSON.stringify(otherModel));
    await writeFile(join(dataDir, 'raw', '13d', 'campaign-extra.json'), EXTRA_BUNDLE);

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

    // An older release may list a file of saved overview entries. It is not rebuilt without them.
    const saved = { path: 'raw/overview-items.json', kind: 'raw' as const, sha256: createHash('sha256').update('[]').digest('hex'), bytes: 2 };
    await writeFile(join(dataDir, saved.path), '[]');
    const olderManifest = join(dataDir, 'older-manifest.json');
    await writeFile(olderManifest, JSON.stringify({ ...JSON.parse(await readFile(release1Manifest, 'utf8')), inputs: [...release1.inputs, saved] }));
    await expect(buildRelease({ dataDir, releaseId: 'rel-older', fromManifestPath: olderManifest })).rejects.toThrow(
      `${saved.path}: saved overview entries are no longer read`,
    );
    expect(await currentReleaseId(releasesDir)).toBe('rel-replay');

    // Flip one byte (same size) in a raw input listed in the manifest.
    const rawInput = [...releaseFiles().keys()].find((path) => path.startsWith('raw/13d/'))!;
    const rawPath = join(dataDir, rawInput);
    const bytes = await readFile(rawPath);
    const at = bytes.indexOf('FXHR');
    bytes[at] = 'Q'.charCodeAt(0);
    await writeFile(rawPath, bytes);

    const tampered = await buildRelease({ dataDir, releaseId: 'rel-tampered', fromManifestPath: release1Manifest }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    expect((tampered as ManifestVerificationError).problems).toEqual([expect.stringContaining(`${rawInput}: sha256 `)]);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);
    expect(await currentReleaseId(releasesDir)).toBe('rel-replay');

    const cli = await spawnTs(BUILD_CLI, ['--data-dir', dataDir, '--from-manifest', release1Manifest, '--release-id', 'rel-cli']).exited;
    expect(cli.code).toBe(3);
    expect(cli.stderr).toContain('Manifest verification failed');
    expect(cli.stderr).toContain(`${rawInput}: sha256`);
    expect(existsSync(join(releasesDir, 'rel-cli'))).toBe(false);

    await rm(join(dataDir, 'raw', 'company_tickers-0001.json'));
    await expect(buildRelease({ dataDir, fromManifestPath: release1Manifest })).rejects.toThrow(/company_tickers-0001\.json: missing/);
    expect(await currentReleaseId(releasesDir)).toBe('rel-replay');
  }, 30_000);
});
