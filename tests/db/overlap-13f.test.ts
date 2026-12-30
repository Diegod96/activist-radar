/**
 * Phase 4 Form 13F overlap end to end: raw 13F bundle (+ 13D campaigns and Form 4 filings) →
 * run13fPipeline → Postgres/PGlite (`activist_radar.*`) → SnapshotManager overlap, edge detail,
 * manager holdings and three-pillar ticker pivot, plus `--from-manifest` replay. Offline: every
 * fixture is committed, no SEC or LLM calls.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MANIFEST_FILE,
  ManifestVerificationError,
  SCHEMA_VERSION,
  buildRelease,
  isCompanyTickersInput,
  isForm13fInput,
  mergeForm13fBundles,
  releasesDirFor,
} from '../../src/db/builder.ts';
import { createApp } from '../../src/server/app.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { SAMPLE_INPUTS_DIR } from '../../src/db/snapshot-provenance.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { managerQuarterKey, run13fPipeline } from '../../src/ingest/13f/index.ts';
import {
  ManagerHoldingsDetailSchema,
  overviewIssuerCik,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  TickerPivotDataSchema,
  toOverlapPairs,
  type Form13fBundleInput,
  type Form13fPosition,
} from '../../src/shared/contracts.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const F13_PATH = fixture('phase4-13f.json');
const BUNDLE: Form13fBundleInput = JSON.parse(await readFile(F13_PATH, 'utf8'));
const EXPECTED = run13fPipeline(BUNDLE).cohort;
const RAW_CUSIPS = [...new Set(BUNDLE.filings.flatMap((f) => f.holdings.map((h) => h.cusip!)))];

const F13_REL = 'raw/13f/cohort-fixture.json';
const INPUTS: Array<[string, string]> = [
  ['raw/13d/campaigns-fixture.json', fixture('phase1-campaigns.json')],
  ['raw/form4/form4-fixture.json', fixture('phase3-form4.json')],
  [F13_REL, F13_PATH],
];

const ELLIOTT = '0001791786';
const STARBOARD = '0001517137';
const SABA = '0001510281';
const ICAHN = '0000921669';
const ISSUER = { KVUE: '0001944048', ACMI: '0001900001', VRTX: '0001900002', BLDR: '0001900003', SPY: '0000884394' };
const EDGE_ES = `2026Q3:${STARBOARD}:${ELLIOTT}`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  for (const [rel, src] of INPUTS) {
    const dest = join(dataDir, SAMPLE_INPUTS_DIR, ...rel.split('/'));
    await mkdir(join(dest, '..'), { recursive: true });
    await writeFile(dest, await readFile(src));
  }
  return dataDir;
}

async function startManager(dataDir: string): Promise<SnapshotManager> {
  const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  cleanups.push(() => manager.close());
  await manager.start();
  return manager;
}

async function buildAndStart() {
  const dataDir = await makeDataDir();
  const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', builtAt: '2026-12-07T12:00:00.000Z' });
  return { dataDir, manifest, manager: await startManager(dataDir) };
}

const byTicker = (positions: Form13fPosition[], ticker: string) => positions.find((p) => p.ticker === ticker)!;

it('pairs the overview date with the later manager source in both CIK orders', async () => {
  const dataDir = await makeDataDir();
  const bundle = structuredClone(BUNDLE);
  // Keep the shared security identity, but remove the issuer mapping.
  for (const mapping of bundle.securityMappings ?? []) {
    if (mapping.ticker === 'KVUE') {
      mapping.issuerCik = null;
      mapping.ticker = null;
    }
  }
  const later = bundle.filings.find((f) => f.managerCik === STARBOARD && f.edgarAcceptanceTime.startsWith('2026-11'))!;
  later.filingDate = '2026-11-16';
  later.edgarAcceptanceTime = '2026-11-16T09:00:00-05:00';
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, F13_REL), JSON.stringify(bundle));
  const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'later' });
  const manager = await startManager(dataDir);
  const overview = (await manager.getOverview({ pillar: '13f' })).data;
  const all = (await manager.getOverview()).data.items;
  const issuers = new Set(all.map((item) => item.issuerCik).filter((cik) => ![ICAHN, STARBOARD, SABA, ELLIOTT].includes(cik)));
  expect(manifest.stats.watchlistCount).toBe(issuers.size);
  const detail = (await manager.getOverlapEdgeDetail(EDGE_ES))!.data;
  expect(detail.edge.sharedHoldings[0]!.issuerCik).toBeNull();
  expect(overviewIssuerCik(overview.items.find((i) => i.id === `13f:edge:${EDGE_ES}`)!)).toBeNull();
  for (const pair of [EDGE_ES, `2026Q3:${SABA}:${STARBOARD}`]) {
    expect(overview.items.find((i) => i.id === `13f:edge:${pair}`)).toMatchObject({
      filedAt: '2026-11-16', edgarUrl: later.sourceUrl,
    });
  }
});

it('prefers exact same-day evidence in either CIK order and orders two exact acceptances by time', async () => {
  const dataDir = await makeDataDir();
  const bundle = structuredClone(BUNDLE);
  const current = (cik: string) => bundle.filings.find((f) => f.managerCik === cik && f.filingDate === '2026-11-13')!;
  const starboard = current(STARBOARD);
  starboard.timestampPrecision = 'filing_date';
  starboard.edgarAcceptanceTime = '2026-11-13T23:59:59.000Z';
  const elliott = current(ELLIOTT);
  // The acceptance date can precede the SEC filing date. Keep the date of the cited evidence.
  elliott.filingDate = '2026-11-16';
  elliott.edgarAcceptanceTime = '2026-11-13T23:30:00Z';
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, F13_REL), JSON.stringify(bundle));
  await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'precision' });
  const manager = await startManager(dataDir);
  const { items } = (await manager.getOverview({ pillar: '13f' })).data;
  for (const [pair, source] of [
    [EDGE_ES, elliott.sourceUrl],
    [`2026Q3:${SABA}:${STARBOARD}`, current(SABA).sourceUrl],
    [`2026Q3:${SABA}:${ELLIOTT}`, elliott.sourceUrl],
  ] as const) {
    expect(items.find((item) => item.id === `13f:edge:${pair}`)).toMatchObject({
      filedAt: '2026-11-13', edgarUrl: source,
    });
  }
});

it.each(['current', 'legacy'])('verifies %s watchlist counts before rolling back 13F manager placeholders', async (mode) => {
  const dataDir = await makeDataDir();
  const bundle = structuredClone(BUNDLE);
  for (const mapping of bundle.securityMappings ?? []) {
    if (mapping.ticker === 'KVUE') {
      mapping.issuerCik = null;
      mapping.ticker = null;
    }
  }
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, F13_REL), JSON.stringify(bundle));
  const prior = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'prior' });
  await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'current' });
  const db = await openDatabase({ releasesDir: releasesDirFor(dataDir) });
  cleanups.push(() => db.close());
  const [row] = await db.withConnection((conn) => conn.query<{ count: number }>(
    "SELECT COUNT(DISTINCT issuer_cik)::integer AS count FROM activist_radar.overview_items WHERE release_id = 'prior'",
  ));
  const legacyCount = row!.count;
  expect(legacyCount).toBeGreaterThan(prior.stats.watchlistCount);
  const rollback = () => rollbackSnapshot({ dataDir, expectedCurrent: 'current', targetReleaseId: 'prior' });
  const setCount = (watchlistCount: number) => db.withConnection((conn) => conn.query(
    "UPDATE activist_radar.releases SET manifest_json = $1::jsonb WHERE release_id = 'prior'",
    [JSON.stringify({ ...prior, stats: { ...prior.stats, watchlistCount } })],
  ));
  if (mode === 'legacy') delete prior.watchlistCountMode;
  await setCount(mode === 'legacy' ? prior.stats.watchlistCount : legacyCount);
  expect(await rollback()).toMatchObject({ status: 'invalid', stage: 'verification' });
  await setCount(mode === 'legacy' ? legacyCount : prior.stats.watchlistCount);
  expect(await rollback()).toMatchObject({ status: 'rolled_back', releaseId: 'prior' });
});

describe('isForm13fInput', () => {
  it('matches raw 13F bundles only', () => {
    expect(isForm13fInput({ path: 'raw/13f/form13f-2026q3-abc.json', kind: 'raw' })).toBe(true);
    expect(isForm13fInput({ path: 'raw/form13f-bulk.json', kind: 'raw' })).toBe(true);
    expect(isForm13fInput({ path: 'raw/phase4-13f.json', kind: 'raw' })).toBe(true);
    expect(isForm13fInput({ path: 'raw/13f/notes.txt', kind: 'raw' })).toBe(false);
    expect(isForm13fInput({ path: 'raw/13f/x.json', kind: 'config' })).toBe(false);
    expect(isForm13fInput({ path: 'raw/form4/form4-daily.json', kind: 'raw' })).toBe(false);
  });
});

describe('mergeForm13fBundles split evidence', () => {
  const split = BUNDLE.splitEvents![0]!;
  const differentFactor = { ...split, splitFactor: 4 };
  const weak = { ...split, status: 'weak_consensus' as const };

  function merge(...groups: (typeof split)[][]) {
    const contents = new Map(groups.map((splitEvents, i) => [
      `raw/13f/${i}.json`, Buffer.from(JSON.stringify({ ...BUNDLE, splitEvents })),
    ]));
    const inputs = [...contents].map(([path, data]) => ({
      path, kind: 'raw' as const, sha256: 'a'.repeat(64), bytes: data.length,
    }));
    const merged = mergeForm13fBundles(inputs, contents);
    const { cohort } = run13fPipeline(merged);
    const positions = cohort.positionsByManagerQuarter.get(managerQuarterKey(ELLIOTT, '2026Q3'))!;
    return { events: merged.splitEvents, position: byTicker(positions, 'VRTX') };
  }

  it.each([
    ['factor', differentFactor],
    ['status', weak],
  ] as const)('withholds a conflicting %s in either order within and across bundles', (_, other) => {
    for (const [first, second] of [[split, other], [other, split]] as const) {
      for (const result of [merge([first, second]), merge([first], [second])]) {
        expect(result.position).toMatchObject({
          deltaStatus: 'withheld_weak_split_consensus', shareDeltaPct: null, splitFactorApplied: null, weightDeltaBps: 34.2,
        });
        expect(result.events).toHaveLength(2);
        expect(result.events).toEqual(expect.arrayContaining([split, other]));
      }
    }
  });

  it('deduplicates exact repeats and retains agreeing declarations with different confirmation counts', () => {
    const corroborated = { ...split, confirmedByManagers: 3 };
    const { events, position } = merge([split, split], [split, corroborated]);
    expect(events).toHaveLength(2);
    expect(events).toEqual(expect.arrayContaining([split, corroborated]));
    expect(position).toMatchObject({ deltaStatus: 'held', shareDeltaPct: 10, splitFactorApplied: 2, weightDeltaBps: 34.2 });
  });
});

/** Every manager holds every security, with long but real-looking names, so each pair shares all of them. */
function denseBundle(managerCount: number, holdingCount: number): Form13fBundleInput {
  const template = BUNDLE.filings.find((f) => f.managerCik === STARBOARD && f.periodOfReport === '2026-09-30')!;
  const [holding] = template.holdings;
  const mapping = BUNDLE.securityMappings![0]!;
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  const securities = Array.from({ length: holdingCount }, (_, i) => ({ cusip: `19${pad(i, 4)}10${i % 10}`, cik: `00018${pad(i, 5)}`, name: `Consolidated Industries ${pad(i, 2)} Inc.` }));
  return {
    ...BUNDLE,
    securityMappings: securities.map(({ cusip, cik, name }, i) => (
      { ...mapping, cusip, securityId: `issuer:${cik}:common`, issuerCik: cik, ticker: `CI${pad(i, 2)}`, issuerName: name })),
    splitEvents: [],
    form4PriceAnchors: securities.flatMap(({ cik }) => ['2026-09-16', '2026-09-30', '2026-10-14'].map((transDate) => (
      { securityId: `issuer:${cik}:common`, issuerCik: cik, transDate, transCode: 'P', pricePerShare: 22 }))),
    filings: Array.from({ length: managerCount }, (_, m) => {
      const managerCik = `00017${pad(m, 5)}`;
      const accessionNumber = `${managerCik}-26-000012`;
      const holdings = securities.map(({ cusip, name }, i) => {
        const sshPrnamt = 1_000_000 + ((m * 7 + i * 13) % 97) * 10_000;
        return { ...holding!, cusip, nameOfIssuer: name.toUpperCase(), sshPrnamt, value: sshPrnamt * 22 };
      });
      return {
        ...template, managerCik, accessionNumber, holdings, managerName: `Pershing Park Capital Management ${pad(m, 2)}, L.P.`,
        sourceUrl: `https://www.sec.gov/Archives/edgar/data/${Number(managerCik)}/${accessionNumber.replaceAll('-', '')}/${accessionNumber}-index.htm`,
        tableEntryTotal: holdings.length, tableValueTotal: holdings.reduce((sum, h) => sum + h.value, 0),
      };
    }),
  };
}

