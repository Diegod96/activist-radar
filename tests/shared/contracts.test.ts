import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ApiEnvelopeSchema,
  CampaignsQueryOptionsSchema,
  ClusterDetailQueryOptionsSchema,
  ClusterNotFoundResponseSchema,
  ClustersListDataSchema,
  ClustersQueryOptionsSchema,
  CurrentReleasePointerSchema,
  Form4AttributedTradeSchema,
  Form4ClusterDetailSchema,
  Form4FilingInputSchema,
  Form4ReconciliationRecordSchema,
  NoReleasePublishedError,
  OverviewDataSchema,
  ReleaseConflictResponseSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
  Form13fBundleInputSchema,
  Form13fCoverageStatusSchema,
  Form13fDeltaStatusSchema,
  Form13fFilingAuditSchema,
  Form13fFilingRawInputSchema,
  Form13fFormTypeSchema,
  Form13fHoldingRawInputSchema,
  Form13fManagerSummarySchema,
  Form13fOverlapEdgeSummarySchema,
  Form13fPortfolioStatusSchema,
  Form13fPositionSchema,
  Form13fQuarterLabelSchema,
  Form13fSecurityMapRawInputSchema,
  Form13fSecurityMappingInputSchema,
  Form13fSharedHoldingSchema,
  Form13fUnitStatusSchema,
  ManagerHoldingsDetailSchema,
  ManagerHoldingsQueryOptionsSchema,
  ManagerNotFoundResponseSchema,
  OverlapEdgeDetailQueryOptionsSchema,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  OverlapNotFoundResponseSchema,
  OverlapQueryOptionsSchema,
  TickerNotFoundResponseSchema,
  TickerPivotDataSchema,
  TickerPivotQueryOptionsSchema,
} from '../../src/shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256File, sha256String } from '../../src/shared/hash.ts';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ABC_SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('hash', () => {
  it('canonicalJson sorts keys recursively and is order-independent', () => {
    const a = { b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } };
    const b = { a: { c: 'x', d: [3, { y: null, z: true }] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('canonicalJson follows JSON.stringify semantics for edge values', () => {
    expect(canonicalJson({ u: undefined, n: Number.NaN, arr: [undefined] })).toBe('{"arr":[null],"n":null}');
    expect(canonicalJson(new Date('2026-01-02T03:04:05.000Z'))).toBe('"2026-01-02T03:04:05.000Z"');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/circular/);
  });

  it('sha256 helpers agree on known vectors', async () => {
    expect(sha256String('')).toBe(EMPTY_SHA);
    expect(sha256String('abc')).toBe(ABC_SHA);
    expect(sha256Buffer(new TextEncoder().encode('abc'))).toBe(ABC_SHA);

    const dir = await mkdtemp(join(tmpdir(), 'activist-radar-hash-'));
    try {
      const file = join(dir, 'abc.txt');
      await writeFile(file, 'abc');
      expect(await sha256File(file)).toBe(ABC_SHA);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('contracts', () => {
  const manifest = {
    releaseId: '20261206T120000Z-abc123',
    builtAt: '2026-12-06T12:00:00.000Z',
    schemaVersion: '0',
    activeAiProfile: null,
    inputs: [{ path: 'raw/company_tickers-abc.json', kind: 'raw', sha256: ABC_SHA, bytes: 3 }],
    stats: { watchlistCount: 1, withheldCount: 0, filingCount: 2 },
  };

  it('parses a valid release manifest and pointer', () => {
    expect(ReleaseManifestSchema.parse(manifest)).toEqual(manifest);
    expect(CurrentReleasePointerSchema.parse({ releaseId: manifest.releaseId, builtAt: manifest.builtAt })).toBeTruthy();
  });

  it('rejects malformed manifest inputs', () => {
    const bad = { ...manifest, inputs: [{ ...manifest.inputs[0], sha256: 'ABC', kind: 'other' }] };
    const result = ReleaseManifestSchema.safeParse(bad);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['inputs.0.kind', 'inputs.0.sha256']),
    );
  });

  it('parses an overview envelope with withheld evidence', () => {
    const envelope = {
      releaseId: manifest.releaseId,
      builtAt: manifest.builtAt,
      data: {
        summary: { totalItems: 1, verifiedCount: 0, withheldCount: 1, pillars: { d13: 1, form4: 0, f13: 0 } },
        items: [
          {
            id: '13d:0000000000-26-000001',
            issuerCik: '0000320193',
            ticker: null,
            issuerName: 'Example Corp',
            pillar: '13d',
            headline: 'Initial Schedule 13D',
            filedAt: '2026-12-01',
            status: 'withheld',
            withheldReason: 'Item 4 citation could not be verified',
            edgarUrl: null,
          },
        ],
      },
    };
    expect(ApiEnvelopeSchema(OverviewDataSchema).parse(envelope)).toEqual(envelope);
    expect(
      ReleaseConflictResponseSchema.parse({
        error: 'release_evicted',
        requestedReleaseId: 'old',
        currentReleaseId: null,
        message: 'Release old is no longer available.',
      }).currentReleaseId,
    ).toBeNull();
  });

  it('exposes typed snapshot errors', () => {
    const evicted = new ReleaseEvictedError('old', 'new');
    expect(evicted).toBeInstanceOf(Error);
    expect(evicted.name).toBe('ReleaseEvictedError');
    expect([evicted.requestedReleaseId, evicted.currentReleaseId]).toEqual(['old', 'new']);
    expect(new NoReleasePublishedError().name).toBe('NoReleasePublishedError');
  });
});

describe('Phase 3 Form 4 contracts', () => {
  const EDGAR = 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/';
  const filing = {
    accession: '0000320193-26-000101',
    formType: '4',
    sourceKind: 'daily_xml',
    timestampPrecision: 'acceptance_datetime',
    issuerCik: '0000320193',
    issuerName: 'Acme Corp',
    ticker: 'ACME',
    filingDate: '2026-11-20',
    edgarAcceptanceTime: '2026-11-20T16:31:02-05:00',
    dateOfOrigSub: null,
    aff10b5One: '0',
    remarks: null,
    reportingOwners: [
      {
        cik: '0001234567',
        name: 'Jane Doe',
        relationships: ['officer'],
        isOfficer: true,
        isDirector: false,
        isTenPercentOwner: false,
        officerTitle: 'Chief Financial Officer',
      },
    ],
    footnotes: [{ id: 'F1', text: 'Purchased in multiple open-market transactions at prices from $10.00 to $10.20.' }],
    transactions: [
      {
        lineId: '0000320193-26-000101:nd:1',
        accession: '0000320193-26-000101',
        securityTitle: 'Common Stock',
        transDate: '2026-11-18',
        transCode: 'P',
        acquiredDisposedCode: 'A',
        shares: 5000,
        pricePerShare: 10.1,
        directOrIndirect: 'D',
        natureOfOwnership: null,
        footnoteIds: ['F1'],
      },
    ],
    edgarUrl: EDGAR,
  };

  const trade = {
    tradeId: '0000320193-26-000101:nd:1:0001234567',
    accession: filing.accession,
    formType: '4',
    issuerCik: filing.issuerCik,
    issuerName: filing.issuerName,
    ticker: filing.ticker,
    filingDate: filing.filingDate,
    edgarAcceptanceTime: filing.edgarAcceptanceTime,
    timestampPrecision: 'acceptance_datetime',
    transDate: '2026-11-18',
    transCode: 'P',
    shares: 5000,
    pricePerShare: 10.1,
    totalUsd: 50500,
    planStatus: 'no_plan_indicated',
    tradeStatus: 'attributed',
    statusReason: 'Single officer reporting owner; AFF10B5ONE unchecked.',
    officerCik: '0001234567',
    officerName: 'Jane Doe',
    officerRelationships: ['officer'],
    officerTitle: 'Chief Financial Officer',
    isJointFiling: false,
    directOrIndirect: 'D',
    natureOfOwnership: null,
    footnoteVerifiedOpenMarket: true,
    openMarketEvidence: 'Purchased in multiple open-market transactions',
    reconciliationAction: 'initial',
    reconciliationNote: null,
    supersededByAccession: null,
    edgarUrl: EDGAR,
  };

  const cluster = {
    clusterId: '0000320193:14d:2026-11-20',
    issuerCik: '0000320193',
    ticker: 'ACME',
    issuerName: 'Acme Corp',
    window: '14d',
    windowStartDate: '2026-11-07',
    windowEndDate: '2026-11-20',
    asOfAcceptanceTime: '2026-11-20T16:31:02-05:00',
    status: 'verified',
    distinctOfficerCount: 2,
    totalPurchaseCount: 3,
    totalShares: 9000,
    totalUsd: 90900,
    officerTitles: ['Chief Executive Officer', 'Chief Financial Officer'],
    footnoteVerifiedOpenMarket: true,
    openMarketVerifiedCount: 1,
    withheldTradeCount: 0,
    withheldReasons: [],
    amendmentReconciledCount: 0,
    latestFilingDate: '2026-11-20',
    latestAcceptanceTime: '2026-11-20T16:31:02-05:00',
    latestEdgarUrl: EDGAR,
  };

  const reconciliation = {
    id: 'recon:0000320193-26-000105:nd:1',
    amendmentAccession: '0000320193-26-000105',
    originalAccession: '0000320193-26-000101',
    issuerCik: '0000320193',
    dateOfOrigSub: '2026-11-20',
    ownerSetKey: '0001234567',
    amendmentLineId: '0000320193-26-000105:nd:1',
    targetLineId: '0000320193-26-000101:nd:1',
    action: 'correct',
    evidenceText: 'Amended to correct the price per share.',
    reason: 'Same owner set, date and security; one candidate line.',
  };

  it('parses a Form 4 filing input and rejects bad enums, CIKs and empty owners', () => {
    expect(Form4FilingInputSchema.parse(filing)).toEqual(filing);
    const bad = Form4FilingInputSchema.safeParse({
      ...filing,
      formType: '4/B',
      sourceKind: 'html',
      aff10b5One: 'Y',
      issuerCik: '320193',
      reportingOwners: [],
    });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['formType', 'sourceKind', 'aff10b5One', 'issuerCik', 'reportingOwners']),
    );
  });

  it('rejects negative shares and unknown direct/indirect codes on transactions', () => {
    const bad = Form4FilingInputSchema.safeParse({
      ...filing,
      transactions: [{ ...filing.transactions[0], shares: -1, directOrIndirect: 'X' }],
    });
    expect(bad.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['transactions.0.shares', 'transactions.0.directOrIndirect']),
    );
  });

  it('parses an attributed trade and an unattributed joint filing with a null officer', () => {
    expect(Form4AttributedTradeSchema.parse(trade)).toEqual(trade);
    const joint = {
      ...trade,
      tradeStatus: 'unattributed_joint_filing',
      officerCik: null,
      officerName: null,
      officerRelationships: [],
      officerTitle: null,
      isJointFiling: true,
    };
    expect(Form4AttributedTradeSchema.parse(joint).officerCik).toBeNull();
    expect(Form4AttributedTradeSchema.safeParse({ ...trade, planStatus: 'unknown' }).success).toBe(false);
    expect(Form4AttributedTradeSchema.safeParse({ ...trade, tradeStatus: 'withheld' }).success).toBe(false);
  });

  it('parses a reconciliation record and rejects unknown actions', () => {
    expect(Form4ReconciliationRecordSchema.parse(reconciliation)).toEqual(reconciliation);
    expect(Form4ReconciliationRecordSchema.safeParse({ ...reconciliation, action: 'replace' }).success).toBe(false);
  });

  it('parses a clusters list envelope and a cluster detail', () => {
    const list = {
      window: '14d',
      summary: {
        totalClusters: 1,
        verifiedClusters: 1,
        withheldClusters: 0,
        totalOfficers: 2,
        totalUsd: 90900,
        openMarketVerifiedClusters: 1,
      },
      availableTitles: ['Chief Executive Officer', 'Chief Financial Officer'],
      clusters: [cluster],
    };
    const envelope = { releaseId: 'rel-a', builtAt: '2026-12-06T12:00:00.000Z', data: list };
    expect(ApiEnvelopeSchema(ClustersListDataSchema).parse(envelope)).toEqual(envelope);

    const detail = {
      cluster: { ...cluster, status: 'withheld', withheldTradeCount: 1, withheldReasons: ['withheld_ambiguous_amendment'] },
      officers: [
        {
          officerCik: '0001234567',
          officerName: 'Jane Doe',
          officerRelationships: ['officer'],
          officerTitle: 'Chief Financial Officer',
          tradeCount: 1,
          totalShares: 5000,
          totalUsd: 50500,
          avgPricePerShare: 10.1,
          firstTransDate: '2026-11-18',
          lastTransDate: '2026-11-18',
          meetsBuyerThreshold: true,
          footnoteVerifiedOpenMarket: true,
          latestEdgarUrl: EDGAR,
        },
      ],
      trades: [trade],
      reconciliations: [reconciliation],
    };
    expect(Form4ClusterDetailSchema.parse(detail)).toEqual(detail);
  });

  it('rejects invalid cluster windows, statuses, withheld reasons and fractional counts', () => {
    const bad = ClustersListDataSchema.safeParse({
      window: '90d',
      summary: {
        totalClusters: 1.5,
        verifiedClusters: 0,
        withheldClusters: 0,
        totalOfficers: 0,
        totalUsd: 0,
        openMarketVerifiedClusters: 0,
      },
      availableTitles: [],
      clusters: [{ ...cluster, status: 'pending', withheldReasons: ['excluded_non_officer'] }],
    });
    expect(bad.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['window', 'summary.totalClusters', 'clusters.0.status', 'clusters.0.withheldReasons.0']),
    );
  });

  it('validates cluster query options and the 404 body', () => {
    expect(
      ClustersQueryOptionsSchema.parse({ releaseId: 'rel-a', window: '7d', q: 'acme', title: 'CFO', status: 'verified' }),
    ).toEqual({ releaseId: 'rel-a', window: '7d', q: 'acme', title: 'CFO', status: 'verified' });
    expect(ClustersQueryOptionsSchema.safeParse({ window: '60d' }).success).toBe(false);
    expect(ClustersQueryOptionsSchema.safeParse({ status: 'pending' }).success).toBe(false);
    expect(ClusterDetailQueryOptionsSchema.safeParse({ releaseId: '' }).success).toBe(false);
    expect(
      ClusterNotFoundResponseSchema.parse({ error: 'cluster_not_found', clusterId: 'x', message: 'not found' }).error,
    ).toBe('cluster_not_found');
  });
});

