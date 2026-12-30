import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ingest13dFilings, ingest13fBulkZip, ingestForm4BulkZip } from '../../src/cli/ingest.ts';
import { buildRelease, MANIFEST_FILE, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { hashCusip } from '../../src/ingest/13f/security-resolver.ts';
import { buildDailyMasterIdxUrl, buildFilingDocumentUrl, buildFilingIndexUrl } from '../../src/sec/edgar-index.ts';
import { SecFetcher } from '../../src/sec/fetcher.ts';
import { createApp } from '../../src/server/app.ts';
import { Form13fBundleInputSchema, OverlapListDataSchema, TickerPivotDataSchema } from '../../src/shared/contracts.ts';
import { run13fPipeline, managerQuarterKey } from '../../src/ingest/13f/index.ts';
import { buildZip } from '../ingest/form4/helpers.ts';

const ALPHA = { cik: '0001900001', ticker: 'ALPH', name: 'Alpha Systems Inc.', holdingName: 'ALPHA SYS', cusip: '000111229', price: 20 };
const BETA = { cik: '0001900002', ticker: 'BETA', name: 'Beta Labs, Inc.', holdingName: 'BETA LABS INC', cusip: '000222331', price: 50 };
const GAMMA = { cik: '0001900003', ticker: 'GAMM', name: 'Gamma Corp.', holdingName: 'GAMMA CORP', cusip: '000333443', price: 100 };
const ISSUERS = [ALPHA, BETA, GAMMA];
const MANAGER_A = '0001517137';
const MANAGER_B = '0001791786';
const PEER = '0001900100';
const BETA_CLASS_B = '000222430';
const BETA_FIGI = 'BBG001S5N8V8';

interface FixtureOptions {
  secondClass?: boolean;
  alphaOnly?: boolean;
  alphaTradeTitle?: string;
  alphaTradeCode?: 'P' | 'S';
  alphaHoldingTitle?: string;
  exactNamePeer?: 'pre-cutoff' | 'superseded' | 'contributing';
}

function zipTables(tables: Record<string, Array<Array<string | number>>>): Buffer {
  return buildZip(Object.entries(tables).map(([name, rows]) => ({
    name: `${name}.tsv`,
    method: 8 as const,
    data: Buffer.from(rows.map((cells) => cells.join('\t')).join('\n') + '\n'),
  })));
}

function form13fZip({ secondClass, alphaOnly, alphaHoldingTitle, exactNamePeer }: FixtureOptions): Buffer {
  const makeFiling = (
    cik: string, number: string, filingDate: string, period: string, shares: number[], restatement = false,
  ) => {
    const accession = `${cik}-${filingDate.slice(-2)}-${number}`;
    const rows = (exactNamePeer ? [BETA] : alphaOnly ? [ALPHA] : ISSUERS).map((issuer) => {
      const i = ISSUERS.indexOf(issuer);
      const count = shares[i]!;
      const alias = issuer === BETA && (cik === MANAGER_B || (exactNamePeer && (cik !== PEER || restatement)));
      const holdingName = alias ? 'BETA LABORATORIES' : issuer.holdingName;
      return [accession, i + 1, holdingName, alphaOnly ? alphaHoldingTitle ?? 'CL A' : 'COM',
        issuer.cusip, issuer.price * count, count, 'SH'];
    });
    if (secondClass && cik === MANAGER_A && period === '30-SEP-2026') {
      rows.push([accession, 4, BETA.holdingName, 'CL B', BETA_CLASS_B, 500, 10, 'SH']);
    }
    return { cik, accession, filingDate, period, restatement, rows, total: rows.reduce((sum, row) => sum + Number(row[5]), 0) };
  };
  const filings = [
    makeFiling(MANAGER_A, '000001', '14-AUG-2026', '30-JUN-2026', [250, 60, 20]),
    makeFiling(MANAGER_A, '000002', '13-NOV-2026', '30-SEP-2026', [250, 60, 20]),
    makeFiling(MANAGER_B, '000001', '13-NOV-2026', '30-SEP-2026', [300, 40, 20]),
  ];
  if (exactNamePeer === 'pre-cutoff') {
    filings.push(makeFiling(PEER, '000001', '14-FEB-2023', '31-DEC-2022', [0, 60, 0]));
  } else if (exactNamePeer) {
    filings.push(makeFiling(PEER, '000001', '13-NOV-2026', '30-SEP-2026', [0, 60, 0]));
    if (exactNamePeer === 'superseded') {
      filings.push(makeFiling(PEER, '000002', '20-NOV-2026', '30-SEP-2026', [0, 60, 0], true));
    }
  }
  return zipTables({
    SUBMISSION: [
      ['ACCESSION_NUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'CIK', 'PERIODOFREPORT'],
      ...filings.map((f) => [f.accession, f.filingDate, f.restatement ? '13F-HR/A' : '13F-HR', f.cik, f.period]),
    ],
    COVERPAGE: [
      ['ACCESSION_NUMBER', 'FILINGMANAGER_NAME', 'REPORTTYPE', 'AMENDMENTNO', 'AMENDMENTTYPE'],
      ...filings.map((f) => [f.accession, `Manager ${f.cik}`, '13F HOLDINGS REPORT',
        f.restatement ? '1' : '', f.restatement ? 'RESTATEMENT' : '']),
    ],
    SUMMARYPAGE: [
      ['ACCESSION_NUMBER', 'TABLEENTRYTOTAL', 'TABLEVALUETOTAL', 'ISCONFIDENTIALOMITTED'],
      ...filings.map((f) => [f.accession, f.rows.length, f.total, 'N']),
    ],
    INFOTABLE: [
      ['ACCESSION_NUMBER', 'INFOTABLE_SK', 'NAMEOFISSUER', 'TITLEOFCLASS', 'CUSIP', 'VALUE', 'SSHPRNAMT', 'SSHPRNAMTTYPE'],
      ...filings.flatMap((f) => f.rows),
    ],
  });
}

function form4Zip({ alphaOnly, alphaTradeTitle, alphaTradeCode }: FixtureOptions): Buffer {
  const filings = (alphaOnly ? [ALPHA] : ISSUERS).flatMap((issuer, index) => [0, 1, 2].map((n) => {
    const ownerCik = 1910001 + n;
    const accession = `000${ownerCik}-26-00000${index + 1}`;
    const date = issuer === GAMMA ? `0${n + 1}-OCT-2026` : `${25 + n}-SEP-2026`;
    return { issuer, ownerCik, accession, date };
  }));
  return zipTables({
    SUBMISSION: [
      ['ACCESSION_NUMBER', 'FILING_DATE', 'DOCUMENT_TYPE', 'ISSUERCIK', 'ISSUERNAME', 'ISSUERTRADINGSYMBOL', 'AFF10B5ONE'],
      ...filings.map(({ accession, date, issuer }) => [accession, date, '4', issuer.cik, issuer.name, issuer.ticker, '0']),
    ],
    REPORTINGOWNER: [
      ['ACCESSION_NUMBER', 'RPTOWNERCIK', 'RPTOWNERNAME', 'RPTOWNER_RELATIONSHIP', 'RPTOWNER_TITLE'],
      ...filings.map(({ accession, ownerCik }) => [accession, ownerCik, `Officer ${ownerCik}`, 'Officer', 'CFO']),
    ],
    NONDERIV_TRANS: [
      ['ACCESSION_NUMBER', 'NONDERIV_TRANS_SK', 'SECURITY_TITLE', 'TRANS_DATE', 'TRANS_CODE', 'TRANS_SHARES', 'TRANS_PRICEPERSHARE'],
      ...filings.map(({ accession, date, issuer }) => [
        accession, 1, issuer === ALPHA ? alphaTradeTitle ?? 'Common Stock' : 'Common Stock', date,
        issuer === GAMMA ? 'S' : issuer === ALPHA ? alphaTradeCode ?? 'P' : 'P', 4000, issuer.price,
      ]),
    ],
    FOOTNOTES: [['ACCESSION_NUMBER', 'FOOTNOTE_ID', 'FOOTNOTE_TXT']],
  });
}

async function importRawInputs(dataDir: string, options: FixtureOptions) {
  const date = '2026-08-10';
  const accession = `${MANAGER_A}-26-000003`;
  const indexUrl = buildDailyMasterIdxUrl(date);
  const responses = new Map([
    [indexUrl, `CIK|Company Name|Form Type|Date Filed|Filename
-----------------------------------------
1517137|Manager A|SCHEDULE 13D|${date}|edgar/data/1517137/${accession}.txt
`],
    [buildFilingIndexUrl(MANAGER_A, accession), '<html></html>'],
    [buildFilingDocumentUrl(MANAGER_A, accession, 'primary_doc.xml'), `
      <edgarSubmission>
        <headerData><submissionType>SCHEDULE 13D</submissionType></headerData>
        <formData>
          <coverPageHeader><issuerInfo>
            <issuerCIK>${ALPHA.cik}</issuerCIK><issuerName>${ALPHA.name}</issuerName>
            <issuerCusipNumber>${ALPHA.cusip}</issuerCusipNumber>
          </issuerInfo></coverPageHeader>
          <reportingPersons><reportingPersonInfo>
            <reportingPersonCIK>${MANAGER_A}</reportingPersonCIK><reportingPersonName>Manager A</reportingPersonName>
          </reportingPersonInfo></reportingPersons>
          <items1To7><item4><transactionPurpose>The Reporting Person acquired shares for investment.</transactionPurpose></item4></items1To7>
        </formData>
      </edgarSubmission>`],
  ]);
  let clock = 0;
  const fetcher = new SecFetcher({
    userAgent: 'ActivistRadarTest/0.1 test@example.org',
    maxRetries: 0,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    fetchImpl: async (input) => {
      const body = responses.get(String(input));
      if (body === undefined) throw new Error('Unexpected network request during offline ingest');
      return new Response(body);
    },
  });
  const filings13d = await ingest13dFilings({
    fetcher,
    dataDir,
    indexUrls: [indexUrl],
    seedConfig: { schemaVersion: '1', updatedAt: date, activists: [{ cik: MANAGER_A, name: 'Manager A' }] },
  });
  expect(filings13d.failures).toEqual([]);
  const raw13d = await readFile(filings13d.bundles[0]!.path, 'utf8');
  expect(JSON.parse(raw13d)[0].filings[0]).toMatchObject({ issuerCusipHash: hashCusip(ALPHA.cusip) });
  expect(raw13d).not.toContain(ALPHA.cusip);

  const zip4 = join(dataDir, 'form345.zip');
  const zip13f = join(dataDir, 'form13f.zip');
  const tickers = join(dataDir, 'tickers.json');
  const directory = ISSUERS.map(({ cik, ticker, name }) => ({ cik_str: Number(cik), ticker, title: name }));
  await Promise.all([
    writeFile(zip4, form4Zip(options)),
    writeFile(zip13f, form13fZip(options)),
    writeFile(tickers, JSON.stringify(directory.slice(0, 2))),
  ]);
  await ingestForm4BulkZip(zip4, dataDir);
  const seedCiks = new Set([MANAGER_A, MANAGER_B]);
  const imported = await ingest13fBulkZip(zip13f, dataDir, { companyTickersPath: tickers, seedCiks });
  // Gamma's only as-of evidence is a dated directory snapshot. Its price filings came after quarter end.
  await writeFile(tickers, JSON.stringify(directory.slice(2)));
  await ingest13fBulkZip(zip13f, dataDir, { companyTickersPath: tickers, companyTickersAsOf: '2026-08-01', seedCiks });
  const raw13f = JSON.parse(await readFile(imported.path, 'utf8'));
  expect(raw13f.securityMappings).toBeUndefined();
  expect(raw13f.form4PriceAnchors).toBeUndefined();
}

describe('13F issuer mapping from native ingest inputs', () => {
  it.each([false, true])('builds dated overlap and pivots with second common class present = %s', async (secondClass) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-mapping-'));
    const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
    try {
      await importRawInputs(dataDir, { secondClass });
      const manifest = await buildRelease({ dataDir, releaseId: 'derived' });
      await manager.start();
      const app = createApp(manager);
      const response = await app.request(`/api/overlap?issuer=${ALPHA.cik}`);
      expect(response.status).toBe(200);
      const overlapBody = await response.json();
      const overlap = z.object({ data: OverlapListDataSchema }).parse(overlapBody).data;
      expect(overlap.managers.map((row) => row.status)).toEqual(['verified', 'verified']);
      expect(overlap.edges).toHaveLength(1);
      const edge = overlap.edges[0]!;
      const { sharedHoldings } = (await manager.getOverlapEdgeDetail(edge.edgeId))!.data.edge;
      expect(sharedHoldings.map((row) => row.issuerCik).sort()).toEqual(ISSUERS.map((i) => i.cik));
      expect(edge.overlapPct).toBeCloseTo(secondClass ? 86.66666667 : 90, 6);

      const holdings = (await manager.getManagerHoldings(MANAGER_A))!.data;
      expect(holdings.filings).toMatchObject([{
        unitStatus: secondClass ? 'verified_low_anchor_1x' : 'verified_anchored_1x',
        denominatorStatus: 'reconciled',
      }]);
      expect(holdings.positions.filter((p) => p.issuerCik === BETA.cik)).toHaveLength(secondClass ? 2 : 1);
      const betaPivot = (await manager.getTickerPivot(BETA.cik))!.data;
      expect(betaPivot.f13Holders).toHaveLength(secondClass ? 3 : 2);
      expect(new Set(betaPivot.f13Holders.map((h) => h.managerCik))).toEqual(new Set([MANAGER_A, MANAGER_B]));
      const earlier = (await manager.getManagerHoldings(MANAGER_A, { quarter: '2026Q2' }))!.data;
      expect(earlier.manager.status).toBe('withheld_unit_scale');
      expect(earlier.positions.every((p) => p.issuerCik === null)).toBe(true);

      const pivotResponse = await app.request(`/api/tickers/${ALPHA.cik}/pivot`);
      expect(pivotResponse.status).toBe(200);
      const pivotBody = await pivotResponse.json();
      const pivot = z.object({ data: TickerPivotDataSchema }).parse(pivotBody).data;
      expect(pivot).toMatchObject({ issuerCik: ALPHA.cik, ticker: ALPHA.ticker });
      expect(pivot.f13Holders).toHaveLength(2);
      expect(pivot.campaigns13d).toHaveLength(1);
      expect(pivot.form4Clusters).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'verified' })]));
      const publicJson = JSON.stringify({ overlapBody, holdings, pivotBody });
      for (const cusip of [...ISSUERS.map((i) => i.cusip), BETA_CLASS_B]) expect(publicJson).not.toContain(cusip);
      expect(publicJson).not.toMatch(/"cusip(Hash)?"/i);

      const replay = await buildRelease({
        dataDir,
        releaseId: 'replay',
        fromManifestPath: join(releasesDirFor(dataDir), 'derived', MANIFEST_FILE),
      });
      expect(replay.inputs).toEqual(manifest.inputs);
      await manager.refresh();
      expect((await manager.getTickerPivot(ALPHA.cik))!.data).toEqual(pivot);
    } finally {
      await manager.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { title: 'Series A Preferred Stock', holdingTitle: 'CL A', code: 'P', verified: false },
    { title: 'Class B Common Stock', holdingTitle: 'CL A', code: 'P', verified: false },
    { title: 'Class A Non-Voting Common Stock', holdingTitle: 'CL A', code: 'P', verified: false },
    { title: 'Common Stock', holdingTitle: 'CL A', code: 'P', verified: false },
    { title: 'Class A Common Stock', holdingTitle: 'CL A', code: 'S', verified: true },
    { title: 'Class A-2 Common Stock', holdingTitle: 'CLASS A-1 COMMON STOCK', code: 'S', verified: false },
    { title: 'Class A/B Common Stock', holdingTitle: 'CL A', code: 'S', verified: false },
    { title: 'Class A Common Stock', holdingTitle: 'CLASS A/B COMMON STOCK', code: 'S', verified: false },
    { title: 'Class A-2 Common Stock', holdingTitle: 'CL A-2', code: 'S', verified: true },
    { title: 'Common Stock A-2', holdingTitle: 'COM A-1', code: 'S', verified: false },
    { title: 'Common Stock A-1', holdingTitle: 'COM A-2', code: 'S', verified: false },
    { title: 'Common Stock (A/B)', holdingTitle: 'COM', code: 'S', verified: false },
    { title: 'Common Stock', holdingTitle: 'COM (A/B)', code: 'S', verified: false },
    { title: 'Common Stock', holdingTitle: 'COM A/B', code: 'S', verified: false },
    { title: 'Common Stock A/B', holdingTitle: 'COM', code: 'S', verified: false },
    { title: 'Class A-B Common Stock', holdingTitle: 'CLASS A-B COMMON STOCK', code: 'S', verified: false },
    { title: 'Common Stock, $0.01 par value per share', holdingTitle: 'COM', code: 'S', verified: true },
    { title: 'Common Stock, par value $0.01 per share.', holdingTitle: 'COM', code: 'S', verified: true },
    { title: 'Common Stock A-2, par value $0.01 per share.', holdingTitle: 'COM', code: 'S', verified: false },
    { title: 'Common Stock (par value $0.0001 per share)', holdingTitle: 'COM (PAR VALUE $0.0001)', code: 'S', verified: true },
    { title: 'Common Stock, no par value', holdingTitle: 'COM', code: 'S', verified: true },
    { title: 'Ordinary Shares (nominal value €0.01 per share)', holdingTitle: 'ORD SHS', code: 'S', verified: true },
  ] as const)('checks $title ($code) against $holdingTitle portfolios', async ({ title, holdingTitle, code, verified }) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-price-class-'));
    const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
    try {
      await importRawInputs(dataDir, { alphaOnly: true, alphaHoldingTitle: holdingTitle, alphaTradeTitle: title, alphaTradeCode: code });
      await buildRelease({ dataDir, releaseId: 'price-class' });
      await manager.start();
      const overlap = (await manager.getOverlap()).data;
      expect(overlap.managers.map((m) => m.status)).toEqual(
        Array.from({ length: 2 }, () => verified ? 'verified' : 'withheld_unit_scale'),
      );
      expect(overlap.edges.map((e) => e.overlapPct)).toEqual(verified ? [100] : []);
      if (code === 'S' && verified) expect((await manager.getTickerPivot(ALPHA.cik))!.data.form4Clusters).toEqual([]);
    } finally {
      await manager.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each(['pre-cutoff', 'superseded', 'contributing'] as const)(
    'uses only contributing aliases for native price anchors when an exact-name peer is %s',
    async (exactNamePeer) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-eligibility-'));
      const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
      try {
        await importRawInputs(dataDir, { exactNamePeer });
        await buildRelease({ dataDir, releaseId: 'contributing-aliases' });
        await manager.start();
        const overlap = (await manager.getOverlap({ quarter: '2026Q3' })).data;
        const verified = exactNamePeer === 'contributing';
        const status = verified ? 'verified' : 'withheld_unit_scale';
        expect(overlap.managers.map((m) => [m.managerCik, m.status]).sort()).toEqual([[MANAGER_A, status], [MANAGER_B, status]]);
        expect(overlap.edges.map((e) => e.overlapPct)).toEqual(verified ? [100] : []);
      } finally {
        await manager.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it.each([null, BETA_FIGI])('keeps identical shares held when the prior FIGI is %s and issuer evidence arrives in Q3', (priorFigi) => {
    const securityId = `cusip:${hashCusip(BETA.cusip)}`;
    const anchorId = `cusip:${hashCusip(GAMMA.cusip)}`;
    const filings = [
      { managerCik: MANAGER_A, q: 2, name: BETA.holdingName, figi: priorFigi },
      { managerCik: MANAGER_A, q: 3, name: BETA.holdingName, figi: BETA_FIGI },
      { managerCik: MANAGER_B, q: 3, name: 'BETA LABORATORIES', figi: null },
    ].map(({ managerCik, q, name, figi }) => ({
      accessionNumber: `${managerCik}-26-00000${q}`,
      managerCik,
      managerName: `Manager ${managerCik}`,
      formType: '13F-HR',
      reportType: '13F HOLDINGS REPORT',
      periodOfReport: q === 2 ? '2026-06-30' : '2026-09-30',
      filingDate: q === 2 ? '2026-08-14' : '2026-11-13',
      edgarAcceptanceTime: q === 2 ? '2026-08-14T23:59:59Z' : '2026-11-13T23:59:59Z',
      timestampPrecision: 'filing_date',
      amendmentNo: null,
      amendmentType: null,
      isConfidentialOmitted: 'N',
      tableEntryTotal: 2,
      tableValueTotal: 5000,
      sourceUrl: 'https://example.test/edgar',
      holdings: [BETA, GAMMA].map((issuer) => ({
        cusip: issuer.cusip,
        figi: issuer === BETA ? figi : null,
        nameOfIssuer: issuer === BETA ? name : issuer.holdingName,
        titleOfClass: 'COM',
        value: issuer === BETA ? 100 : 4900,
        sshPrnamt: issuer === BETA ? 2 : 49,
        sshPrnamtType: 'SH',
        putCall: null,
        securityType: 'common_stock',
      })),
    }));
    const form4PriceAnchors = ['2026-06', '2026-09'].flatMap((month) =>
      [25, 26, 27].map((day) => ({
        securityId: anchorId, transDate: `${month}-${day}`, transCode: 'P', pricePerShare: GAMMA.price,
      })),
    );
    const { cohort } = run13fPipeline(Form13fBundleInputSchema.parse({ filings, form4PriceAnchors }), {
      companyTickers: [
        { cik: BETA.cik, ticker: BETA.ticker, title: BETA.name, observedOn: '2026-08-01' },
        { cik: GAMMA.cik, ticker: GAMMA.ticker, title: GAMMA.name, observedOn: '2026-06-01' },
      ],
    });
    expect(cohort.managers.map((m) => m.status)).toEqual(['verified', 'verified', 'verified']);
    const prior = cohort.positionsByManagerQuarter.get(managerQuarterKey(MANAGER_A, '2026Q2'))!;
    expect(prior.find((position) => position.securityId === securityId)).toMatchObject({
      shares: 2, issuerCik: null, mapped: priorFigi !== null,
    });
    const current = cohort.positionsByManagerQuarter.get(managerQuarterKey(MANAGER_A, '2026Q3'))!;
    expect(current.map((position) => position.deltaStatus)).toEqual(['held', 'held']);
    expect(current.find((position) => position.securityId === securityId)).toMatchObject({
      shares: 2, issuerCik: BETA.cik, shareDeltaPct: 0,
    });
    expect(cohort.edgesAll).toMatchObject([{ overlapPct: 100, sharedHoldings: [
      { securityId: anchorId, issuerCik: GAMMA.cik }, { securityId, issuerCik: BETA.cik },
    ] }]);
  });
});
