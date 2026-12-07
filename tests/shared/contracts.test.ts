import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ApiEnvelopeSchema,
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

  it('strips provider API keys and disables tracing', () => {
    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'LLAMA_CLOUD_API_KEY', 'LANGSMITH_API_KEY', 'OPENFIGI_API_KEY', 'ACTIVIST_ENABLE_LANGSMITH']) {
      expect(process.env[key]).toBeUndefined();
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