it('answers the overlap list of 60 managers in less than 1 MB, and reads less than that from the database', async () => {
  const dataDir = await makeDataDir();
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, F13_REL), JSON.stringify(denseBundle(60, 12)));
  await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'dense' });
  const app = createApp(await startManager(dataDir));
  const query = vi.spyOn(PGlite.prototype, 'query');
  cleanups.push(async () => query.mockRestore());
  const read = async (path: string) => {
    query.mockClear();
    const body = await (await app.request(path)).text();
    const results = await Promise.all(query.mock.results.map(({ value }) => value as ReturnType<PGlite['query']>));
    // Values only: a column's name is not sent again for every row.
    const values = results.flatMap(({ rows }) => rows.flatMap((row) => Object.values(row as object).filter((value) => value !== null)));
    return { body, databaseBytes: Buffer.byteLength(JSON.stringify(values)) };
  };
  const { body, databaseBytes } = await read('/api/overlap');
  const { data } = JSON.parse(body);
  expect(data.summary).toMatchObject({ verifiedManagers: 60, overlapPairs: 1770, uniqueSharedSecurities: 12 });
  expect(data.edges).toHaveLength(1770);
  expect(Buffer.byteLength(body)).toBeLessThan(1_000_000);
  expect(databaseBytes).toBeLessThan(1_000_000);
  // A filter drops pairs before they leave the database.
  const miss = await read('/api/overlap?q=zzzznotfound');
  expect(JSON.parse(miss.body).data.edges).toEqual([]);
  expect(miss.databaseBytes).toBeLessThan(50_000);
}, 60_000);

