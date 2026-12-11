/**
 * Phase 3 Form 4 clusters end to end: raw Form 4 bundle → deterministic cluster builder →
 * immutable radar.duckdb (`sql/20_form4/`) → SnapshotManager reads, filters, pinning, eviction and
 * `--from-manifest` replay. Offline: the fixture is committed, no SEC or LLM calls.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  ManifestVerificationError,
  RELEASE_DB_FILE,
  SCHEMA_VERSION,
  buildRelease,
  isForm4Input,
  releasesDirFor,
} from '../../src/db/builder.ts';
import { SAMPLE_INPUTS_DIR } from '../../src/db/snapshot-provenance.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { buildForm4Clusters } from '../../src/ingest/form4/clusters.ts';
import {
  ClustersListDataSchema,
  Form4ClusterDetailSchema,
  ReleaseEvictedError,
  type ClustersQueryOptions,
  type Form4FilingInput,
} from '../../src/shared/contracts.ts';

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/phase3-form4.json', import.meta.url));
const FIXTURE: Form4FilingInput[] = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
const EXPECTED = buildForm4Clusters(FIXTURE);
const BUNDLE_REL = 'raw/form4/source-fixture.json';

const ISSUER = { ACMI: '0001900001', VRTX: '0001900002', BLDR: '0001900003', JNTF: '0001900004', AMND: '0001900005' };
const ACMI_14D = `${ISSUER.ACMI}:14d:2026-11-12`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-form4-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', 'form4'), { recursive: true });
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), await readFile(FIXTURE_PATH));
  return dataDir;
}

async function startManager(dataDir: string): Promise<SnapshotManager> {
  const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  cleanups.push(() => manager.close());
  await manager.start();
  return manager;
}

/** Two officer buys at a new issuer: a verified 7d cluster that only appears if this bundle is read. */
function laterBundle(): Form4FilingInput[] {
  return FIXTURE.slice(0, 2).map((filing, index) => {
    const accession = `0001999999-26-90000${index}`;
    return {
      ...filing,
      accession,
      issuerCik: '0001900099',
      issuerName: 'Later Corp',
      ticker: 'LATR',
      transactions: filing.transactions.map((tx) => ({ ...tx, accession, lineId: `${accession}:ND:1` })),
    };
  });
}

describe('isForm4Input', () => {
  it('matches raw Form 4 bundles only', () => {
    expect(isForm4Input({ path: 'raw/form4/form4-daily-abc.json', kind: 'raw' })).toBe(true);
    expect(isForm4Input({ path: 'raw/form4-bulk.json', kind: 'raw' })).toBe(true);
    expect(isForm4Input({ path: 'raw/form4/notes.txt', kind: 'raw' })).toBe(false);
    expect(isForm4Input({ path: 'raw/13d/form4-like.json', kind: 'config' })).toBe(false);
    expect(isForm4Input({ path: 'raw/13d/campaigns.json', kind: 'raw' })).toBe(false);
  });
});