describe('tests/setup.ts offline guard', () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-external') {
      res.writeHead(302, { Location: 'https://example.com/' });
      res.end();
      return;
    }
    res.end('ok');
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('strips provider API keys, database URLs and R2 settings, and disables tracing', () => {
    for (const key of [
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'LLAMA_CLOUD_API_KEY', 'LANGSMITH_API_KEY', 'OPENFIGI_API_KEY', 'ACTIVIST_ENABLE_LANGSMITH',
      'DIRECT_URL', 'DATABASE_URL', 'R2_ACCOUNT_ID', 'R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PREFIX',
    ]) {
      expect(process.env[key], key).toBeUndefined();
    }
    expect(process.env.LANGSMITH_TRACING).toBe('false');
    expect(process.env.LANGCHAIN_TRACING_V2).toBe('false');
  });

  it('blocks outbound fetch and node:http(s) requests', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow(/Outbound network blocked/);
    expect(() => https.get('https://example.com')).toThrow(/Outbound network blocked/);
    expect(() => http.request({ hostname: 'example.com', path: '/' })).toThrow(/Outbound network blocked/);
  });

  it('allows loopback fetch for local server tests and blocks external redirects', async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe('ok');
    await expect(fetch(`http://127.0.0.1:${port}/redirect-external`)).rejects.toThrow(/Outbound network blocked/);
  });

  it('lets tests stub fetch explicitly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('stubbed')));
    const res = await fetch('https://www.sec.gov/');
    expect(await res.text()).toBe('stubbed');
  });
});