describe('Phase 4 13F overlap release', () => {
  // One release for the tests that only read it. A test that writes to its data dir builds its own.
  let shared: Awaited<ReturnType<typeof buildAndStart>>;
  let sharedCleanups: typeof cleanups = [];
  beforeAll(async () => {
    try {
      shared = await buildAndStart();
    } finally {
      sharedCleanups = cleanups.splice(0);
    }
  }, 30_000);
  afterAll(async () => {
    while (sharedCleanups.length > 0) await sharedCleanups.pop()!();
  });

  it('runs the fixture through real Gate A/B and the portfolio gate', () => {
    const { evaluated, cohort } = run13fPipeline(BUNDLE);
    const verifiedChains = [
      [ELLIOTT, '2026Q2'],
      [ELLIOTT, '2026Q3'],
      [STARBOARD, '2026Q2'],
      [STARBOARD, '2026Q3'],
      [SABA, '2026Q3'],
    ];
    for (const [cik, quarter] of verifiedChains) {
      const mq = evaluated.managerQuarters.find((m) => m.managerCik === cik && m.quarterLabel === quarter)!;
      expect(mq.filings.map((f) => [f.unitStatus, f.denominatorStatus])).toEqual([['verified_anchored_1x', 'reconciled']]);
      expect(cohort.managers.find((m) => m.managerCik === cik && m.quarterLabel === quarter)!.status).toBe('verified');
    }
    expect(cohort.managers.find((m) => m.managerCik === ICAHN)!.status).toBe('withheld_coverage');
    // Non-option share rows key positions by securityId so q-1 → q match.
    for (const mq of evaluated.managerQuarters) {
      for (const h of mq.contributingHoldings) {
        if (h.putCall === null && h.sshPrnamtType === 'SH') expect(h.positionKey).toBe(h.securityId);
        else expect(h.positionKey).not.toBe(h.securityId);
      }
    }
  });

  it('persists 13F tables with no raw CUSIP column and no BIGINT/NUMERIC/DECIMAL types', async () => {
    const { dataDir, manifest } = shared;
    expect(SCHEMA_VERSION).toBe('phase4.0');
    expect(manifest.schemaVersion).toBe('phase4.0');
    expect(manifest.inputs.map((i) => i.path)).toEqual(INPUTS.map(([rel]) => rel).sort());

    const db = await openDatabase({ releasesDir: releasesDirFor(dataDir) });
    try {
      await db.withReadTransaction(async (conn) => {
        const columns = await conn.query<{ table_name: string; column_name: string; data_type: string }>(
          `SELECT table_name, column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = 'activist_radar' AND table_name LIKE 'form13f_%'`,
        );
        expect(new Set(columns.map((c) => c.table_name))).toEqual(
          new Set(['form13f_managers', 'form13f_filings', 'form13f_positions', 'form13f_overlap_edges']),
        );
        const allColumns = await conn.query<{ column_name: string }>(
          `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'activist_radar'`,
        );
        expect(allColumns.filter((c) => c.column_name.toLowerCase().includes('cusip'))).toEqual([]);
        expect(columns.filter((c) => /bigint|numeric|decimal/i.test(c.data_type))).toEqual([]);
        const [counts] = await conn.query<{
          managers: number;
          filings: number;
          edges_all: number;
          edges_common: number;
        }>(
          `SELECT
             (SELECT COUNT(*)::INTEGER FROM activist_radar.form13f_managers WHERE release_id = $1) AS managers,
             (SELECT COUNT(*)::INTEGER FROM activist_radar.form13f_filings WHERE release_id = $1) AS filings,
             (SELECT (COUNT(*) FILTER (WHERE NOT common_stock_only))::INTEGER FROM activist_radar.form13f_overlap_edges WHERE release_id = $1) AS edges_all,
             (SELECT (COUNT(*) FILTER (WHERE common_stock_only))::INTEGER FROM activist_radar.form13f_overlap_edges WHERE release_id = $1) AS edges_common`,
          ['rel-1'],
        );
        expect(counts).toEqual({
          managers: EXPECTED.managers.length,
          filings: 6,
          edges_all: EXPECTED.edgesAll.length,
          edges_common: EXPECTED.edgesCommonStock.length,
        });
      });
    } finally {
      await db.close();
    }
  });

  it('lists the latest quarter by default, switches quarter and keeps withheld managers out of edges', async () => {
    const { manager } = shared;
    const latest = await manager.getOverlap();
    expect(latest).toMatchObject({ releaseId: 'rel-1', builtAt: '2026-12-07T12:00:00.000Z' });
    expect(OverlapListDataSchema.parse(JSON.parse(JSON.stringify(latest.data)))).toEqual(latest.data);
    expect(latest.data.quarter).toBe('2026Q3');
    expect(latest.data.availableQuarters).toEqual(['2026Q3', '2026Q2']);
    expect(latest.data.commonStockOnly).toBe(false);
    expect(latest.data).toMatchObject(toOverlapPairs(EXPECTED.edgesAll.filter((e) => e.quarterLabel === '2026Q3')));
    // The list carries what a row shows. The pair's own answer has the rest.
    const full = EXPECTED.edgesAll.find((e) => e.edgeId === EDGE_ES)!;
    expect(latest.data.edges[0]).toEqual({
      edgeId: EDGE_ES, managerACik: STARBOARD, managerBCik: ELLIOTT, overlapPct: full.overlapPct, sharedHoldingCount: 5,
      topHoldings: [
        { issuerCik: ISSUER.KVUE, ticker: 'KVUE', issuerName: full.sharedHoldings[0]!.issuerName, minWeightPct: full.sharedHoldings[0]!.minWeightPct },
        { issuerCik: full.sharedHoldings[1]!.issuerCik, ticker: 'LUV', issuerName: full.sharedHoldings[1]!.issuerName, minWeightPct: full.sharedHoldings[1]!.minWeightPct },
      ],
    });
    expect(latest.data.pairManagers.find((m) => m.managerCik === STARBOARD)).toEqual({
      managerCik: STARBOARD, managerName: full.managerAName, denominatorUsd: full.managerADenominatorUsd,
      positionCountN: full.managerAPositionCountN, sourceUrl: full.managerASourceUrl,
    });
    expect(latest.data.edges.map((e) => e.edgeId)).toEqual([EDGE_ES, `2026Q3:${SABA}:${STARBOARD}`, `2026Q3:${SABA}:${ELLIOTT}`]);
    expect(latest.data.managers.map((m) => [m.managerCik, m.status])).toEqual([
      [ELLIOTT, 'verified'],
      [SABA, 'verified'],
      [STARBOARD, 'verified'],
      [ICAHN, 'withheld_coverage'],
    ]);
    for (const e of latest.data.edges) expect([e.managerACik, e.managerBCik]).not.toContain(ICAHN);
    expect(latest.data.summary).toEqual({
      verifiedManagers: 3,
      withheldManagers: 1,
      overlapPairs: 3,
      maxOverlapPct: latest.data.edges[0]!.overlapPct,
      uniqueSharedSecurities: 5,
    });

    const q2 = (await manager.getOverlap({ quarter: '2026Q2' })).data;
    expect(q2.quarter).toBe('2026Q2');
    expect(q2.edges.map((e) => e.edgeId)).toEqual([`2026Q2:${STARBOARD}:${ELLIOTT}`]);
    expect(q2.summary).toMatchObject({ verifiedManagers: 2, withheldManagers: 0, overlapPairs: 1, uniqueSharedSecurities: 4 });
  });

  it.each([false, true])('finds the pairs of every search and issuer that their full shared holdings match (common stock only: %s)', async (commonStockOnly) => {
    const { manager } = shared;
    const all = commonStockOnly ? EXPECTED.edgesCommonStock : EXPECTED.edgesAll;
    const issuerName = all[0]!.sharedHoldings[0]!.issuerName;
    const searches = [undefined, '', '  ', 'kvue', 'KVUE', ' Kvue ', 'spy', ISSUER.KVUE, '1944048', issuerName, issuerName.slice(2, 9).toUpperCase(),
      STARBOARD, 'starboard', 'ELLIOTT', '%', '_', '\\', "'", 'a', '.', 'no such thing'];
    const issuers = [undefined, ...Object.values(ISSUER), '0009999999'];
    let matches = 0;
    for (const quarter of ['2026Q3', '2026Q2']) {
      for (const q of searches) {
        for (const issuer of issuers) {
          const text = q?.trim().toLowerCase();
          const has = (value: string | null) => value !== null && value.toLowerCase().includes(text!);
          const edges = all.filter((e) => e.quarterLabel === quarter
            && (!text || [e.managerAName, e.managerACik, e.managerBName, e.managerBCik].some(has)
              || e.sharedHoldings.some((h) => has(h.ticker) || has(h.issuerName) || has(h.issuerCik)))
            && (!issuer || e.sharedHoldings.some((h) => h.issuerCik === issuer)));
          const { data } = await manager.getOverlap({ quarter, commonStockOnly, q, issuer });
          expect({ edges: data.edges, pairManagers: data.pairManagers }, `${quarter} ${q} ${issuer}`).toEqual(toOverlapPairs(edges));
          expect(data.summary, `${quarter} ${q} ${issuer}`).toMatchObject({
            overlapPairs: edges.length,
            maxOverlapPct: edges.length > 0 ? Math.max(...edges.map((e) => e.overlapPct)) : null,
            uniqueSharedSecurities: new Set(edges.flatMap((e) => e.sharedHoldings.map((h) => h.securityId))).size,
          });
          matches += edges.length;
        }
      }
    }
    expect(matches).toBeGreaterThan(100);
  });

  it('Common Stock Only drops SPY but keeps every pinned weight and conviction score identical', async () => {
    const { manager } = shared;
    const common = (await manager.getOverlap({ commonStockOnly: true })).data;
    expect(common.commonStockOnly).toBe(true);
    expect(common).toMatchObject(toOverlapPairs(EXPECTED.edgesCommonStock.filter((e) => e.quarterLabel === '2026Q3')));
    expect(common.summary.uniqueSharedSecurities).toBe(4);
    for (const { edgeId } of common.edges) {
      const { edge } = (await manager.getOverlapEdgeDetail(edgeId, { commonStockOnly: true }))!.data;
      const { edge: full } = (await manager.getOverlapEdgeDetail(edgeId))!.data;
      expect(edge).toEqual(EXPECTED.edgesCommonStock.find((e) => e.edgeId === edgeId));
      expect(edge.sharedHoldings.map((h) => h.ticker)).not.toContain('SPY');
      expect(edge.managerADenominatorUsd).toBe(full.managerADenominatorUsd);
      expect(edge.managerAPositionCountN).toBe(full.managerAPositionCountN);
      for (const h of edge.sharedHoldings) {
        expect(h).toEqual(full.sharedHoldings.find((x) => x.securityId === h.securityId));
      }
    }
    expect((await manager.getOverlapEdgeDetail(EDGE_ES))!.data.edge.sharedHoldings.map((h) => h.ticker)).toContain('SPY');

    const fullHoldings = (await manager.getManagerHoldings(ELLIOTT))!.data;
    const commonHoldings = (await manager.getManagerHoldings(ELLIOTT, { commonStockOnly: true }))!.data;
    expect(commonHoldings.commonStockOnly).toBe(true);
    expect(fullHoldings.positions.map((p) => p.ticker)).toContain('SPY');
    expect(commonHoldings.positions.map((p) => p.ticker)).not.toContain('SPY');
    expect(commonHoldings.positions.every((p) => p.securityType === 'common_stock')).toBe(true);
    for (const p of commonHoldings.positions) {
      const f = fullHoldings.positions.find((x) => x.positionKey === p.positionKey)!;
      expect(p).toEqual(f); // weightPct, convictionScoreRaw/Rank, pinned denominator and N untouched
      expect(p.pinnedDenominatorUsd).toBe(fullHoldings.manager.reportedNonOptionShareValue);
      expect(p.pinnedPositionCountN).toBe(fullHoldings.manager.positionCountN);
    }
  });

  it('filters by q (manager or holding) and by issuer CIK', async () => {
    const { manager } = shared;
    const saba = (await manager.getOverlap({ q: 'SABA' })).data;
    expect(saba.edges.map((e) => e.edgeId)).toEqual([`2026Q3:${SABA}:${STARBOARD}`, `2026Q3:${SABA}:${ELLIOTT}`]);
    expect(saba.managers.map((m) => m.managerCik)).toEqual([SABA]);
    // The other side of each pair still has a name.
    expect(saba.pairManagers.map((m) => m.managerCik)).toEqual([SABA, STARBOARD, ELLIOTT].sort());
    expect(saba.summary).toMatchObject({ verifiedManagers: 1, withheldManagers: 0, overlapPairs: 2, uniqueSharedSecurities: 2 });

    const luv = (await manager.getOverlap({ q: 'luv' })).data;
    expect(luv.edges.map((e) => e.edgeId)).toEqual([EDGE_ES]);
    expect(luv.managers.map((m) => m.managerCik)).toEqual([ELLIOTT, STARBOARD]);

    const icahn = (await manager.getOverlap({ q: 'icahn' })).data;
    expect(icahn.edges).toEqual([]);
    expect(icahn.managers.map((m) => m.managerCik)).toEqual([ICAHN]);
    expect(icahn.summary).toMatchObject({ verifiedManagers: 0, withheldManagers: 1, overlapPairs: 0, maxOverlapPct: null });

    const vrtx = (await manager.getOverlap({ issuer: ISSUER.VRTX })).data;
    expect(vrtx.edges.map((e) => e.edgeId)).toEqual([EDGE_ES]);
    expect(vrtx.managers.map((m) => m.managerCik)).toEqual([ELLIOTT, STARBOARD]);

    const acmi = (await manager.getOverlap({ issuer: ISSUER.ACMI })).data;
    expect(acmi.edges).toHaveLength(3);
    expect(acmi.managers.map((m) => m.managerCik)).toEqual([ELLIOTT, SABA, STARBOARD, ICAHN]);

    const spyCommon = (await manager.getOverlap({ issuer: ISSUER.SPY, commonStockOnly: true })).data;
    expect(spyCommon.edges).toEqual([]);
    expect(spyCommon.managers).toEqual([]);
  });

  it('returns edge detail with both managers and filing audits, and null for unknown ids', async () => {
    const { manager } = shared;
    const detail = (await manager.getOverlapEdgeDetail(EDGE_ES))!;
    expect(OverlapEdgeDetailSchema.parse(JSON.parse(JSON.stringify(detail.data)))).toEqual(detail.data);
    expect(detail.data.edge).toEqual(EXPECTED.edgesAll.find((e) => e.edgeId === EDGE_ES));
    expect(detail.data.edge.sharedHoldings.map((h) => h.ticker)).toEqual(['KVUE', 'LUV', 'VRTX', 'ACMI', 'SPY']);
    expect([detail.data.managerA.managerCik, detail.data.managerB.managerCik]).toEqual([STARBOARD, ELLIOTT]);
    expect(detail.data.managerAFilings.map((f) => [f.accessionNumber, f.unitStatus, f.denominatorStatus, f.contributing])).toEqual([
      ['0001517137-26-000012', 'verified_anchored_1x', 'reconciled', true],
    ]);
    expect(detail.data.managerBFilings.map((f) => f.accessionNumber)).toEqual(['0001791786-26-000012']);
    expect(detail.data.comparisonPriorQuarter).toBe('2026Q2');

    const common = (await manager.getOverlapEdgeDetail(EDGE_ES, { commonStockOnly: true }))!.data;
    expect(common.edge.sharedHoldings.map((h) => h.ticker)).toEqual(['KVUE', 'LUV', 'VRTX', 'ACMI']);

    expect((await manager.getOverlapEdgeDetail(`2026Q3:${SABA}:${ELLIOTT}`))!.data.comparisonPriorQuarter).toBeNull();
    expect(await manager.getOverlapEdgeDetail('2026Q3:0000000001:0000000002')).toBeNull();
  });

  it('returns manager holdings with split-adjusted deltas, exits and withheld states', async () => {
    const { manager } = shared;
    const elliott = (await manager.getManagerHoldings(ELLIOTT))!.data;
    expect(ManagerHoldingsDetailSchema.parse(JSON.parse(JSON.stringify(elliott)))).toEqual(elliott);
    expect(elliott.manager).toMatchObject({ quarterLabel: '2026Q3', status: 'verified', priorStatus: 'verified' });
    expect(elliott.positions.map((p) => p.convictionRank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(elliott.filings).toHaveLength(1);
    const vrtx = byTicker(elliott.positions, 'VRTX');
    expect(vrtx).toMatchObject({ deltaStatus: 'held', splitFactorApplied: 2, comparisonPriorQuarter: '2026Q2' });
    expect(vrtx.shareDeltaPct).toBeCloseTo(10, 9);

    const starboard = (await manager.getManagerHoldings(STARBOARD))!.data;
    const last = starboard.positions.at(-1)!;
    expect(last).toMatchObject({ ticker: 'BLDR', deltaStatus: 'exited', shareDeltaPct: -100, weightPct: 0, convictionRank: null });
    expect(byTicker(starboard.positions, 'VRTX')).toMatchObject({ deltaStatus: 'new_position', shareDeltaPct: null });
    expect(starboard.positions.slice(0, -1).map((p) => p.convictionRank)).toEqual([1, 2, 3, 4, 5]);

    const prior = (await manager.getManagerHoldings(STARBOARD, { quarter: '2026Q2' }))!.data;
    expect(prior.manager.quarterLabel).toBe('2026Q2');
    expect(byTicker(prior.positions, 'BLDR').deltaStatus).toBe('withheld_missing_or_partial_prior');

    const saba = (await manager.getManagerHoldings(SABA))!.data;
    expect(saba.manager.status).toBe('verified');
    expect(new Set(saba.positions.map((p) => p.deltaStatus))).toEqual(new Set(['withheld_missing_or_partial_prior']));

    const icahn = (await manager.getManagerHoldings(ICAHN))!.data;
    expect(icahn.manager).toMatchObject({ status: 'withheld_coverage', coverageStatus: 'partial_confidential_omitted' });
    expect(icahn.manager.withheldReason).toEqual(expect.any(String));
    expect(icahn.positions.every((p) => p.weightPct === null && p.convictionScoreRaw === null)).toBe(true);

    expect(await manager.getManagerHoldings('0000000001')).toBeNull();
    expect(await manager.getManagerHoldings(SABA, { quarter: '2026Q2' })).toBeNull();
  });

  it('pivots one issuer across 13F holders, Form 4 clusters and 13D campaigns', async () => {
    const { manager } = shared;
    const kvue = (await manager.getTickerPivot(ISSUER.KVUE))!.data;
    expect(TickerPivotDataSchema.parse(JSON.parse(JSON.stringify(kvue)))).toEqual(kvue);
    expect(kvue).toMatchObject({ issuerCik: ISSUER.KVUE, ticker: 'KVUE' });
    expect(kvue.f13Holders.map((h) => [h.managerCik, h.quarterLabel, h.status])).toEqual([
      [ELLIOTT, '2026Q3', 'verified'],
      [STARBOARD, '2026Q3', 'verified'],
      [SABA, '2026Q3', 'verified'],
      [ICAHN, '2026Q3', 'withheld_coverage'],
    ]);
    expect(kvue.campaigns13d.map((c) => c.issuerCik)).toEqual([ISSUER.KVUE]);
    expect(kvue.form4Clusters).toEqual([]);

    const acmi = (await manager.getTickerPivot(ISSUER.ACMI))!.data;
    expect(acmi.ticker).toBe('ACMI');
    expect(acmi.f13Holders).toHaveLength(4);
    expect(acmi.form4Clusters.map((c) => [c.window, c.status])).toEqual(
      expect.arrayContaining([['14d', 'verified']]),
    );
    expect(acmi.form4Clusters.every((c) => c.issuerCik === ISSUER.ACMI)).toBe(true);
    expect(acmi.campaigns13d).toEqual([]);

    // Starboard exited BLDR in 2026Q3, so the default quarter is the latest one with an active holder.
    const bldr = (await manager.getTickerPivot(ISSUER.BLDR))!.data;
    expect(bldr.f13Holders.map((h) => [h.managerCik, h.quarterLabel])).toEqual([[STARBOARD, '2026Q2']]);
    expect(bldr.form4Clusters.length).toBeGreaterThan(0);
    const bldrQ3 = (await manager.getTickerPivot(ISSUER.BLDR, { quarter: '2026Q3' }))!.data;
    expect(bldrQ3.f13Holders.map((h) => [h.managerCik, h.deltaStatus, h.weightPct])).toEqual([[STARBOARD, 'exited', 0]]);

    const q2 = (await manager.getTickerPivot(ISSUER.KVUE, { quarter: '2026Q2' }))!.data;
    expect(q2.f13Holders.map((h) => h.managerCik)).toEqual([ELLIOTT, STARBOARD]);

    expect(await manager.getTickerPivot('0009999999')).toBeNull();
  });

  it('filters campaigns and clusters by issuer', async () => {
    const { manager } = shared;
    expect((await manager.getCampaigns({ issuer: ISSUER.KVUE })).data.campaigns.map((c) => c.issuerCik)).toEqual([ISSUER.KVUE]);
    expect((await manager.getCampaigns({ issuer: ISSUER.ACMI })).data.campaigns).toEqual([]);
    expect((await manager.getClusters({ issuer: ISSUER.ACMI })).data.clusters.map((c) => c.ticker)).toEqual(['ACMI']);
    expect((await manager.getClusters({ issuer: ISSUER.KVUE })).data.clusters).toEqual([]);
  });

  it('surfaces latest-quarter 13F edges and withheld managers on the Overview', async () => {
    const { manager } = shared;
    const overview = (await manager.getOverview({ pillar: '13f' })).data;
    expect(overview.summary.pillars.f13).toBe(4);
    expect(overviewIssuerCik(overview.items.find((i) => i.id === `13f:edge:${EDGE_ES}`)!)).toBe(ISSUER.KVUE);
    expect(overviewIssuerCik(overview.items.find((i) => i.id === `13f:manager:${ICAHN}:2026Q3`)!)).toBeNull();
    expect(overview.items.map((i) => [i.id, i.status]).sort()).toEqual(
      [
        [`13f:edge:${EDGE_ES}`, 'verified'],
        [`13f:edge:2026Q3:${SABA}:${STARBOARD}`, 'verified'],
        [`13f:edge:2026Q3:${SABA}:${ELLIOTT}`, 'verified'],
        [`13f:manager:${ICAHN}:2026Q3`, 'withheld'],
      ].sort(),
    );
    expect(overview.items.find((i) => i.id === `13f:manager:${ICAHN}:2026Q3`)!.withheldReason).toEqual(expect.any(String));
  });

  it('never exposes a raw CUSIP from the bundle in any 13F read', async () => {
    const { manager } = shared;
    const payloads = await Promise.all([
      manager.getOverlap(),
      manager.getOverlap({ quarter: '2026Q2', commonStockOnly: true }),
      manager.getOverlapEdgeDetail(EDGE_ES),
      ...[ELLIOTT, STARBOARD, SABA, ICAHN].map((cik) => manager.getManagerHoldings(cik)),
      ...Object.values(ISSUER).map((cik) => manager.getTickerPivot(cik)),
      manager.getOverview(),
    ]);
    const json = JSON.stringify(payloads);
    expect(RAW_CUSIPS.length).toBeGreaterThan(0);
    for (const cusip of RAW_CUSIPS) expect(json).not.toContain(cusip);
    expect(json).not.toMatch(/"cusip"/i);
  });

  it('--from-manifest replays 13F inputs identically and refuses a tampered bundle', async () => {
    const { dataDir, manifest: release1, manager } = await buildAndStart();
    const releasesDir = releasesDirFor(dataDir);
    const original = {
      overlap: (await manager.getOverlap()).data,
      common: (await manager.getOverlap({ commonStockOnly: true })).data,
      edge: (await manager.getOverlapEdgeDetail(EDGE_ES))!.data,
      holdings: (await manager.getManagerHoldings(ELLIOTT))!.data,
      pivot: (await manager.getTickerPivot(ISSUER.ACMI))!.data,
    };

    // A later 13F bundle must not leak into the replay.
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13f', 'later.json'), JSON.stringify({ filings: [] }));
    const manifestPath = join(releasesDir, 'rel-1', MANIFEST_FILE);
    const replay = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-replay', fromManifestPath: manifestPath });
    expect(replay.inputs).toEqual(release1.inputs);
    expect(replay.stats).toEqual(release1.stats);
    await manager.refresh();
    expect((await manager.getOverlap()).releaseId).toBe('rel-replay');
    expect({
      overlap: (await manager.getOverlap()).data,
      common: (await manager.getOverlap({ commonStockOnly: true })).data,
      edge: (await manager.getOverlapEdgeDetail(EDGE_ES))!.data,
      holdings: (await manager.getManagerHoldings(ELLIOTT))!.data,
      pivot: (await manager.getTickerPivot(ISSUER.ACMI))!.data,
    }).toEqual(original);

    const bundlePath = join(dataDir, SAMPLE_INPUTS_DIR, ...F13_REL.split('/'));
    const bytes = await readFile(bundlePath);
    bytes[bytes.indexOf('KENVUE')] = 'Q'.charCodeAt(0);
    await writeFile(bundlePath, bytes);
    const tampered = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-tampered', fromManifestPath: manifestPath }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    expect((tampered as ManifestVerificationError).problems).toEqual([expect.stringMatching(/^raw\/13f\/cohort-fixture\.json: sha256 /)]);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);
  });

  it('ignores raw/13f/submissions/ and loads company_tickers snapshots during buildRelease (S1 regression)', async () => {
    expect(isForm13fInput({ path: 'raw/13f/submissions/CIK0001791786-abcd.json', kind: 'raw' })).toBe(false);
    expect(isForm13fInput({ path: 'raw/13f/company_tickers.json', kind: 'raw' })).toBe(false);
    expect(isForm13fInput({ path: `raw/13f/company_tickers-${'a'.repeat(64)}.json`, kind: 'raw' })).toBe(false);
    expect(isCompanyTickersInput({ path: `raw/13f/company_tickers-${'a'.repeat(64)}.json`, kind: 'raw' })).toBe(true);

    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13f', 'submissions'), { recursive: true });
    await writeFile(
      join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13f', 'submissions', `CIK${ELLIOTT}-${'b'.repeat(64)}.json`),
      JSON.stringify({ cik: ELLIOTT, filings: { recent: { accessionNumber: [], acceptanceDateTime: [] } } }),
    );
    await writeFile(
      join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13f', `company_tickers-${'a'.repeat(64)}.json`),
      JSON.stringify({ '0': { cik_str: 1944048, ticker: 'KVUE', title: 'Kenvue Inc.' } }),
    );

    const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-ingest-layout' });
    expect(manifest.inputs.some((i) => i.path.startsWith('raw/13f/submissions/'))).toBe(true);
    expect(manifest.inputs.some((i) => i.path.includes('company_tickers-'))).toBe(true);

    const manager = await startManager(dataDir);
    expect((await manager.getOverlap()).data.edges.length).toBeGreaterThan(0);
  });

  it('preserves distinct same-day same-price Form 4 anchors within one bundle while deduping duplicate bundles (S4 regression)', () => {
    const identicalAnchor = {
      securityId: 'sec:test',
      issuerCik: ISSUER.KVUE,
      transDate: '2026-09-15',
      transCode: 'P' as const,
      pricePerShare: 22.5,
    };
    const bundleBuf = Buffer.from(
      JSON.stringify({
        schemaVersion: '1',
        filings: [],
        form4PriceAnchors: [identicalAnchor, identicalAnchor, identicalAnchor],
      }),
    );
    const inputs = [
      { path: 'raw/13f/form13f-a.json', kind: 'raw' as const, sha256: 'a'.repeat(64), bytes: bundleBuf.length },
      { path: 'raw/13f/form13f-b.json', kind: 'raw' as const, sha256: 'b'.repeat(64), bytes: bundleBuf.length },
    ];
    const contents = new Map<string, Buffer>([
      ['raw/13f/form13f-a.json', bundleBuf],
      ['raw/13f/form13f-b.json', bundleBuf],
    ]);

    const merged = mergeForm13fBundles(inputs, contents);
    expect(merged.form4PriceAnchors).toHaveLength(3);
  });
});