describe('Phase 3 Form 4 clusters release', () => {
  it('builds every window into the release and lists clusters with summary, filters and ordering (no BigInt)', async () => {
    const dataDir = await makeDataDir();
    const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', builtAt: '2026-12-07T12:00:00.000Z' });
    expect(SCHEMA_VERSION).toBe('phase4.0');
    expect(manifest.schemaVersion).toBe('phase4.0');
    expect(manifest.inputs.map((i) => [i.path, i.kind])).toEqual([[BUNDLE_REL, 'raw']]);
    expect(existsSync(join(releasesDirFor(dataDir), 'rel-1', `${RELEASE_DB_FILE}.wal`))).toBe(false);
    // The four 14d clusters surface on the Overview: 2 verified, 2 withheld.
    expect(manifest.stats).toEqual({ watchlistCount: 4, withheldCount: 2, filingCount: 4 });

    const manager = await startManager(dataDir);
    const tickers = async (options?: ClustersQueryOptions) =>
      (await manager.getClusters(options)).data.clusters.map((c) => `${c.ticker}:${c.status}`);

    const list = await manager.getClusters();
    expect(list).toMatchObject({ releaseId: 'rel-1', builtAt: '2026-12-07T12:00:00.000Z' });
    expect(list.data.window).toBe('14d');
    expect(ClustersListDataSchema.parse(JSON.parse(JSON.stringify(list.data)))).toEqual(list.data);
    // Verified before withheld, then total USD descending.
    expect(await tickers()).toEqual(['ACMI:verified', 'BLDR:verified', 'JNTF:withheld', 'AMND:withheld']);
    expect(await tickers({ window: '7d' })).toEqual(['ACMI:verified', 'JNTF:withheld', 'AMND:withheld']);
    expect(await tickers({ window: '30d' })).toEqual([
      'ACMI:verified',
      'VRTX:verified',
      'BLDR:verified',
      'JNTF:withheld',
      'AMND:withheld',
    ]);

    // Each persisted cluster summary equals the deterministic builder's output.
    for (const window of ['7d', '14d', '30d'] as const) {
      const listed = (await manager.getClusters({ window })).data.clusters;
      const expected = EXPECTED.clustersByWindow[window].map((d) => d.cluster);
      expect([...listed].sort((a, b) => a.clusterId.localeCompare(b.clusterId))).toEqual(
        [...expected].sort((a, b) => a.clusterId.localeCompare(b.clusterId)),
      );
    }

    const summary14d = {
      totalClusters: 4,
      verifiedClusters: 2,
      withheldClusters: 2,
      totalOfficers: 5,
      totalUsd: 421_300,
      openMarketVerifiedClusters: 1,
    };
    const titles14d = [
      'Chief Accounting Officer',
      'Chief Executive Officer',
      'Chief Financial Officer',
      'Chief Operating Officer',
      'President',
    ];
    expect(list.data.summary).toEqual(summary14d);
    expect(list.data.availableTitles).toEqual(titles14d);
    expect((await manager.getClusters({ window: '30d' })).data.summary).toMatchObject({
      totalClusters: 5,
      verifiedClusters: 3,
      totalOfficers: 7,
      totalUsd: 556_300,
    });

    expect(await tickers({ q: 'bldr' })).toEqual(['BLDR:verified']);
    expect(await tickers({ q: 'acme industrial' })).toEqual(['ACMI:verified']);
    expect(await tickers({ q: ISSUER.AMND })).toEqual(['AMND:withheld']);
    expect(await tickers({ q: 'operating officer' })).toEqual(['ACMI:verified']);
    expect(await tickers({ q: ':14d:2026-11-20' })).toEqual(['JNTF:withheld']);
    expect(await tickers({ status: 'withheld' })).toEqual(['JNTF:withheld', 'AMND:withheld']);
    expect(await tickers({ status: 'verified', window: '30d' })).toEqual(['ACMI:verified', 'VRTX:verified', 'BLDR:verified']);
    expect(await tickers({ title: '  president ' })).toEqual(['BLDR:verified']);
    expect(await tickers({ title: 'Chief Financial Officer' })).toEqual(['ACMI:verified', 'JNTF:withheld']);
    expect(await tickers({ title: 'Chief' })).toEqual([]); // exact title, not substring
    expect(await tickers({ title: 'chief executive officer', status: 'withheld' })).toEqual(['AMND:withheld']);

    // Summary and titles stay stable for the window even when filters match nothing.
    const none = await manager.getClusters({ q: 'no such issuer', status: 'verified', title: 'President' });
    expect(none.data.clusters).toEqual([]);
    expect(none.data.summary).toEqual(summary14d);
    expect(none.data.availableTitles).toEqual(titles14d);
  });

  it('returns cluster detail with collapsed officers, every trade and 4/A reconciliations, and null for unknown ids', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);

    for (const window of ['7d', '14d', '30d'] as const) {
      for (const expected of EXPECTED.clustersByWindow[window]) {
        const detail = await manager.getClusterDetail(expected.cluster.clusterId);
        expect(detail?.releaseId).toBe('rel-1');
        expect(detail!.data).toEqual(expected);
        expect(Form4ClusterDetailSchema.parse(JSON.parse(JSON.stringify(detail!.data)))).toEqual(detail!.data);
      }
    }

    const acmi = (await manager.getClusterDetail(ACMI_14D))!.data;
    expect(acmi.officers.map((o) => [o.officerName, o.tradeCount, o.totalUsd])).toEqual([
      ['RIVERA MARIA', 1, 120_000],
      ['PATEL ANIL', 1, 102_000],
      ['CHEN DAVID', 2, 79_300],
    ]);
    expect(acmi.trades.map((t) => t.tradeStatus).sort()).toEqual([
      'attributed',
      'attributed',
      'attributed',
      'attributed',
      'excluded_non_officer',
      'excluded_plan_indicated',
      'superseded',
    ]);
    expect(acmi.reconciliations.map((r) => r.action)).toEqual(['correct']);

    const jntf = (await manager.getClusterDetail(`${ISSUER.JNTF}:14d:2026-11-20`))!.data;
    expect(jntf.cluster).toMatchObject({ status: 'withheld', withheldReasons: ['unattributed_joint_filing'] });
    expect(jntf.trades.find((t) => t.isJointFiling)).toMatchObject({ tradeStatus: 'unattributed_joint_filing', officerCik: null });

    const amnd = (await manager.getClusterDetail(`${ISSUER.AMND}:14d:2026-11-03`))!.data;
    expect(amnd.cluster).toMatchObject({ status: 'withheld', withheldReasons: ['withheld_ambiguous_amendment'] });
    expect(amnd.reconciliations.map((r) => r.action)).toEqual(['withheld_ambiguous_amendment']);

    expect(await manager.getClusterDetail('nonexistent')).toBeNull();
    expect(await manager.getClusterDetail(`${ISSUER.VRTX}:14d:2026-11-19`)).toBeNull();
  });

  it('surfaces the 14d clusters on the Overview with honest headlines and withheld reasons', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);

    const overview = await manager.getOverview({ pillar: 'form4' });
    expect(overview.data.summary.pillars.form4).toBe(4);
    const byId = new Map(overview.data.items.map((i) => [i.id, i]));
    expect([...byId.keys()].sort()).toEqual(EXPECTED.clustersByWindow['14d'].map((d) => `cluster-${d.cluster.clusterId}`).sort());

    expect(byId.get(`cluster-${ACMI_14D}`)).toMatchObject({
      pillar: 'form4',
      ticker: 'ACMI',
      status: 'verified',
      withheldReason: null,
      filedAt: '2026-11-16',
      headline: 'Reported officer purchases (no plan indicated): 3 officers ($301,300) at Acme Industrial Corp',
    });
    const jntf = byId.get(`cluster-${ISSUER.JNTF}:14d:2026-11-20`)!;
    expect(jntf.status).toBe('withheld');
    expect(jntf.headline).toMatch(/withheld/i);
    expect(jntf.withheldReason).toMatch(/joint Form 4 filing/);
    const amnd = byId.get(`cluster-${ISSUER.AMND}:14d:2026-11-03`)!;
    expect(amnd.status).toBe('withheld');
    expect(amnd.withheldReason).toMatch(/Form 4\/A amendment/);
  });

  it('dedupes accessions across bundles, preferring daily XML and preserving a non-null ticker', async () => {
    const dataDir = await makeDataDir();
    const daily = FIXTURE[0]!;
    const bulkCopy: Form4FilingInput = {
      ...daily,
      sourceKind: 'bulk_tsv',
      timestampPrecision: 'filing_date',
      edgarAcceptanceTime: `${daily.filingDate}T23:59:59.000Z`,
      ticker: null,
    };
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', 'form4', 'zz-bulk.json'), JSON.stringify([bulkCopy]));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);
    expect((await manager.getClusterDetail(ACMI_14D))!.data).toEqual(
      EXPECTED.clustersByWindow['14d'].find((d) => d.cluster.clusterId === ACMI_14D),
    );
  });

  it('pins ?releaseId= for list and detail and raises ReleaseEvictedError once evicted', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-a' });
    const manager = await startManager(dataDir);

    // rel-b drops the VRTX filings, so its 30d cluster disappears.
    const vrtx = `${ISSUER.VRTX}:30d:2026-11-19`;
    await writeFile(
      join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')),
      JSON.stringify(FIXTURE.filter((f) => f.issuerCik !== ISSUER.VRTX)),
    );
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-b' });
    await manager.refresh();

    expect((await manager.getClusters({ window: '30d' })).data.summary.totalClusters).toBe(4);
    const pinned = await manager.getClusters({ window: '30d', releaseId: 'rel-a' });
    expect(pinned.releaseId).toBe('rel-a');
    expect(pinned.data.summary.totalClusters).toBe(5);
    expect((await manager.getClusterDetail(vrtx, { releaseId: 'rel-a' }))?.releaseId).toBe('rel-a');
    expect(await manager.getClusterDetail(vrtx)).toBeNull();

    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-c' });
    await manager.refresh();
    await expect(manager.getClusters({ releaseId: 'rel-a' })).rejects.toBeInstanceOf(ReleaseEvictedError);
    const evicted = await manager.getClusterDetail(vrtx, { releaseId: 'rel-a' }).catch((error: unknown) => error);
    expect(evicted).toBeInstanceOf(ReleaseEvictedError);
    expect(evicted).toMatchObject({ requestedReleaseId: 'rel-a', currentReleaseId: 'rel-c' });
    expect((await manager.getClusters({ releaseId: 'rel-b' })).releaseId).toBe('rel-b');
  });

  it('--from-manifest replays Form 4 inputs identically and refuses a tampered or missing bundle', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const release1 = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);
    const originalLists = await Promise.all((['7d', '14d', '30d'] as const).map((window) => manager.getClusters({ window })));
    const originalDetail = await manager.getClusterDetail(ACMI_14D);
    const originalOverview = await manager.getOverview();

    // A later ingest bundle must not leak into the replay.
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', 'form4', 'later.json'), JSON.stringify(laterBundle()));
    const manifestPath = join(releasesDir, 'rel-1', MANIFEST_FILE);
    const replay = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-replay', fromManifestPath: manifestPath });
    expect(replay.inputs).toEqual(release1.inputs);
    expect(replay.stats).toEqual(release1.stats);
    await manager.refresh();
    const replayLists = await Promise.all((['7d', '14d', '30d'] as const).map((window) => manager.getClusters({ window })));
    expect(replayLists.map((l) => l.releaseId)).toEqual(['rel-replay', 'rel-replay', 'rel-replay']);
    expect(replayLists.map((l) => l.data)).toEqual(originalLists.map((l) => l.data));
    expect((await manager.getClusterDetail(ACMI_14D))!.data).toEqual(originalDetail!.data);
    expect((await manager.getOverview()).data).toEqual(originalOverview.data);

    const bundlePath = join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/'));
    const bytes = await readFile(bundlePath);
    bytes[bytes.indexOf('ACMI')] = 'Q'.charCodeAt(0);
    await writeFile(bundlePath, bytes);
    const tampered = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-tampered', fromManifestPath: manifestPath }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    expect((tampered as ManifestVerificationError).problems).toEqual([expect.stringMatching(/^raw\/form4\/source-fixture\.json: sha256 /)]);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);

    await rm(bundlePath);
    const missing = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-missing', fromManifestPath: manifestPath }).catch(
      (error: unknown) => error,
    );
    expect(missing).toBeInstanceOf(ManifestVerificationError);
    expect((missing as ManifestVerificationError).problems).toEqual([`${BUNDLE_REL}: missing`]);

    // A normal build does read the later bundle.
    await writeFile(bundlePath, await readFile(FIXTURE_PATH));
    const fresh = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-fresh' });
    expect(fresh.inputs.map((i) => i.path)).toEqual(['raw/form4/later.json', BUNDLE_REL]);
    await manager.refresh();
    expect((await manager.getClusters({ q: 'latr', window: '7d' })).data.clusters.map((c) => c.status)).toEqual(['verified']);
  });

  it('excludes withheld clusters from openMarketVerifiedClusters even if a partial attributed trade is open-market', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-clusters-om-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', 'form4'), { recursive: true });
    // Take only JNTF's filings and mark its single attributed CFO purchase as open-market verified.
    const jntfFilings = FIXTURE.filter((f) => f.issuerCik === '0001900004').map((f) =>
      f.reportingOwners.length === 1
        ? {
            ...f,
            footnotes: [{ id: 'F1', text: 'Purchased in open market transactions.' }],
            transactions: f.transactions.map((tx) => ({ ...tx, footnoteIds: ['F1'] })),
          }
        : f,
    );
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', 'form4', 'jntf.json'), JSON.stringify(jntfFilings));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-om' });
    const manager = await startManager(dataDir);
    const list = await manager.getClusters({ window: '14d' });
    expect(list.data.clusters).toHaveLength(1);
    expect(list.data.clusters[0]).toMatchObject({ status: 'withheld', footnoteVerifiedOpenMarket: true });
    expect(list.data.summary).toMatchObject({
      totalClusters: 1,
      verifiedClusters: 0,
      withheldClusters: 1,
      openMarketVerifiedClusters: 0,
    });
  });
});