// ---------------------------------------------------------------------------
// Phase 4: Form 13F contracts
// ---------------------------------------------------------------------------

/** Every property name reachable in a schema's JSON Schema (output shape). */
function propertyNames(schema: z.ZodType): string[] {
  const names: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.properties && typeof record.properties === 'object') names.push(...Object.keys(record.properties));
    Object.values(record).forEach(walk);
  };
  walk(z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' }));
  return names;
}

const URL_A = 'https://www.sec.gov/Archives/edgar/data/1517137/000151713726000010/0001517137-26-000010-index.htm';
const URL_B = 'https://www.sec.gov/Archives/edgar/data/1791786/000179178626000020/0001791786-26-000020-index.htm';

const MANAGER_A = {
  managerCik: '0001517137',
  managerName: 'Starboard Value LP',
  periodOfReport: '2026-09-30',
  quarterLabel: '2026Q3',
  status: 'verified',
  coverageStatus: 'full_eligible',
  sequenceStatus: 'verified',
  reportedNonOptionShareValue: 5_000_000_000,
  positionCountN: 12,
  mappedPositionCount: 12,
  unmappedWeightPct: 0,
  latestAcceptanceTime: '2026-11-14T16:05:00-05:00',
  latestSourceUrl: URL_A,
  priorQuarterLabel: '2026Q2',
  priorStatus: 'verified',
  withheldReason: null,
} as const;
const MANAGER_B = { ...MANAGER_A, managerCik: '0001791786', managerName: 'Elliott', latestSourceUrl: URL_B };

