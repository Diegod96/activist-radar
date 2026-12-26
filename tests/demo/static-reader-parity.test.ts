/**
 * Static demo parity: the `StaticSnapshotReader` must answer every API route exactly
 * like the Postgres/PGlite `SnapshotManager` it was exported from. Offline: committed fixtures plus the
 * demo-only KVUE Form 4 enrichment and citations_valid sidecars, built in a temp directory.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSampleDemoRelease, exportReleaseSnapshot } from '../../src/cli/export-demo.ts';
import { releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import type { TickerPivotData } from '../../src/shared/contracts.ts';
import { DemoSnapshotPayloadSchema, type DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import { StaticSnapshotReader } from '../../src/web/demo/static-reader.ts';

const KVUE = '0001944048';
const LUV = '0000092380';
const ACMI = '0001900001';
const STARBOARD = '0001517137';
const ICAHN = '0000921669'; // withheld_coverage manager in 2026Q3
const CAMPAIGNS = ['0001944048:0001517137', '0000092380:0001791786', '0001864843:0001510281'];

let dataDir: string;
let json: string;
let payload: DemoSnapshotPayload;
let manager: SnapshotManager;
let duckApp: ReturnType<typeof createApp>;
let staticApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ar-demo-parity-'));
  await buildSampleDemoRelease(dataDir);
  const out = join(dataDir, 'out', 'demo-snapshot.json');
  await exportReleaseSnapshot(dataDir, out);
  json = await readFile(out, 'utf8');
  payload = DemoSnapshotPayloadSchema.parse(JSON.parse(json));
  manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  await manager.start();
  duckApp = createApp(manager);
  staticApp = createApp(new StaticSnapshotReader(payload));
}, 120_000);

afterAll(async () => {
  await manager?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function expectParity(path: string): Promise<{ status: number; body: unknown }> {
  const [duck, stat] = await Promise.all([duckApp.request(path), staticApp.request(path)]);
  const duckResult = { status: duck.status, body: await duck.json() };
  expect({ path, status: stat.status, body: await stat.json() }).toEqual({ path, ...duckResult });
  return duckResult;
}

async function expectAllParity(paths: string[], expectedStatus?: number): Promise<void> {
  for (const path of paths) {
    const { status } = await expectParity(path);
    if (expectedStatus !== undefined) expect({ path, status }).toEqual({ path, status: expectedStatus });
  }
}

describe('StaticSnapshotReader parity with SnapshotManager', () => {
  it('serves health and the current release identically', async () => {
    await expectAllParity(['/api/health', '/api/releases/current', `/api/releases/by-id/${payload.releaseId}`], 200);
    await expectAllParity(['/api/releases/by-id/evicted'], 404);
  });

  it('keeps generated purchases as local sample evidence throughout the export', () => {
    const cluster = payload.clusterDetails[payload.tour.cluster!.clusterId]!;
    expect(cluster.trades).toHaveLength(2);
    for (const trade of cluster.trades) {
      expect(trade.edgarUrl).toBe(`urn:activist-radar:sample:${trade.accession}`);
      expect(json).not.toContain(trade.accession.replaceAll('-', ''));
    }
    expect(cluster.cluster.latestEdgarUrl).toMatch(/^urn:activist-radar:sample:/);
    expect(payload.overview.items.find((i) => i.pillar === 'form4' && i.issuerCik === KVUE)?.edgarUrl).toBeNull();
  });

  it('counts a multi-filing campaign once and keeps snapshot totals across filters', async () => {
    const { data } = (await expectParity('/api/overview?pillar=13d&q=KVUE')).body as { data: DemoSnapshotPayload['overview'] };
    expect(payload.campaignDetails[CAMPAIGNS[0]!]!.campaign.filingCount).toBe(3);
    expect(data.items).toHaveLength(1);
    expect(data.summary).toEqual(payload.overview.summary);
    expect(data.summary.totalItems).toBe(payload.overview.items.length);
    expect(data.summary.pillars.d13).toBe(3);
    expect(payload.manifest.stats.filingCount).toBe(data.summary.totalItems);
  });

  it('filters the overview identically', async () => {
    await expectAllParity(
      ['/api/overview', '/api/overview?limit=2', '/api/overview?limit=1&pillar=form4', '/api/overview?limit=500', '/api/overview?pillar=13d', '/api/overview?status=verified', '/api/overview?q=KVUE', '/api/overview?q=%20kenvue%20'],
      200,
    );
  });

  it('filters campaigns identically and serves every campaign detail', async () => {
    await expectAllParity(
      [
        '/api/campaigns',
        '/api/campaigns?q=Starboard',
        '/api/campaigns?extractionStatus=citations_valid',
        '/api/campaigns?hasExhibitWarning=true',
        '/api/campaigns?hasExhibitWarning=false',
        '/api/campaigns?uncertaintyState=uncertain_amendment_target',
        `/api/campaigns?issuer=${KVUE}`,
      ],
      200,
    );
    await expectAllParity(CAMPAIGNS.map((key) => `/api/campaigns/${key}`), 200);
    await expectAllParity(['/api/campaigns/0000000001:0000000002'], 404);
  });

  it('filters clusters per window identically and serves cluster details', async () => {
    await expectAllParity(
      [
        '/api/clusters',
        '/api/clusters?window=7d',
        '/api/clusters?window=14d',
        '/api/clusters?window=30d',
        '/api/clusters?status=verified',
        '/api/clusters?window=30d&status=withheld',
        '/api/clusters?q=KVUE',
        '/api/clusters?q=financial',
        '/api/clusters?title=CEO',
        '/api/clusters?title=%20chief%20executive%20officer%20',
        `/api/clusters?issuer=${KVUE}`,
      ],
      200,
    );
    const details = Object.values(payload.clusterDetails);
    expect(details.some((d) => d.cluster.status === 'verified')).toBe(true);
    expect(details.some((d) => d.cluster.status === 'withheld')).toBe(true);
    await expectAllParity(details.map((d) => `/api/clusters/${encodeURIComponent(d.cluster.clusterId)}`), 200);
    await expectAllParity(['/api/clusters/0000000001:14d:2026-01-01'], 404);
  });

  it('serves every overlap variant, edge detail and filter identically', async () => {
    expect(payload.availableQuarters).toEqual(['2026Q3', '2026Q2']);
    await expectAllParity(
      [
        '/api/overlap',
        '/api/overlap?quarter=2026Q2',
        '/api/overlap?quarter=2026Q3',
        '/api/overlap?quarter=2025Q1',
        '/api/overlap?commonStockOnly=true',
        '/api/overlap?quarter=2026Q2&commonStockOnly=true',
        '/api/overlap?q=Starboard',
        '/api/overlap?q=KVUE',
        '/api/overlap?q=kenvue&commonStockOnly=true',
        '/api/overlap?q=1944048', // issuer CIK substring only
        '/api/overlap?q=BLDR', // Starboard's BLDR position exited in 2026Q3: not a current holder
        `/api/overlap?issuer=${KVUE}`,
        '/api/overlap?issuer=0001900003',
        `/api/overlap?quarter=2026Q2&issuer=${KVUE}`,
      ],
      200,
    );
    const edgeIds = [...new Set(Object.values(payload.overlapByVariant).flatMap((v) => v.edges.map((e) => e.edgeId)))];
    expect(edgeIds.length).toBeGreaterThan(0);
    for (const edgeId of edgeIds) {
      const id = encodeURIComponent(edgeId);
      await expectAllParity([`/api/overlap/edges/${id}`, `/api/overlap/edges/${id}?commonStockOnly=true`, `/api/overlap/edges/${id}?commonStockOnly=false`]);
    }
    await expectAllParity(['/api/overlap/edges/2026Q3:0000000001:0000000002'], 404);
  });

  it('serves manager holdings identically', async () => {
    await expectAllParity(
      [
        `/api/overlap/managers/${STARBOARD}`,
        `/api/overlap/managers/${STARBOARD}?quarter=2026Q2`,
        `/api/overlap/managers/${STARBOARD}?commonStockOnly=true`,
        `/api/overlap/managers/${STARBOARD}?quarter=2026Q2&commonStockOnly=true`,
        `/api/overlap/managers/${ICAHN}`,
        `/api/overlap/managers/${ICAHN}?commonStockOnly=true`,
      ],
      200,
    );
    await expectAllParity(
      ['/api/overlap/managers/0000000001', `/api/overlap/managers/${ICAHN}?quarter=2026Q2`, `/api/overlap/managers/${STARBOARD}?quarter=2025Q1`],
      404,
    );
  });

  it('serves ticker pivots identically, with KVUE spanning all three pillars', async () => {
    await expectAllParity(
      [
        `/api/tickers/${LUV}/pivot`,
        `/api/tickers/${ACMI}/pivot`,
        `/api/tickers/${ACMI}/pivot?quarter=2026Q3`,
        `/api/tickers/${KVUE}/pivot?quarter=2026Q2`,
        `/api/tickers/${KVUE}/pivot?quarter=2026Q3`,
        `/api/tickers/${KVUE}/pivot?quarter=2025Q1`,
      ],
      200,
    );
    const kvue = (await expectParity(`/api/tickers/${KVUE}/pivot`)).body as { data: TickerPivotData };
    expect(kvue.data.ticker).toBe('KVUE');
    expect(kvue.data.f13Holders.length).toBeGreaterThan(0);
    expect(kvue.data.form4Clusters.some((c) => c.status === 'verified')).toBe(true);
    expect(kvue.data.campaigns13d.length).toBeGreaterThan(0);
    await expectAllParity(['/api/tickers/0000000001/pivot', '/api/tickers/0000000001/pivot?quarter=2026Q3'], 404);
  });

  it('rejects stale releaseId pins with the same 409 body', async () => {
    const someEdge = payload.tour.overlap!.edgeId;
    await expectAllParity(
      [
        '/api/overview?releaseId=rel-stale',
        '/api/campaigns?releaseId=rel-stale',
        `/api/campaigns/${CAMPAIGNS[0]}?releaseId=rel-stale`,
        '/api/clusters?releaseId=rel-stale',
        `/api/clusters/${encodeURIComponent(payload.tour.cluster!.clusterId)}?releaseId=rel-stale`,
        '/api/overlap?releaseId=rel-stale',
        `/api/overlap/edges/${encodeURIComponent(someEdge)}?releaseId=rel-stale`,
        `/api/overlap/managers/${STARBOARD}?releaseId=rel-stale`,
        `/api/tickers/${KVUE}/pivot?releaseId=rel-stale`,
      ],
      409,
    );
    await expectAllParity([`/api/overview?releaseId=${payload.releaseId}`], 200);
  });
});

describe('demo snapshot payload', () => {
  it('treats a legacy export with only the old caller-provided source as unknown', async () => {
    const legacyManifest = { ...payload.manifest, sourceMode: undefined, filingCoverage: undefined };
    const legacy = DemoSnapshotPayloadSchema.parse({ ...payload, manifest: legacyManifest, sourceMode: 'edgar_release' });
    expect(legacy.sourceMode).toBe('unknown');
    const response = await createApp(new StaticSnapshotReader(legacy)).request('/api/health');
    expect(await response.json()).toMatchObject({ sourceMode: 'unknown', filingCoverage: null });
  });

  it('ships citations_valid extractions for all three campaigns', () => {
    expect(payload.sourceMode).toBe('sample_fixtures');
    expect(Object.keys(payload.campaignDetails).sort()).toEqual([...CAMPAIGNS].sort());
    for (const detail of Object.values(payload.campaignDetails)) {
      expect(detail.extraction.status).toBe('citations_valid');
      expect(detail.extraction.catalysts.length).toBeGreaterThan(0);
      const evidence = new Set(detail.currentActiveEvidence.map((p) => p.id));
      for (const id of detail.extraction.catalysts.flatMap((c) => c.paragraphIds)) expect(evidence.has(id)).toBe(true);
    }
  });

  it('points the tour at KVUE and the highest-overlap edge', () => {
    expect(payload.tour.campaign?.campaignKey).toBe('0001944048:0001517137');
    expect(payload.tour.cluster?.clusterId.startsWith(`${KVUE}:`)).toBe(true);
    const edges = Object.values(payload.overlapByVariant).flatMap((v) => v.edges);
    expect(edges.find((e) => e.edgeId === payload.tour.overlap?.edgeId)?.overlapPct).toBe(Math.max(...edges.map((e) => e.overlapPct)));
  });

  it('contains no raw CUSIPs', async () => {
    const fixture = await readFile(fileURLToPath(new URL('../fixtures/phase4-13f.json', import.meta.url)), 'utf8');
    const cusips = new Set<string>();
    JSON.parse(fixture, (key, value: unknown) => {
      if (key === 'cusip' && typeof value === 'string') cusips.add(value);
      return value;
    });
    expect(cusips.size).toBeGreaterThan(0);
    expect(json).not.toMatch(/"cusip"/i);
    for (const cusip of cusips) expect(json.includes(cusip), cusip).toBe(false);
  });
});
