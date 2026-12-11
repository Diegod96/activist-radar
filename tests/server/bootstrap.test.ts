import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_AI_PROFILE } from '../../src/ai/config.ts';
import { exportDemoSnapshot } from '../../src/cli/export-demo.ts';
import { buildRelease, CURRENT_POINTER_FILE, MANIFEST_FILE, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import { maybeBootstrapSampleRelease } from '../../src/server/index.ts';

const dirs: string[] = [];
const SAMPLE_OPT_IN = { ACTIVIST_BOOTSTRAP_SAMPLE: 'true' };
async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ar-bootstrap-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('maybeBootstrapSampleRelease', () => {
  it.each([{}, { ACTIVIST_BOOTSTRAP_SAMPLE: 'false' }])('is a no-op when not opted in (%o)', async (env) => {
    const dataDir = await tempDataDir();
    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(false);
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('seeds a readable release when empty and never overwrites it', async () => {
    const dataDir = await tempDataDir();
    const env = SAMPLE_OPT_IN;
    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(true);

    const releasesDir = releasesDirFor(dataDir);
    const pointer = await readCurrentPointer(releasesDir);
    expect(pointer).not.toBeNull();
    const manager = new SnapshotManager({ releasesDir, pollIntervalMs: 60_000 });
    try {
      await manager.start();
      expect(manager.getCurrentInfo()?.manifest).toMatchObject({
        releaseId: pointer?.releaseId,
        sourceMode: 'sample_fixtures',
        filingCoverage: { form4: { latest: '2026-11-23' } },
      });
    } finally {
      await manager.close();
    }
    const pointerFile = join(releasesDir, CURRENT_POINTER_FILE);
    const before = (await stat(pointerFile)).mtimeMs;

    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(false);
    expect(await readCurrentPointer(releasesDir)).toEqual(pointer);
    expect((await stat(pointerFile)).mtimeMs).toBe(before);
    expect((await readdir(dataDir)).sort()).toEqual(['releases', 'sample-inputs']);
    const exported = await exportDemoSnapshot({ dataDir, out: join(dataDir, 'snapshot.json') });
    expect(exported.sourceMode).toBe('sample_fixtures');
  }, 60_000);

  it('leaves existing imports, malformed pointers and releases without pointers alone', async () => {
    const dataDir = await tempDataDir();
    const raw = join(dataDir, 'raw', '13d');
    await mkdir(raw, { recursive: true });
    await writeFile(join(raw, 'import.json'), '[]');
    expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(false);
    expect(await readdir(raw)).toEqual(['import.json']);
    expect(await readCurrentPointer(releasesDirFor(dataDir))).toBeNull();

    await rm(raw, { recursive: true });
    const pointer = join(releasesDirFor(dataDir), CURRENT_POINTER_FILE);
    await writeFile(pointer, 'malformed pointer');
    expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(false);
    expect(await readFile(pointer, 'utf8')).toBe('malformed pointer');

    await rm(pointer);
    const orphan = join(releasesDirFor(dataDir), 'existing-release');
    await mkdir(orphan);
    expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(false);
    expect((await stat(orphan)).isDirectory()).toBe(true);
    expect(await readdir(dataDir)).not.toContain('sample-inputs');
  });

  it('does not seed while another publisher owns the lock', async () => {
    const dataDir = await tempDataDir();
    const lock = await acquireBuildLock(releasesDirFor(dataDir));
    try {
      expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(false);
      expect(await readdir(dataDir)).toEqual(['releases']);
    } finally {
      await lock.release();
    }
  });

  it('isolates fixture data across replay and a subsequent EDGAR build on the same volume', async () => {
    const dataDir = await tempDataDir();
    await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN);
    const releasesDir = releasesDirFor(dataDir);
    const seed = (await readCurrentPointer(releasesDir))!;
    const replay = await buildRelease({ dataDir, fromManifestPath: join(releasesDir, seed.releaseId, MANIFEST_FILE), releaseId: 'sample-replay' });
    expect(replay.sourceMode).toBe('sample_fixtures');
    expect(replay.filingCoverage?.form4?.latest).toBe('2026-11-23');

    // Use a single offline filing to exercise the same build path as an imported EDGAR bundle.
    const campaign = JSON.parse(await readFile(new URL('../fixtures/phase1-campaigns.json', import.meta.url), 'utf8'))[0];
    await mkdir(join(dataDir, 'raw/13d'), { recursive: true });
    await writeFile(join(dataDir, 'raw/13d/imported.json'), JSON.stringify([campaign]));
    const edgar = await buildRelease({ dataDir, sourceMode: 'edgar_release', activeAiProfile: DEFAULT_AI_PROFILE, builtAt: '2027-02-01T00:00:00Z' });
    expect(edgar.inputs.map(({ path }) => path)).toEqual(['raw/13d/imported.json']);
    expect(edgar.filingCoverage).toEqual({ schedule13d: { earliest: '2025-01-21', latest: '2025-03-24' }, form4: null, form13f: null });
    await expect(exportDemoSnapshot({ dataDir, out: join(dataDir, 'edgar.json') })).resolves.toMatchObject({
      sourceMode: 'edgar_release', tour: {},
    });

    const manager = new SnapshotManager({ releasesDir });
    try {
      await manager.start();
      const app = createApp(manager);
      expect(await (await app.request('/api/health')).json()).toMatchObject({
        releaseId: edgar.releaseId, sourceMode: 'edgar_release', builtAt: edgar.builtAt, filingCoverage: edgar.filingCoverage,
      });
      expect(await (await app.request('/api/releases/by-id/sample-replay')).json()).toMatchObject({ sourceMode: 'sample_fixtures' });
      expect((await manager.getCampaigns()).data.campaigns.map((row) => row.extractionStatus)).toEqual(['pending_extraction']);
      expect((await manager.getClusters()).data.clusters).toEqual([]);
      expect((await manager.getOverlap()).data.availableQuarters).toEqual([]);
    } finally {
      await manager.close();
    }
  }, 60_000);

  it('rejects legacy fixture input and matching unmarked synthetic sidecars in live roots', async () => {
    const dataDir = await tempDataDir();
    await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN);
    const releasesDir = releasesDirFor(dataDir);
    const sample = (await readCurrentPointer(releasesDir))!;
    const legacyRawPath = 'raw/13d/phase1-campaigns.json';
    await mkdir(join(dataDir, 'raw/13d'), { recursive: true });
    await copyFile(join(dataDir, 'sample-inputs', legacyRawPath), join(dataDir, legacyRawPath));
    await expect(buildRelease({ dataDir, sourceMode: 'edgar_release' })).rejects.toThrow(/Sample inputs in live roots: raw\/13d/);
    await rm(join(dataDir, legacyRawPath));
    await copyFile(join(dataDir, 'sample-inputs', legacyRawPath), join(dataDir, 'raw/13d/test-import.json'));

    const extractionRoot = 'cache/extractions';
    const sampleExtractions = join(dataDir, 'sample-inputs', extractionRoot);
    await mkdir(join(dataDir, extractionRoot), { recursive: true });
    for (const name of await readdir(sampleExtractions)) {
      const oldSidecar = JSON.parse(await readFile(join(sampleExtractions, name), 'utf8'));
      delete oldSidecar.syntheticDemo;
      await writeFile(join(dataDir, extractionRoot, name), JSON.stringify(oldSidecar));
    }
    await expect(buildRelease({ dataDir, activeAiProfile: DEFAULT_AI_PROFILE })).rejects.toThrow(/Sample inputs in live roots: cache\/extractions/);
    expect(await readCurrentPointer(releasesDir)).toEqual(sample);
  }, 60_000);
});