const SHARED_HOLDING = {
  securityId: 'issuer:0000320193:common',
  issuerCik: '0000320193',
  ticker: 'AAPL',
  issuerName: 'Apple Inc.',
  securityType: 'common_stock',
  managerAWeightPct: 12.5,
  managerBWeightPct: 4,
  minWeightPct: 4,
  managerAConvictionScore: 1.8,
  managerBConvictionScore: 0.6,
  managerADeltaStatus: 'held',
  managerAShareDeltaPct: -5.2,
  managerAWeightDeltaBps: -40,
  managerBDeltaStatus: 'new_position',
  managerBShareDeltaPct: null,
  managerBWeightDeltaBps: null,
} as const;

const EDGE = {
  edgeId: '2026Q3:0001517137:0001791786',
  periodOfReport: '2026-09-30',
  quarterLabel: '2026Q3',
  managerACik: '0001517137',
  managerAName: 'Starboard Value LP',
  managerBCik: '0001791786',
  managerBName: 'Elliott',
  overlapPct: 4,
  sharedHoldingCount: 1,
  sharedHoldings: [SHARED_HOLDING],
  managerADenominatorUsd: 5_000_000_000,
  managerBDenominatorUsd: 20_000_000_000,
  managerAPositionCountN: 12,
  managerBPositionCountN: 40,
  managerASourceUrl: URL_A,
  managerBSourceUrl: URL_B,
} as const;

