import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readExtractionSidecar, reconstructCampaignForExtraction } from '../../src/ai/cache.ts';
import { DEFAULT_AI_PROFILE, parsePinnedAiProfile } from '../../src/ai/config.ts';
import { exportDemoSnapshot } from '../../src/cli/export-demo.ts';
import { extractCampaigns } from '../../src/cli/extract.ts';
import { writeForm13fBundle } from '../../src/cli/ingest.ts';
import { bootstrapSampleRelease, buildRelease, CURRENT_POINTER_FILE, MANIFEST_FILE, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock, acquireInputCommitLock } from '../../src/db/lock.ts';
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
      expect(await manager.getCurrentInfo()).toMatchObject({
        releaseId: pointer?.releaseId,
        sourceMode: 'sample_fixtures',
        filingCoverage: { form4: { latest: '2026-11-23' } },
        servedSequence: null,
      });
    } finally {
      await manager.close();
    }
    const manifestFile = join(releasesDir, pointer!.releaseId, MANIFEST_FILE);
    const before = (await stat(manifestFile)).mtimeMs;

    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(false);
    expect(await readCurrentPointer(releasesDir)).toEqual(pointer);
    expect((await stat(manifestFile)).mtimeMs).toBe(before);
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

  it('abandons sample publication when live ingest commits during staging', async () => {
    const dataDir = await tempDataDir();
    let staged!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { staged = resolve; });
    const ingested = new Promise<void>((resolve) => { resume = resolve; });
    const bootstrap = bootstrapSampleRelease(dataDir, DEFAULT_AI_PROFILE, async (inputDir) => {
      const raw = join(inputDir, 'raw', 'form4');
      await mkdir(raw, { recursive: true });
      await copyFile(new URL('../fixtures/phase3-form4.json', import.meta.url), join(raw, 'fixture.json'));
      staged();
      await ingested;
    });
    const releasesDir = releasesDirFor(dataDir);
    try {
      await Promise.race([ready, bootstrap]);
      await writeForm13fBundle(dataDir, 'offline-ingest', []);
    } finally {
      resume();
    }
    expect(await bootstrap).toBe(false);
    expect(await readCurrentPointer(releasesDir)).toBeNull();
    expect((await readdir(dataDir)).sort()).toEqual(['raw', 'releases']);
    const manifest = await buildRelease({ dataDir, sourceMode: 'edgar_release' });
    expect(manifest.inputs.map(({ path }) => path)).toEqual([expect.stringMatching(/^raw\/13f\/offline-ingest-/)]);
  });

  it('does not publish while a writer holds the input commit lock and can retry immediately', async () => {
    const dataDir = await tempDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const lock = await acquireInputCommitLock(releasesDir);
    try {
      expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(false);
      expect(await readCurrentPointer(releasesDir)).toBeNull();
      expect((await readdir(dataDir)).sort()).toEqual(['releases']);
    } finally {
      await lock.release();
    }
    expect(await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN)).toBe(true);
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

  it('rejects renamed and reserialized demo bundles on live roots in either source mode', async () => {
    const dataDir = await tempDataDir();
    await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN);
    const releasesDir = releasesDirFor(dataDir);
    const previous = await readCurrentPointer(releasesDir);
    const sampleRoot = join(dataDir, 'sample-inputs', 'raw');
    const candidates = [
      { pillar: '13d', fixture: 'phase1-campaigns.json' },
      { pillar: '13f', fixture: 'phase4-13f.json' },
      { pillar: 'form4', fixture: 'phase3-form4.json' },
    ];
    for (const { pillar, fixture } of candidates) {
      const raw = join(dataDir, 'raw', pillar);
      await mkdir(raw, { recursive: true });
      const input = join(raw, 'renamed.json');
      const enriched = JSON.parse(await readFile(join(sampleRoot, pillar, fixture), 'utf8'));
      const versions = pillar === 'form4'
        ? [
            enriched,
            enriched.slice(-2), // The simulated KVUE rows also survive if copied into a different bundle.
            JSON.parse(await readFile(new URL('../fixtures/phase3-form4.json', import.meta.url), 'utf8')),
          ]
        : [enriched];
      for (const version of versions) {
        await writeFile(input, JSON.stringify(version));
        for (const sourceMode of ['unknown', 'edgar_release'] as const) {
          await expect(buildRelease({ dataDir, sourceMode })).rejects.toThrow(/Sample inputs in live roots/);
          expect(await readCurrentPointer(releasesDir)).toEqual(previous);
        }
      }
      await rm(input);
    }

    const form4 = JSON.parse(await readFile(join(sampleRoot, 'form4/phase3-form4.json'), 'utf8'));
    const sameIssuer = form4.at(-2);
    const accession = '0001960001-26-991001';
    await writeFile(join(dataDir, 'raw/form4/import.json'), JSON.stringify([{
      ...sameIssuer,
      accession,
      edgarUrl: `https://www.sec.gov/Archives/edgar/data/1944048/${accession.replace(/-/g, '')}/${accession}-index.htm`,
      transactions: sameIssuer.transactions.map((trade: { lineId: string }) => ({
        ...trade, accession, lineId: `${accession}:ND:1`,
      })),
    }]));
    const manifest = await buildRelease({ dataDir, sourceMode: 'edgar_release' });
    expect(manifest.filingCoverage?.form4?.latest).toBe('2026-11-18');
  }, 60_000);

  it.each([
    ['13d', 'phase1-campaigns.json'],
    ['13f', 'phase4-13f.json'],
  ])('rejects reordered %s fixtures during both publication and replay', async (pillar, fixture) => {
    const dataDir = await tempDataDir();
    const bundle = JSON.parse(await readFile(new URL(`../fixtures/${fixture}`, import.meta.url), 'utf8'));
    const records = pillar === '13d' ? bundle : bundle.filings;
    records.reverse();
    const bytes = JSON.stringify(bundle);
    for (const root of [join(dataDir, 'sample-inputs'), dataDir]) {
      const raw = join(root, 'raw', pillar);
      await mkdir(raw, { recursive: true });
      await writeFile(join(raw, 'renamed.json'), bytes);
    }
    const sample = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'reordered-sample' });
    const previous = await readCurrentPointer(releasesDirFor(dataDir));
    const fromManifestPath = join(dataDir, 'replay.json');
    for (const sourceMode of ['unknown', 'edgar_release'] as const) {
      await writeFile(fromManifestPath, JSON.stringify({ ...sample, sourceMode }));
      await expect(buildRelease({ dataDir, sourceMode })).rejects.toThrow(/Sample inputs in live roots/);
      await expect(buildRelease({ dataDir, fromManifestPath })).rejects.toThrow(/Sample inputs in live roots/);
      expect(await readCurrentPointer(releasesDirFor(dataDir))).toEqual(previous);
    }
  });

  it('rejects legacy synthetic sidecars in builds and extraction planning, preserving a genuine cache hit', async () => {
    const dataDir = await tempDataDir();
    await maybeBootstrapSampleRelease(dataDir, SAMPLE_OPT_IN);
    const releasesDir = releasesDirFor(dataDir);
    const sample = (await readCurrentPointer(releasesDir))!;
    const legacyRawPath = 'raw/13d/phase1-campaigns.json';
    await mkdir(join(dataDir, 'raw/13d'), { recursive: true });
    await copyFile(join(dataDir, 'sample-inputs', legacyRawPath), join(dataDir, legacyRawPath));
    await expect(buildRelease({ dataDir, sourceMode: 'edgar_release' })).rejects.toThrow(/Sample inputs in live roots: raw\/13d/);
    await rm(join(dataDir, legacyRawPath));
    const [campaign] = JSON.parse(await readFile(join(dataDir, 'sample-inputs', legacyRawPath), 'utf8'));
    await writeFile(join(dataDir, 'raw/13d/test-import.json'), JSON.stringify([campaign]));

    const extractionRoot = 'cache/extractions';
    const sampleExtractions = join(dataDir, 'sample-inputs', extractionRoot);
    await mkdir(join(dataDir, extractionRoot), { recursive: true });
    const profile = parsePinnedAiProfile(DEFAULT_AI_PROFILE);
    const { extractionCacheKey } = reconstructCampaignForExtraction(campaign, profile);
    const name = `${extractionCacheKey}.json`;
    const oldSidecar = JSON.parse(await readFile(join(sampleExtractions, name), 'utf8'));
    const cacheDir = join(dataDir, extractionRoot);
    const livePath = join(cacheDir, name);
    await writeFile(livePath, JSON.stringify(oldSidecar));
    await expect(readExtractionSidecar(cacheDir, oldSidecar.cacheKey)).rejects.toThrow(/simulated demo extraction/);
    delete oldSidecar.syntheticDemo;
    await writeFile(livePath, JSON.stringify(oldSidecar));
    await expect(buildRelease({ dataDir, activeAiProfile: DEFAULT_AI_PROFILE })).rejects.toThrow(/Sample inputs in live roots: cache\/extractions/);
    const modelInvoker = vi.fn();
    await expect(extractCampaigns({ dataDir, aiProfile: DEFAULT_AI_PROFILE, env: {}, modelInvoker }))
      .rejects.toThrow(/Move it outside the live cache and re-run/);
    expect(modelInvoker).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(livePath, 'utf8'))).toEqual(oldSidecar);

    oldSidecar.catalysts[0].summary = 'An independently extracted summary for the same campaign.';
    await writeFile(livePath, JSON.stringify(oldSidecar));
    await expect(readExtractionSidecar(cacheDir, oldSidecar.cacheKey)).resolves.toMatchObject({ status: 'citations_valid' });
    const summary = await extractCampaigns({ dataDir, aiProfile: DEFAULT_AI_PROFILE, env: {}, modelInvoker });
    expect(summary.results).toMatchObject([{ plan: 'cached_valid', fromCache: true }]);
    expect(modelInvoker).not.toHaveBeenCalled();
    expect(await readCurrentPointer(releasesDir)).toEqual(sample);
  }, 60_000);
});