const FILING_AUDIT = {
  accessionNumber: '0001517137-26-000010',
  formType: '13F-HR',
  reportType: '13F HOLDINGS REPORT',
  amendmentNo: null,
  amendmentType: null,
  isConfidentialOmitted: 'N',
  edgarAcceptanceTime: '2026-11-14T16:05:00-05:00',
  timestampPrecision: 'acceptance_datetime',
  unitStatus: 'verified_anchored_1x',
  unitMultiplier: 1,
  denominatorStatus: 'reconciled',
  tableEntryTotal: 12,
  tableValueTotal: 5_000_000_000,
  rowCount: 12,
  contributing: true,
  sourceUrl: URL_A,
} as const;

const POSITION = {
  positionKey: '0001517137:2026Q3:issuer:0000320193:common',
  securityId: 'issuer:0000320193:common',
  mapped: true,
  issuerCik: '0000320193',
  ticker: 'AAPL',
  issuerName: 'Apple Inc.',
  securityType: 'common_stock',
  shares: 1_000_000,
  normalizedValueUsd: 625_000_000,
  weightPct: 12.5,
  pinnedDenominatorUsd: 5_000_000_000,
  pinnedPositionCountN: 12,
  convictionScoreRaw: 1.8,
  convictionRank: 1,
  deltaStatus: 'held',
  shareDeltaPct: -5.2,
  weightDeltaBps: -40,
  splitFactorApplied: null,
  comparisonPriorQuarter: '2026Q2',
  latestSourceUrl: URL_A,
} as const;

const RAW_FILING = {
  accessionNumber: '0001517137-26-000010',
  managerCik: '0001517137',
  managerName: 'Starboard Value LP',
  formType: '13F-HR',
  reportType: '13F HOLDINGS REPORT',
  periodOfReport: '2026-09-30',
  filingDate: '2026-11-14',
  edgarAcceptanceTime: '2026-11-14T16:05:00-05:00',
  timestampPrecision: 'acceptance_datetime',
  amendmentNo: null,
  amendmentType: null,
  isConfidentialOmitted: 'N',
  tableEntryTotal: 1,
  tableValueTotal: 625_000_000,
  sourceUrl: URL_A,
  holdings: [
    {
      cusip: '037833100',
      nameOfIssuer: 'APPLE INC',
      titleOfClass: 'COM',
      value: 625_000_000,
      sshPrnamt: 1_000_000,
      sshPrnamtType: 'SH',
      putCall: null,
      investmentDiscretion: 'SOLE',
    },
  ],
} as const;

describe('Phase 4 13F contracts', () => {
  it('pins the 13F enums', () => {
    expect(Form13fFormTypeSchema.options).toEqual(['13F-HR', '13F-HR/A', '13F-NT', '13F-NT/A']);
    expect(Form13fCoverageStatusSchema.options).toContain('partial_omission_flag_null');
    expect(Form13fUnitStatusSchema.options).toContain('verified_anchored_1000x');
    expect(Form13fPortfolioStatusSchema.options).toContain('withheld_high_unmapped_weight');
    expect(Form13fDeltaStatusSchema.options).toContain('withheld_weak_split_consensus');
    expect(Form13fQuarterLabelSchema.safeParse('2026Q3').success).toBe(true);
    expect(Form13fQuarterLabelSchema.safeParse('2026Q5').success).toBe(false);
    expect(Form13fQuarterLabelSchema.safeParse('2026-09-30').success).toBe(false);
  });

  it('accepts raw ETL bundles with CUSIPs and defaults isSeedCohort to true', () => {
    const bundle = Form13fBundleInputSchema.parse({
      schemaVersion: '1',
      filings: [RAW_FILING],
      securityMappings: [
        {
          cusip: '037833100',
          securityId: 'issuer:0000320193:common',
          issuerCik: '0000320193',
          ticker: 'AAPL',
          issuerName: 'Apple Inc.',
          securityType: 'common_stock',
          source: 'company_tickers',
          effectiveDate: '2026-09-30',
        },
      ],
      splitEvents: [
        { securityId: 'issuer:0000320193:common', fromQuarter: '2026Q2', toQuarter: '2026Q3', splitFactor: 4, status: 'verified' },
      ],
      form4PriceAnchors: [
        { securityId: 'issuer:0000320193:common', transDate: '2026-08-01', transCode: 'P', pricePerShare: 210.5 },
      ],
    });
    expect(bundle.filings[0]?.isSeedCohort).toBe(true);
    expect(bundle.filings[0]?.holdings[0]?.cusip).toBe('037833100');
    expect(Form13fSecurityMapRawInputSchema).toBe(Form13fSecurityMappingInputSchema);
    expect(Form13fFilingRawInputSchema.safeParse({ ...RAW_FILING, isSeedCohort: false }).data?.isSeedCohort).toBe(false);
    expect(Form13fFilingRawInputSchema.safeParse({ ...RAW_FILING, periodOfReport: '09/30/2026' }).success).toBe(false);
    expect(Form13fFilingRawInputSchema.safeParse({ ...RAW_FILING, formType: '13F' }).success).toBe(false);
    expect(Form13fFilingRawInputSchema.safeParse({ ...RAW_FILING, amendmentNo: -1 }).success).toBe(false);
    expect(
      Form13fHoldingRawInputSchema.safeParse({ ...RAW_FILING.holdings[0], putCall: 'put' }).success,
    ).toBe(false);
  });

  it('never exposes a raw cusip in any published/API schema', () => {
    const published = {
      Form13fFilingAuditSchema,
      Form13fManagerSummarySchema,
      Form13fPositionSchema,
      Form13fSharedHoldingSchema,
      Form13fOverlapEdgeSummarySchema,
      OverlapListDataSchema,
      OverlapEdgeDetailSchema,
      ManagerHoldingsDetailSchema,
      TickerPivotDataSchema,
    };
    for (const [name, schema] of Object.entries(published)) {
      const names = propertyNames(schema);
      expect(names.length, name).toBeGreaterThan(0);
      expect(names.filter((key) => /cusip/i.test(key)), name).toEqual([]);
    }
    // Positive control: the walker does see cusip on the ETL raw inputs.
    expect(propertyNames(Form13fHoldingRawInputSchema)).toContain('cusip');
    expect(propertyNames(Form13fSecurityMappingInputSchema)).toContain('cusip');
    // A stray cusip on a published payload is stripped, not passed through.
    const position = Form13fPositionSchema.parse({ ...POSITION, cusip: '037833100' });
    expect(position).not.toHaveProperty('cusip');
  });

  it('parses published overlap, manager holdings and ticker pivot payloads', () => {
    const list = OverlapListDataSchema.parse({
      quarter: '2026Q3',
      availableQuarters: ['2026Q3', '2026Q2'],
      commonStockOnly: true,
      summary: { verifiedManagers: 2, withheldManagers: 0, overlapPairs: 1, maxOverlapPct: 4, uniqueSharedSecurities: 1 },
      edges: [EDGE],
      managers: [MANAGER_A, MANAGER_B],
    });
    expect(list.edges[0]?.sharedHoldings[0]?.securityId).toBe('issuer:0000320193:common');
    expect(
      OverlapEdgeDetailSchema.parse({
        edge: EDGE,
        managerA: MANAGER_A,
        managerB: MANAGER_B,
        managerAFilings: [FILING_AUDIT],
        managerBFilings: [],
        comparisonPriorQuarter: '2026Q2',
      }).managerAFilings,
    ).toHaveLength(1);
    expect(
      ManagerHoldingsDetailSchema.parse({ manager: MANAGER_A, commonStockOnly: false, positions: [POSITION], filings: [FILING_AUDIT] })
        .positions[0]?.convictionRank,
    ).toBe(1);
    const pivot = TickerPivotDataSchema.parse({
      issuerCik: '0000320193',
      issuerName: 'Apple Inc.',
      ticker: 'AAPL',
      f13Holders: [
        {
          managerCik: '0001517137',
          managerName: 'Starboard Value LP',
          periodOfReport: '2026-09-30',
          quarterLabel: '2026Q3',
          status: 'verified',
          weightPct: 12.5,
          convictionScoreRaw: 1.8,
          deltaStatus: 'held',
          shareDeltaPct: -5.2,
          weightDeltaBps: -40,
          comparisonPriorQuarter: '2026Q2',
          latestSourceUrl: URL_A,
        },
      ],
      form4Clusters: [],
      campaigns13d: [],
    });
    expect(pivot.f13Holders).toHaveLength(1);
    // Overlap percentages are bounded.
    expect(Form13fOverlapEdgeSummarySchema.safeParse({ ...EDGE, overlapPct: 101 }).success).toBe(false);
    expect(Form13fSharedHoldingSchema.safeParse({ ...SHARED_HOLDING, managerAWeightPct: -1 }).success).toBe(false);
  });

  it('parses 13F query options (string booleans, quarter, issuer CIK) and issuer filters on 13D/Form 4 lists', () => {
    expect(OverlapQueryOptionsSchema.parse({ commonStockOnly: 'true', quarter: '2026Q3', issuer: '0000320193' })).toEqual({
      commonStockOnly: true,
      quarter: '2026Q3',
      issuer: '0000320193',
    });
    expect(OverlapQueryOptionsSchema.parse({ commonStockOnly: 'false' }).commonStockOnly).toBe(false);
    expect(OverlapQueryOptionsSchema.parse({ commonStockOnly: true }).commonStockOnly).toBe(true);
    expect(OverlapQueryOptionsSchema.parse({}).commonStockOnly).toBeUndefined();
    expect(OverlapQueryOptionsSchema.safeParse({ commonStockOnly: 'yes' }).success).toBe(false);
    expect(OverlapQueryOptionsSchema.safeParse({ issuer: '320193' }).success).toBe(false);
    expect(OverlapQueryOptionsSchema.safeParse({ quarter: '2026-Q3' }).success).toBe(false);
    expect(OverlapEdgeDetailQueryOptionsSchema.parse({ releaseId: 'r1', commonStockOnly: 'true' })).toEqual({
      releaseId: 'r1',
      commonStockOnly: true,
    });
    expect(ManagerHoldingsQueryOptionsSchema.parse({ quarter: '2026Q2' }).quarter).toBe('2026Q2');
    expect(TickerPivotQueryOptionsSchema.safeParse({ quarter: '2026Q9' }).success).toBe(false);

    expect(CampaignsQueryOptionsSchema.parse({ issuer: '0000320193' }).issuer).toBe('0000320193');
    expect(CampaignsQueryOptionsSchema.safeParse({ issuer: 'AAPL' }).success).toBe(false);
    expect(ClustersQueryOptionsSchema.parse({ issuer: '0000320193' }).issuer).toBe('0000320193');
    expect(ClustersQueryOptionsSchema.safeParse({ issuer: '0000000000' }).success).toBe(false);
  });

  it('defines 13F not-found bodies', () => {
    expect(
      OverlapNotFoundResponseSchema.safeParse({ error: 'overlap_edge_not_found', edgeId: 'x', message: 'nope' }).success,
    ).toBe(true);
    expect(
      ManagerNotFoundResponseSchema.safeParse({ error: 'manager_not_found', managerCik: '0001517137', message: 'nope' })
        .success,
    ).toBe(true);
    expect(
      TickerNotFoundResponseSchema.safeParse({ error: 'ticker_not_found', issuerCik: '0000320193', message: 'nope' })
        .success,
    ).toBe(true);
    expect(TickerNotFoundResponseSchema.safeParse({ error: 'manager_not_found', issuerCik: 'x', message: '' }).success).toBe(
      false,
    );
  });
});
