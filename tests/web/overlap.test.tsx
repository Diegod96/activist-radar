// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiEnvelope,
  CampaignSummary,
  CampaignsListData,
  ClustersListData,
  Form13fFilingAudit,
  Form13fManagerSummary,
  Form13fOverlapEdgeSummary,
  Form13fPosition,
  Form13fSharedHolding,
  Form4ClusterSummary,
  ManagerHoldingsDetail,
  OverlapEdgeDetail,
  OverlapListData,
  ReleaseConflictResponse,
  TickerPivotData,
} from '../../src/shared/contracts.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import {
  formatBps,
  formatConviction,
  formatDeltaStatusLabel,
  formatPortfolioStatusLabel,
  formatQuarterLabel,
  formatSecurityType,
  formatSignedPercent,
} from '../../src/web/format.ts';
import { buildOverlapElements } from '../../src/web/overlap-graph.tsx';
import { buildReturnToPath, parseReturnTo } from '../../src/web/pivot-bar.tsx';
import { validateWorkspaceSearch } from '../../src/web/state.ts';
import { health } from './helpers.ts';
const graphRenderer = vi.hoisted(() => vi.fn());
vi.mock('cytoscape', () => ({ default: graphRenderer }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BUILT_AT = '2026-12-06T14:05:00.000Z';
const EDGAR = 'https://www.sec.gov/Archives/edgar/data';

const ELLIOTT = '0001791786';
const STARBOARD = '0001517137';
const SABA = '0000828119';
const ICAHN = '0000921669';

const ISSUER = { KVUE: '0001944048', LUV: '0000092380', VRTX: '0000875320', ACMI: '0001900001', SPY: '0000884394' };
/** Raw CUSIPs from the ETL fixture; none may ever reach the page. */
const RAW_CUSIPS = ['49177J102', '844741108', '19000A101', '78462F103', '92532F100'];

const EDGE_ES = `2026Q3:${ELLIOTT}:${STARBOARD}`;
const EDGE_SS = `2026Q3:${SABA}:${STARBOARD}`;
const EDGE_SE = `2026Q3:${SABA}:${ELLIOTT}`;
const EDGE_Q2 = `2026Q2:${ELLIOTT}:${STARBOARD}`;

const NAMES: Record<string, string> = {
  [ELLIOTT]: 'Elliott Investment Management L.P.',
  [STARBOARD]: 'Starboard Value LP',
  [SABA]: 'Saba Capital Management, L.P.',
  [ICAHN]: 'Carl C. Icahn',
};

const DENOMINATOR: Record<string, number> = { [ELLIOTT]: 1_965_000_000, [STARBOARD]: 900_000_000, [SABA]: 410_000_000 };
const POSITIONS_N: Record<string, number> = { [ELLIOTT]: 6, [STARBOARD]: 5, [SABA]: 4 };

const ICAHN_REASON = 'Part of this filing was omitted under confidential treatment, so the reported portfolio is incomplete.';

function managerSummary(cik: string, quarter = '2026Q3', overrides: Partial<Form13fManagerSummary> = {}): Form13fManagerSummary {
  return {
    managerCik: cik,
    managerName: NAMES[cik]!,
    periodOfReport: quarter === '2026Q3' ? '2026-09-30' : '2026-06-30',
    quarterLabel: quarter,
    status: 'verified',
    coverageStatus: 'full_eligible',
    sequenceStatus: 'verified',
    reportedNonOptionShareValue: DENOMINATOR[cik] ?? null,
    positionCountN: POSITIONS_N[cik] ?? null,
    mappedPositionCount: POSITIONS_N[cik] ?? 0,
    unmappedWeightPct: 0,
    latestAcceptanceTime: '2026-11-13T21:05:12.000Z',
    latestSourceUrl: `${EDGAR}/${Number(cik)}/000${cik}26000011/`,
    priorQuarterLabel: quarter === '2026Q3' ? '2026Q2' : null,
    priorStatus: quarter === '2026Q3' ? 'verified' : null,
    withheldReason: null,
    ...overrides,
  };
}

const ICAHN_SUMMARY = managerSummary(ICAHN, '2026Q3', {
  status: 'withheld_coverage',
  coverageStatus: 'partial_confidential_omitted',
  reportedNonOptionShareValue: null,
  positionCountN: null,
  mappedPositionCount: 3,
  unmappedWeightPct: null,
  withheldReason: ICAHN_REASON,
});

function holding(
  ticker: keyof typeof ISSUER,
  issuerName: string,
  aWeight: number,
  bWeight: number,
  overrides: Partial<Form13fSharedHolding> = {},
): Form13fSharedHolding {
  return {
    securityId: ticker === 'ACMI' ? 'unresolved:7f3a9c2e' : `figi:BBG00${ticker}0001`,
    issuerCik: ISSUER[ticker],
    ticker,
    issuerName,
    securityType: ticker === 'SPY' ? 'etf' : 'common_stock',
    managerAWeightPct: aWeight,
    managerBWeightPct: bWeight,
    minWeightPct: Math.min(aWeight, bWeight),
    managerAConvictionScore: 50.33694,
    managerBConvictionScore: 31.2,
    managerADeltaStatus: 'held',
    managerAShareDeltaPct: 20,
    managerAWeightDeltaBps: 1000,
    managerBDeltaStatus: 'held',
    managerBShareDeltaPct: -10,
    managerBWeightDeltaBps: -250,
    ...overrides,
  };
}

const KVUE_ES = holding('KVUE', 'Kenvue Inc', 40.71, 22.5, {
  managerBDeltaStatus: 'new_position',
  managerBShareDeltaPct: null,
  managerBWeightDeltaBps: 2250,
});
const LUV_ES = holding('LUV', 'Southwest Airlines Co', 24.43, 12.0);
const VRTX_ES = holding('VRTX', 'Vertex Pharmaceuticals Inc', 9.0, 4.5);
const ACMI_ES = holding('ACMI', 'Acme Industrial Corp', 3.5, 2.75, {
  managerADeltaStatus: 'withheld_weak_split_consensus',
  managerAShareDeltaPct: null,
  managerAWeightDeltaBps: 125,
});
const SPY_ES = holding('SPY', 'SPDR S&P 500 ETF Trust', 2.0, 1.25);

function edge(
  edgeId: string,
  a: string,
  b: string,
  overlapPct: number,
  sharedHoldings: Form13fSharedHolding[],
  quarter = '2026Q3',
): Form13fOverlapEdgeSummary {
  return {
    edgeId,
    periodOfReport: quarter === '2026Q3' ? '2026-09-30' : '2026-06-30',
    quarterLabel: quarter,
    managerACik: a,
    managerAName: NAMES[a]!,
    managerBCik: b,
    managerBName: NAMES[b]!,
    overlapPct,
    sharedHoldingCount: sharedHoldings.length,
    sharedHoldings,
    managerADenominatorUsd: DENOMINATOR[a]!,
    managerBDenominatorUsd: DENOMINATOR[b]!,
    managerAPositionCountN: POSITIONS_N[a]!,
    managerBPositionCountN: POSITIONS_N[b]!,
    managerASourceUrl: `${EDGAR}/${Number(a)}/000${a}26000011/`,
    managerBSourceUrl: `${EDGAR}/${Number(b)}/000${b}26000011/`,
  };
}

const ES = edge(EDGE_ES, ELLIOTT, STARBOARD, 42.5, [KVUE_ES, LUV_ES, VRTX_ES, ACMI_ES, SPY_ES]);
/** Common Stock Only: SPY drops out and overlap shrinks, while denominators and N stay pinned. */
const ES_COMMON = { ...edge(EDGE_ES, ELLIOTT, STARBOARD, 41.25, [KVUE_ES, LUV_ES, VRTX_ES, ACMI_ES]) };
const SS = edge(EDGE_SS, SABA, STARBOARD, 35, [
  holding('KVUE', 'Kenvue Inc', 30, 22.5),
  holding('ACMI', 'Acme Industrial Corp', 5, 2.75),
]);
const SE = edge(EDGE_SE, SABA, ELLIOTT, 30, [
  holding('KVUE', 'Kenvue Inc', 30, 40.71),
  holding('LUV', 'Southwest Airlines Co', 10, 24.43),
  holding('ACMI', 'Acme Industrial Corp', 5, 3.5),
]);
const Q2 = edge(EDGE_Q2, ELLIOTT, STARBOARD, 37.5, [holding('KVUE', 'Kenvue Inc', 35, 20), holding('LUV', 'Southwest Airlines Co', 20, 15)], '2026Q2');

function overlapList(releaseId: string, url: URL): ApiEnvelope<OverlapListData> {
  const quarter = url.searchParams.get('quarter') ?? '2026Q3';
  const commonStockOnly = url.searchParams.get('commonStockOnly') === 'true';
  const issuer = url.searchParams.get('issuer');
  const q = url.searchParams.get('q')?.toLowerCase();
  const all = quarter === '2026Q2' ? [Q2] : commonStockOnly ? [ES_COMMON, SS, SE] : [ES, SS, SE];
  const edges = all.filter(
    (item) =>
      (!issuer || item.sharedHoldings.some((h) => h.issuerCik === issuer)) &&
      (!q ||
        [item.managerAName, item.managerBName, ...item.sharedHoldings.map((h) => `${h.ticker} ${h.issuerName}`)]
          .join(' ')
          .toLowerCase()
          .includes(q)),
  );
  const managers =
    quarter === '2026Q2'
      ? [managerSummary(ELLIOTT, '2026Q2'), managerSummary(STARBOARD, '2026Q2')]
      : [managerSummary(ELLIOTT), managerSummary(STARBOARD), managerSummary(SABA), ICAHN_SUMMARY];
  const verified = managers.filter((m) => m.status === 'verified').length;
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      quarter,
      availableQuarters: ['2026Q3', '2026Q2'],
      commonStockOnly,
      summary: {
        verifiedManagers: verified,
        withheldManagers: managers.length - verified,
        overlapPairs: edges.length,
        maxOverlapPct: edges.length ? Math.max(...edges.map((e) => e.overlapPct)) : null,
        uniqueSharedSecurities: new Set(edges.flatMap((e) => e.sharedHoldings.map((h) => h.securityId))).size,
      },
      edges,
      managers,
    },
  };
}

function filing(cik: string, overrides: Partial<Form13fFilingAudit> = {}): Form13fFilingAudit {
  return {
    accessionNumber: `${cik}-26-000011`,
    formType: '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    amendmentNo: null,
    amendmentType: null,
    isConfidentialOmitted: 'N',
    edgarAcceptanceTime: '2026-11-13T21:05:12.000Z',
    timestampPrecision: 'acceptance_datetime',
    unitStatus: 'verified_anchored_1x',
    unitMultiplier: 1,
    denominatorStatus: 'reconciled',
    tableEntryTotal: 6,
    tableValueTotal: 1_965_000_000,
    rowCount: 6,
    contributing: true,
    sourceUrl: `${EDGAR}/${Number(cik)}/000${cik}26000011/`,
    ...overrides,
  };
}

function edgeDetail(commonStockOnly: boolean): OverlapEdgeDetail {
  return {
    edge: commonStockOnly ? ES_COMMON : ES,
    managerA: managerSummary(ELLIOTT),
    managerB: managerSummary(STARBOARD),
    managerAFilings: [
      filing(ELLIOTT, { accessionNumber: `${ELLIOTT}-26-000009`, contributing: false }),
      filing(ELLIOTT, { formType: '13F-HR/A', amendmentNo: 1, amendmentType: 'RESTATEMENT' }),
    ],
    managerBFilings: [filing(STARBOARD, { unitStatus: 'verified_anchored_1000x', unitMultiplier: 1000 })],
    comparisonPriorQuarter: '2026Q2',
  };
}

function position(
  ticker: keyof typeof ISSUER | 'BLDR',
  issuerName: string,
  overrides: Partial<Form13fPosition> = {},
): Form13fPosition {
  return {
    positionKey: `pos-${ticker}`,
    securityId: ticker === 'ACMI' ? 'unresolved:7f3a9c2e' : `figi:BBG00${ticker}0001`,
    mapped: true,
    issuerCik: ticker === 'BLDR' ? '0001316835' : ISSUER[ticker],
    ticker,
    issuerName,
    securityType: ticker === 'SPY' ? 'etf' : 'common_stock',
    shares: 40_000_000,
    normalizedValueUsd: 800_000_000,
    weightPct: 40.71,
    pinnedDenominatorUsd: DENOMINATOR[ELLIOTT]!,
    pinnedPositionCountN: POSITIONS_N[ELLIOTT]!,
    convictionScoreRaw: 50.33694,
    convictionRank: 1,
    deltaStatus: 'held',
    shareDeltaPct: 20,
    weightDeltaBps: 1000,
    splitFactorApplied: null,
    comparisonPriorQuarter: '2026Q2',
    latestSourceUrl: `${EDGAR}/1791786/000179178626000011/`,
    ...overrides,
  };
}

const ELLIOTT_HOLDINGS: ManagerHoldingsDetail = {
  manager: managerSummary(ELLIOTT),
  commonStockOnly: false,
  positions: [
    position('KVUE', 'Kenvue Inc'),
    position('BLDR', 'Builders FirstSource Inc', {
      convictionRank: 2,
      weightPct: 15,
      convictionScoreRaw: 22.1,
      shareDeltaPct: 5,
      weightDeltaBps: 250,
      splitFactorApplied: 2,
    }),
    position('LUV', 'Southwest Airlines Co', {
      convictionRank: 3,
      weightPct: 24.43,
      convictionScoreRaw: 18,
      deltaStatus: 'new_position',
      shareDeltaPct: null,
      weightDeltaBps: 2443,
    }),
    position('VRTX', 'Vertex Pharmaceuticals Inc', {
      convictionRank: null,
      shares: 0,
      normalizedValueUsd: 0,
      weightPct: 0,
      convictionScoreRaw: 0,
      deltaStatus: 'exited',
      shareDeltaPct: -100,
      weightDeltaBps: -5000,
    }),
  ],
  filings: [filing(ELLIOTT)],
};

const ICAHN_HOLDINGS: ManagerHoldingsDetail = {
  manager: ICAHN_SUMMARY,
  commonStockOnly: false,
  positions: [
    position('ACMI', 'Acme Industrial Corp', {
      weightPct: null,
      pinnedDenominatorUsd: null,
      pinnedPositionCountN: null,
      convictionScoreRaw: null,
      convictionRank: null,
      deltaStatus: 'withheld_missing_or_partial_prior',
      shareDeltaPct: null,
      weightDeltaBps: null,
    }),
  ],
  filings: [filing(ICAHN, { isConfidentialOmitted: 'Y' })],
};

const KVUE_CLUSTER: Form4ClusterSummary = {
  clusterId: `${ISSUER.KVUE}:14d:2026-11-14`,
  issuerCik: ISSUER.KVUE,
  ticker: 'KVUE',
  issuerName: 'Kenvue Inc',
  window: '14d',
  windowStartDate: '2026-11-01',
  windowEndDate: '2026-11-14',
  asOfAcceptanceTime: '2026-11-14T21:30:00.000Z',
  status: 'verified',
  distinctOfficerCount: 2,
  totalPurchaseCount: 2,
  totalShares: 10_000,
  totalUsd: 200_000,
  officerTitles: ['Chief Executive Officer'],
  footnoteVerifiedOpenMarket: false,
  openMarketVerifiedCount: 0,
  withheldTradeCount: 0,
  withheldReasons: [],
  amendmentReconciledCount: 0,
  latestFilingDate: '2026-11-13',
  latestAcceptanceTime: '2026-11-13T20:00:00.000Z',
  latestEdgarUrl: `${EDGAR}/1944048/000194404826000050/`,
};

const OTHER_CLUSTER: Form4ClusterSummary = {
  ...KVUE_CLUSTER,
  clusterId: '0000320193:14d:2026-11-14',
  issuerCik: '0000320193',
  ticker: 'ACME',
  issuerName: 'Acme Corp',
};

const KVUE_CAMPAIGN: CampaignSummary = {
  campaignKey: `${ISSUER.KVUE}:elliott`,
  issuerCik: ISSUER.KVUE,
  ticker: 'KVUE',
  issuerName: 'Kenvue Inc',
  leadReportingGroupKey: 'elliott',
  leadActivistName: 'Elliott Investment Management L.P.',
  latestFormType: 'SCHEDULE 13D',
  latestAmendmentNo: 0,
  latestFilingDate: '2026-11-30',
  latestAcceptanceTime: '2026-11-30T21:02:00.000Z',
  filingCount: 1,
  exhibitCount: 0,
  has13gSwitch: false,
  preXmlLegacyBase: false,
  uncertaintyState: 'certain',
  extractionScope: 'full_current_state',
  exhibitWarnings: [],
  latestEdgarUrl: `${EDGAR}/1944048/000179178626000300/`,
  extractionStatus: 'pending_extraction',
  catalystCount: 0,
};

const OTHER_CAMPAIGN: CampaignSummary = {
  ...KVUE_CAMPAIGN,
  campaignKey: '0000320193:elm',
  issuerCik: '0000320193',
  ticker: 'ACME',
  issuerName: 'Acme Corp',
  leadActivistName: 'Elm Partners',
};

const KVUE_PIVOT: TickerPivotData = {
  issuerCik: ISSUER.KVUE,
  issuerName: 'Kenvue Inc',
  ticker: 'KVUE',
  f13Holders: [ELLIOTT, STARBOARD, SABA].map((cik) => ({
    managerCik: cik,
    managerName: NAMES[cik]!,
    periodOfReport: '2026-09-30',
    quarterLabel: '2026Q3',
    status: 'verified' as const,
    weightPct: 30,
    convictionScoreRaw: 40,
    deltaStatus: 'held' as const,
    shareDeltaPct: 10,
    weightDeltaBps: 100,
    comparisonPriorQuarter: '2026Q2',
    latestSourceUrl: `${EDGAR}/${Number(cik)}/000${cik}26000011/`,
  })),
  form4Clusters: [KVUE_CLUSTER],
  campaigns13d: [KVUE_CAMPAIGN],
};

function clustersList(releaseId: string, clusters: Form4ClusterSummary[]): ApiEnvelope<ClustersListData> {
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      window: '14d',
      summary: {
        totalClusters: clusters.length,
        verifiedClusters: clusters.length,
        withheldClusters: 0,
        totalOfficers: clusters.reduce((t, c) => t + c.distinctOfficerCount, 0),
        totalUsd: clusters.reduce((t, c) => t + c.totalUsd, 0),
        openMarketVerifiedClusters: 0,
      },
      availableTitles: ['Chief Executive Officer'],
      clusters,
    },
  };
}

function campaignsList(releaseId: string, campaigns: CampaignSummary[]): ApiEnvelope<CampaignsListData> {
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      summary: {
        totalCampaigns: campaigns.length,
        certainCount: campaigns.length,
        uncertainCount: 0,
        preXmlLegacyCount: 0,
        withExhibitWarningsCount: 0,
        switchFrom13gCount: 0,
      },
      campaigns,
    },
  };
}

const NO_RELEASE = { error: 'no_release_published', message: 'No release has been published yet.' } as const;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

type Handler = (url: URL) => Response | Promise<Response>;

function defaultHandlers(): Record<string, Handler> {
  return {
    overlap: (url) => json(overlapList(url.searchParams.get('releaseId') ?? 'rel-a', url)),
    edge: (url) => {
      const id = decodeURIComponent(url.pathname.slice('/api/overlap/edges/'.length));
      if (id !== EDGE_ES) return json({ error: 'overlap_edge_not_found', edgeId: id, message: 'Not found.' }, 404);
      const releaseId = url.searchParams.get('releaseId') ?? 'rel-a';
      return json({ releaseId, builtAt: BUILT_AT, data: edgeDetail(url.searchParams.get('commonStockOnly') === 'true') });
    },
    manager: (url) => {
      const cik = decodeURIComponent(url.pathname.slice('/api/overlap/managers/'.length));
      const data = cik === ELLIOTT ? ELLIOTT_HOLDINGS : cik === ICAHN ? ICAHN_HOLDINGS : null;
      if (!data) return json({ error: 'manager_not_found', managerCik: cik, message: 'Not found.' }, 404);
      return json({ releaseId: url.searchParams.get('releaseId') ?? 'rel-a', builtAt: BUILT_AT, data });
    },
    pivot: (url) => {
      const cik = decodeURIComponent(url.pathname.split('/')[3]!);
      if (cik !== ISSUER.KVUE) return json({ error: 'ticker_not_found', issuerCik: cik, message: 'Not found.' }, 404);
      return json({ releaseId: url.searchParams.get('releaseId') ?? 'rel-a', builtAt: BUILT_AT, data: KVUE_PIVOT });
    },
    clusters: (url) => {
      const issuer = url.searchParams.get('issuer');
      const rows = [KVUE_CLUSTER, OTHER_CLUSTER].filter((c) => !issuer || c.issuerCik === issuer);
      return json(clustersList(url.searchParams.get('releaseId') ?? 'rel-a', rows));
    },
    campaigns: (url) => {
      const issuer = url.searchParams.get('issuer');
      const rows = [KVUE_CAMPAIGN, OTHER_CAMPAIGN].filter((c) => !issuer || c.issuerCik === issuer);
      return json(campaignsList(url.searchParams.get('releaseId') ?? 'rel-a', rows));
    },
    current: () => json(health('rel-a')),
  };
}

function stubApi(overrides: Partial<ReturnType<typeof defaultHandlers>> = {}) {
  const handlers = { ...defaultHandlers(), ...overrides };
  const calls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
      calls.push(url);
      const path = url.pathname;
      if (path === '/api/overlap') return handlers.overlap!(url);
      if (path.startsWith('/api/overlap/edges/')) return handlers.edge!(url);
      if (path.startsWith('/api/overlap/managers/')) return handlers.manager!(url);
      if (/^\/api\/tickers\/[^/]+\/pivot$/.test(path)) return handlers.pivot!(url);
      if (path === '/api/clusters') return handlers.clusters!(url);
      if (path === '/api/campaigns') return handlers.campaigns!(url);
      if (path === '/api/health') return handlers.current!(url);
      return json({ error: 'not_found' }, 404);
    }),
  );
  const by = (test: (path: string) => boolean) => () => calls.filter((url) => test(url.pathname));
  return {
    overlapCalls: by((p) => p === '/api/overlap'),
    edgeCalls: by((p) => p.startsWith('/api/overlap/edges/')),
    managerCalls: by((p) => p.startsWith('/api/overlap/managers/')),
    pivotCalls: by((p) => p.startsWith('/api/tickers/')),
    clusterCalls: by((p) => p === '/api/clusters'),
    campaignCalls: by((p) => p === '/api/campaigns'),
  };
}

function renderApp(path = '/overlap') {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const appDefaults = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...appDefaults, retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

async function rows(): Promise<HTMLElement[]> {
  return screen.findAllByTestId('overlap-row');
}

function rowIds(): string[] {
  return screen.getAllByTestId('overlap-row').map((row) => row.dataset.edgeId!);
}

function rowFor(edgeId: string): HTMLElement {
  return screen.getAllByTestId('overlap-row').find((row) => row.dataset.edgeId === edgeId)!;
}

async function openEdge(): Promise<HTMLElement> {
  await rows();
  fireEvent.click(rowFor(EDGE_ES));
  return waitFor(() => {
    const drawer = screen.getByTestId('edge-audit-drawer');
    within(drawer).getByTestId('edge-overlap-pct');
    return drawer;
  });
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('13F formatting and search state', () => {
  it('formats quarters, signed deltas, conviction, security types and statuses for analysts', () => {
    expect(formatQuarterLabel('2026Q3')).toBe('2026 Q3');
    expect(formatQuarterLabel(null)).toBe('—');
    expect(formatSignedPercent(20)).toBe('+20.0%');
    expect(formatSignedPercent(-100)).toBe('-100.0%');
    expect(formatSignedPercent(null)).toBe('—');
    expect(formatBps(1000)).toBe('+1,000.0 bps');
    expect(formatBps(-5000)).toBe('-5,000.0 bps');
    expect(formatBps(null)).toBe('—');
    expect(formatConviction(50.33694)).toBe('50.34');
    expect(formatConviction(null)).toBe('Withheld');
    expect(formatSecurityType('closed_end_fund')).toBe('Closed-End Fund');
    expect(formatSecurityType('etf')).toBe('ETF');
    expect(formatPortfolioStatusLabel('verified')).toBe('Verified');
    expect(formatPortfolioStatusLabel('withheld_high_unmapped_weight')).toMatch(/^Withheld — [a-z ]+$/);
    expect(formatDeltaStatusLabel('withheld_weak_split_consensus')).toBe('Withheld (split consensus)');
    expect(formatDeltaStatusLabel('new_position')).toBe('New position');
  });

  it('validates 13F search params and only accepts internal returnTo paths', () => {
    const parsed = validateWorkspaceSearch({
      quarter: '2026Q3',
      commonStockOnly: 'true',
      edge: EDGE_ES,
      manager: ELLIOTT,
      issuer: ISSUER.KVUE,
      returnTo: '/overlap?quarter=2026Q3',
    });
    expect(parsed).toMatchObject({
      quarter: '2026Q3',
      commonStockOnly: true,
      edge: EDGE_ES,
      manager: ELLIOTT,
      issuer: ISSUER.KVUE,
      returnTo: '/overlap?quarter=2026Q3',
    });
    expect(validateWorkspaceSearch({ commonStockOnly: false }).commonStockOnly).toBe(false);
    expect(validateWorkspaceSearch({ quarter: '2026-09', manager: '1791786', issuer: 1944048 })).toMatchObject({
      quarter: undefined,
      manager: undefined,
      issuer: undefined,
    });
    for (const bad of ['//evil.example', 'https://evil.example/overlap', '/\\evil.example', 'overlap', '/ov erlap', 'javascript:alert(1)']) {
      expect(validateWorkspaceSearch({ returnTo: bad }).returnTo).toBeUndefined();
    }
    expect(parseReturnTo('/admin')).toBeNull();
  });

  it('round-trips returnTo paths with the analyst filters and without nesting', () => {
    const path = buildReturnToPath('/overlap', {
      quarter: '2026Q2',
      commonStockOnly: true,
      edge: EDGE_Q2,
      releaseId: 'rel-a',
      returnTo: '/clusters',
    });
    expect(path.startsWith('/overlap?')).toBe(true);
    expect(path).not.toContain('returnTo');
    expect(parseReturnTo(path)).toEqual({
      to: '/overlap',
      search: expect.objectContaining({ quarter: '2026Q2', commonStockOnly: true, edge: EDGE_Q2, releaseId: 'rel-a' }),
    });
  });

  it('builds one graph edge per table edge and one node per paired manager', () => {
    const managers = [managerSummary(ELLIOTT), managerSummary(STARBOARD), managerSummary(SABA), ICAHN_SUMMARY];
    const { nodes, links } = buildOverlapElements([ES, SS, SE], managers);
    expect(links.map((link) => link.id)).toEqual([EDGE_ES, EDGE_SS, EDGE_SE]);
    expect(links[0]).toMatchObject({ source: ELLIOTT, target: STARBOARD, label: '42.5%', weight: 42.5 });
    expect(nodes.map((node) => node.id)).toEqual([SABA, STARBOARD, ELLIOTT].sort());
    expect(nodes.find((node) => node.id === ELLIOTT)).toMatchObject({ label: 'Elliott', verified: true, positionCountN: 6 });
    expect(nodes.some((node) => node.id === ICAHN)).toBe(false);

    // S2 regression: when managers is filtered (e.g. by q), paired verified managers still get N and denominator from edges.
    const filtered = buildOverlapElements([ES], [managerSummary(ELLIOTT)]);
    expect(filtered.nodes.find((node) => node.id === STARBOARD)).toMatchObject({
      label: 'Starboard Value',
      verified: true,
      positionCountN: ES.managerBPositionCountN,
      reportedNonOptionShareValue: ES.managerBDenominatorUsd,
    });
  });
});

// ---------------------------------------------------------------------------
// /overlap
// ---------------------------------------------------------------------------

describe('/overlap ranked table', () => {
  it('renders the KPI strip and the ranked table sorted by overlap, with the graph showing the same edges', async () => {
    stubApi();
    renderApp();

    expect(await rows()).toHaveLength(3);
    expect(screen.getByRole('heading', { level: 1, name: '13F Manager Overlap' })).toBeTruthy();
    expect(rowIds()).toEqual([EDGE_ES, EDGE_SS, EDGE_SE]);
    expect(within(rowFor(EDGE_ES)).getByText('42.5%')).toBeTruthy();

    const kpis = screen.getByLabelText('Overlap summary');
    expect(kpis.textContent).toContain('Verified managers3');
    expect(kpis.textContent).toContain('Withheld managers1');
    expect(kpis.textContent).toContain('Overlap pairs3');
    expect(kpis.textContent).toContain('Peak pair overlap42.5%');
    expect(kpis.textContent).toContain('Shared securities5');

    const denominators = within(rowFor(EDGE_ES)).getByText('$1,965,000,000').closest('dl')!;
    expect(denominators.textContent).toContain('N=6');
    expect(denominators.textContent).toContain('$900,000,000');
    expect(denominators.textContent).toContain('N=5');

    const sources = within(rowFor(EDGE_ES)).getAllByRole('link');
    expect(sources.map((link) => link.getAttribute('href'))).toEqual([ES.managerASourceUrl, ES.managerBSourceUrl]);
    for (const link of sources) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }

    const graph = await screen.findByTestId('overlap-graph');
    expect(graph.dataset.edgeCount).toBe(String(rowIds().length));
    expect(graph.dataset.edgeIds!.split(',').sort()).toEqual([...rowIds()].sort());
    expect(graph.dataset.nodeCount).toBe('3');
    expect(await screen.findByTestId('overlap-graph-fallback')).toBeTruthy();
    expect(graph.dataset.renderer).toBe('list');
    expect(screen.getByRole('button', { name: 'Hide Overlap Graph' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Hide Overlap Graph' }));
    expect(screen.queryByTestId('overlap-graph')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show Overlap Graph' }));
    expect(await screen.findByTestId('overlap-graph')).toBeTruthy();
  });

  it('sorts with TanStack Table by manager pair and by overlap', async () => {
    stubApi();
    renderApp();
    await rows();

    const pairHeader = screen.getByRole('button', { name: /Manager Pair/ }).closest('th')!;
    const overlapHeader = screen.getByRole('button', { name: /^Overlap/ }).closest('th')!;
    expect(overlapHeader.getAttribute('aria-sort')).toBe('descending');

    fireEvent.click(within(pairHeader).getByRole('button'));
    expect(pairHeader.getAttribute('aria-sort')).toBe('ascending');
    expect(rowIds()).toEqual([EDGE_ES, EDGE_SE, EDGE_SS]);

    fireEvent.click(within(overlapHeader).getByRole('button'));
    expect(overlapHeader.getAttribute('aria-sort')).toBe('descending');
    expect(pairHeader.getAttribute('aria-sort')).toBe('none');
    expect(rowIds()).toEqual([EDGE_ES, EDGE_SS, EDGE_SE]);

    fireEvent.click(within(overlapHeader).getByRole('button'));
    expect(overlapHeader.getAttribute('aria-sort')).toBe('ascending');
    expect(rowIds()).toEqual([EDGE_SE, EDGE_SS, EDGE_ES]);
  });

  it('shows two shared holdings with an explicit "2 of N" toggle that expands without opening the drawer', async () => {
    stubApi();
    const { router } = renderApp();
    await rows();

    const cell = within(rowFor(EDGE_ES)).getByTestId('shared-holdings');
    expect(within(cell).getAllByTestId('shared-holding-chip').map((chip) => chip.textContent)).toEqual([
      'KVUE22.5%',
      'LUV12.0%',
    ]);
    expect(within(cell).getByTestId('shared-holdings-count').textContent).toBe('2 of 5');

    fireEvent.click(within(cell).getByRole('button', { name: 'Show all 5' }));
    expect(within(cell).getAllByTestId('shared-holding-chip').map((chip) => chip.querySelector('.holding-chip__ticker')!.textContent)).toEqual([
      'KVUE',
      'LUV',
      'VRTX',
      'ACMI',
      'SPY',
    ]);
    expect(screen.queryByTestId('edge-audit-drawer')).toBeNull();
    expect(router.state.location.search.edge).toBeUndefined();

    fireEvent.click(within(cell).getByRole('button', { name: 'Collapse' }));
    expect(within(cell).getAllByTestId('shared-holding-chip')).toHaveLength(2);

    // A pair with only two shared holdings needs no toggle.
    expect(within(rowFor(EDGE_SS)).queryByTestId('shared-holdings-toggle')).toBeNull();
  });

  it('Common Stock Only filters SPY and updates overlap while pinned denominators stay identical', async () => {
    const api = stubApi();
    const { router } = renderApp();
    await rows();
    expect(within(rowFor(EDGE_ES)).getByText('42.5%')).toBeTruthy();

    const toggle = screen.getByRole('switch', { name: 'Common Stock Only' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);

    await waitFor(() => expect(within(rowFor(EDGE_ES)).getByText('41.25%')).toBeTruthy());
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(api.overlapCalls().at(-1)!.searchParams.get('commonStockOnly')).toBe('true');
    expect(router.state.location.search.commonStockOnly).toBe(true);
    expect(screen.getByTestId('common-stock-caption').textContent).toBe(
      'Shared holdings & overlap filtered to common stock; portfolio denominators and conviction scores remain pinned to all non-option share positions.',
    );

    const cell = within(rowFor(EDGE_ES)).getByTestId('shared-holdings');
    expect(within(cell).getByTestId('shared-holdings-count').textContent).toBe('2 of 4');
    fireEvent.click(within(cell).getByRole('button', { name: 'Show all 4' }));
    expect(cell.textContent).not.toContain('SPY');
    const denominators = within(rowFor(EDGE_ES)).getByText('$1,965,000,000').closest('dl')!;
    expect(denominators.textContent).toContain('N=6');
    expect(denominators.textContent).toContain('$900,000,000');
    expect(denominators.textContent).toContain('N=5');

    const drawer = await openEdge();
    await waitFor(() => expect(api.edgeCalls().at(-1)!.searchParams.get('commonStockOnly')).toBe('true'));
    expect(within(drawer).getAllByTestId('edge-holding-row').map((row) => row.dataset.ticker)).toEqual(['KVUE', 'LUV', 'VRTX', 'ACMI']);
    // Conviction is pinned to the full portfolio, so it is unchanged by the filter.
    expect(within(drawer).getAllByText('50.34').length).toBeGreaterThan(0);

    fireEvent.click(toggle);
    await waitFor(() => expect(within(rowFor(EDGE_ES)).getByText('42.5%')).toBeTruthy());
    expect(screen.queryByTestId('common-stock-caption')).toBeNull();
  });

  it('switches quarters from 2026 Q3 to 2026 Q2', async () => {
    const api = stubApi();
    const { router } = renderApp();
    await rows();

    const select = screen.getByRole('combobox', { name: 'Quarter' }) as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['2026 Q3', '2026 Q2']);
    expect(select.value).toBe('2026Q3');

    fireEvent.change(select, { target: { value: '2026Q2' } });
    await waitFor(() => expect(rowIds()).toEqual([EDGE_Q2]));
    expect(api.overlapCalls().at(-1)!.searchParams.get('quarter')).toBe('2026Q2');
    expect(router.state.location.search.quarter).toBe('2026Q2');
    expect(screen.getByText(/1 manager pair shown · 2026 Q2/)).toBeTruthy();
  });

  it('lists withheld managers with their reason and never shows 0* in place of a withheld value', async () => {
    stubApi();
    renderApp();
    await rows();

    const roster = screen.getByTestId('manager-roster');
    const cards = within(roster).getAllByTestId('manager-card');
    expect(cards).toHaveLength(4);
    const icahn = cards.find((card) => card.dataset.managerCik === ICAHN)!;
    expect(icahn.textContent).toContain('Carl C. Icahn');
    expect(within(icahn).getByTestId('badge-portfolio-status').textContent).toBe('Withheld — incomplete filing coverage');
    expect(within(icahn).getByTestId('manager-withheld-reason').textContent).toBe(ICAHN_REASON);
    expect(within(icahn).getAllByText('Withheld')).toHaveLength(3);
    const elliott = cards.find((card) => card.dataset.managerCik === ELLIOTT)!;
    expect(within(elliott).getByTestId('badge-portfolio-status').textContent).toBe('Verified');
    expect(elliott.textContent).toContain('$1,965,000,000');

    const trigger = within(icahn).getByRole('button', { name: 'Carl C. Icahn' });
    expect(within(icahn).getByRole('link').closest('button, [role="button"]')).toBeNull();
    fireEvent.click(trigger);
    const drawer = await screen.findByTestId('manager-holdings-drawer');
    await waitFor(() => within(drawer).getByRole('heading', { name: 'Carl C. Icahn' }));
    expect(within(drawer).getByTestId('withheld-callout').textContent).toContain(ICAHN_REASON);
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('Pinned denominatorWithheld');
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('Positions (N)Withheld');
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('Changes comparedNo prior quarter');
    const acmi = within(drawer).getByTestId('position-row');
    expect(within(acmi).getAllByText('Withheld')).toHaveLength(2);
    expect(within(acmi).getByText('Withheld (prior quarter)')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/0\*/);
  });
});

describe('/overlap audit drawers', () => {
  it('opens the edge audit drawer from a row with distinct % and bps deltas and filing audits', async () => {
    const api = stubApi();
    const { router } = renderApp('/overlap?quarter=2026Q3');
    const drawer = await openEdge();

    expect(router.state.location.search).toMatchObject({ edge: EDGE_ES, quarter: '2026Q3' });
    expect(router.state.location.search.manager).toBeUndefined();
    expect(api.edgeCalls().at(-1)!.pathname).toBe(`/api/overlap/edges/${encodeURIComponent(EDGE_ES)}`);
    expect(api.edgeCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');

    expect(within(drawer).getByRole('heading', { name: 'Elliott Investment Management L.P. ↔ Starboard Value LP' })).toBeTruthy();
    expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('42.5%');
    expect(within(drawer).getByTestId('edge-comparison').textContent).toBe('2026 Q2 → 2026 Q3');
    const cards = within(drawer).getAllByTestId('edge-manager-card');
    expect(cards[0]!.textContent).toContain('$1,965,000,000');
    expect(cards[0]!.textContent).toContain('N=6');
    expect(cards[1]!.textContent).toContain('$900,000,000');
    expect(cards[1]!.textContent).toContain('N=5');

    const kvue = within(drawer).getAllByTestId('edge-holding-row').find((row) => row.dataset.ticker === 'KVUE')!;
    const [aSide, bSide] = within(kvue).getAllByTestId('delta');
    expect(within(aSide!).getByTestId('delta-share').textContent).toBe('+20.0%');
    expect(within(aSide!).getByTestId('delta-weight').textContent).toBe('+1,000.0 bps');
    expect(aSide!.textContent).toContain('Share Δ');
    expect(aSide!.textContent).toContain('Weight Δ');
    expect(within(bSide!).getByTestId('delta-share').textContent).toBe('New position');
    expect(within(bSide!).getByTestId('delta-weight').textContent).toBe('+2,250.0 bps');
    expect(within(kvue).getByTestId('edge-holding-min').textContent).toBe('22.5%');
    expect(kvue.textContent).toContain('50.34');
    expect(within(kvue).getByRole('button', { name: 'Pivot KVUE across 13F, Form 4 and 13D' })).toBeTruthy();

    const acmi = within(drawer).getAllByTestId('edge-holding-row').find((row) => row.dataset.ticker === 'ACMI')!;
    const acmiDeltaA = within(acmi).getAllByTestId('delta')[0]!;
    expect(within(acmiDeltaA).getByTestId('delta-share').textContent).toBe('Withheld (split consensus)');
    expect(within(acmiDeltaA).getByTestId('delta-weight').textContent).toBe('+125.0 bps');

    const audits = within(drawer).getAllByTestId('filing-audit');
    expect(audits).toHaveLength(2);
    const elliottRows = within(audits[0]!).getAllByTestId('filing-audit-row');
    expect(elliottRows).toHaveLength(2);
    expect(elliottRows[1]!.textContent).toContain('13F-HR/A #1');
    expect(elliottRows[1]!.textContent).toContain('Restatement');
    expect(within(elliottRows[1]!).getByTestId('badge-scale-check').textContent).toBe('Verified · whole dollars');
    expect(within(elliottRows[1]!).getByTestId('badge-totals-check').textContent).toBe('Reconciled');
    expect(elliottRows[0]!.textContent).toContain('Superseded');
    expect(within(audits[1]!).getByTestId('badge-scale-check').textContent).toBe('Verified · thousands');
    const link = within(elliottRows[1]!).getByRole('link', { name: 'SEC EDGAR ↗' });
    expect(link.getAttribute('href')).toMatch(/^https:\/\/www\.sec\.gov\//);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');

    // Graph drill-down: selecting a manager swaps the edge drawer for the manager drawer.
    const graph = await screen.findByTestId('overlap-graph');
    const edgeButton = within(graph).getAllByTestId('graph-edge-button').find((b) => b.dataset.edgeId === EDGE_ES)!;
    expect(edgeButton.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(graph).getAllByTestId('graph-node-button').find((b) => b.dataset.managerCik === ELLIOTT)!);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ manager: ELLIOTT }));
    expect(router.state.location.search.edge).toBeUndefined();
    expect(await screen.findByTestId('manager-holdings-drawer')).toBeTruthy();
    expect(screen.queryByTestId('edge-audit-drawer')).toBeNull();

    fireEvent.click(within(graph).getAllByTestId('graph-edge-button').find((b) => b.dataset.edgeId === EDGE_SS)!);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ edge: EDGE_SS }));
    expect(await screen.findByText('This manager pair is not in the current snapshot')).toBeTruthy();
  });

  it('restores focus to the selected manager when a direct link has no opener', async () => {
    stubApi();
    renderApp(`/overlap?manager=${ELLIOTT}`);
    const drawer = await screen.findByTestId('manager-holdings-drawer');
    const button = await screen.findByRole('button', { name: 'Elliott Investment Management L.P.', pressed: true });
    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('shows manager holdings with split-adjusted share % and weight bps, split badges and exited positions', async () => {
    const api = stubApi();
    renderApp(`/overlap?manager=${ELLIOTT}`);
    const drawer = await screen.findByTestId('manager-holdings-drawer');
    await waitFor(() => within(drawer).getByRole('heading', { name: 'Elliott Investment Management L.P.' }));

    const call = api.managerCalls().at(-1)!;
    expect(call.pathname).toBe(`/api/overlap/managers/${ELLIOTT}`);
    expect(call.searchParams.get('quarter')).toBe('2026Q3');
    expect(call.searchParams.get('releaseId')).toBe('rel-a');

    const facts = within(drawer).getByTestId('manager-facts').textContent!;
    expect(facts).toContain('Pinned denominator$1,965,000,000');
    expect(facts).toContain('Positions (N)N=6');
    expect(facts).toContain('Unidentified weight0.0%');
    expect(facts).toContain('Changes compared2026 Q2 → 2026 Q3');
    expect(within(drawer).queryByTestId('withheld-callout')).toBeNull();

    const positions = within(drawer).getAllByTestId('position-row');
    const byTicker = (ticker: string) => positions.find((row) => row.dataset.ticker === ticker)!;
    expect(byTicker('KVUE').textContent).toContain('40.71%');
    expect(byTicker('KVUE').textContent).toContain('50.34');
    expect(within(byTicker('KVUE')).getByTestId('delta-share').textContent).toBe('+20.0%');
    expect(within(byTicker('KVUE')).getByTestId('delta-weight').textContent).toBe('+1,000.0 bps');
    expect(within(byTicker('BLDR')).getByTestId('badge-split').textContent).toBe('2:1 split');
    expect(within(byTicker('KVUE')).queryByTestId('badge-split')).toBeNull();
    expect(within(byTicker('LUV')).getByTestId('delta-share').textContent).toBe('New position');
    expect(within(byTicker('VRTX')).getByTestId('delta-share').textContent).toBe('Exited (-100.0%)');
    expect(within(byTicker('VRTX')).getByTestId('delta-weight').textContent).toBe('-5,000.0 bps');
    expect(byTicker('BLDR').textContent).toContain('Common Stock');

    const filingLink = within(within(drawer).getByTestId('filing-audit')).getByRole('link');
    expect(filingLink.getAttribute('target')).toBe('_blank');
    expect(filingLink.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('never renders raw CUSIPs or internal security ids', async () => {
    stubApi();
    renderApp(`/overlap?edge=${encodeURIComponent(EDGE_ES)}`);
    await openEdge();
    fireEvent.click(within(rowFor(EDGE_ES)).getByRole('button', { name: 'Show all 5' }));
    const text = document.body.textContent!;
    for (const cusip of RAW_CUSIPS) expect(text).not.toContain(cusip);
    expect(text).not.toMatch(/cusip/i);
    expect(text).not.toContain('unresolved:');
    expect(text).not.toContain('figi:');
    expect(text).not.toMatch(/withheld_|common_stock|new_position|verified_anchored/);
  });
});

describe('/overlap snapshot states', () => {
  it('shows a refresh banner on 409 that keeps quarter, filters and selection, then loads the latest snapshot', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      requestedReleaseId: 'rel-a',
      currentReleaseId: 'rel-c',
      message: 'Release rel-a is no longer available.',
    };
    const api = stubApi({
      overlap: (url) => {
        const releaseId = url.searchParams.get('releaseId');
        const common = url.searchParams.get('commonStockOnly') === 'true';
        if (releaseId === 'rel-a' && common) return json(conflict, 409);
        if (releaseId === 'rel-c' || (releaseId === null && common)) return json(overlapList('rel-c', url));
        return json(overlapList('rel-a', url));
      },
      current: () => json(health('rel-c')),
    });
    const { router } = renderApp('/overlap?quarter=2026Q3');
    await openEdge();

    fireEvent.click(screen.getByRole('switch', { name: 'Common Stock Only' }));
    const banner = await screen.findByTestId('banner-release-expired');
    expect(banner.textContent).toContain('Your quarter, filters and selection are kept.');
    expect(api.overlapCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    expect(screen.getAllByTestId('overlap-row')).toHaveLength(3);
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', commonStockOnly: true, edge: EDGE_ES });

    fireEvent.click(within(banner).getByRole('button', { name: 'Load latest snapshot' }));
    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    const latest = api.overlapCalls().at(-1)!;
    expect(latest.searchParams.get('releaseId')).toBeNull();
    expect(latest.searchParams.get('quarter')).toBe('2026Q3');
    expect(latest.searchParams.get('commonStockOnly')).toBe('true');
    await waitFor(() => expect(api.edgeCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-c'));
    expect(within(screen.getByTestId('edge-audit-drawer')).getByTestId('edge-overlap-pct').textContent).toBe('41.25%');
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', commonStockOnly: true, edge: EDGE_ES });
  });

  it('shows the onboarding card when no snapshot is published (503)', async () => {
    stubApi({ overlap: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderApp();
    expect(await screen.findByTestId('empty-no-release')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'No filing snapshot has been published yet' })).toBeTruthy();
    expect(screen.queryByTestId('overlap-table')).toBeNull();
  });

  it('shows a no-matches card with active filters and resets them', async () => {
    stubApi();
    const { router } = renderApp('/overlap?q=nothing-matches');
    expect(await screen.findByTestId('empty-no-matches')).toBeTruthy();
    expect(screen.getByLabelText('Active filters').textContent).toContain('Search “nothing-matches”');
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(await rows()).toHaveLength(3);
    expect(router.state.location.search.q).toBeUndefined();
  });
});

describe('cross-pillar ticker pivot', () => {
  it('shows one active holder per manager even with multiple classes and a separate exited holding', async () => {
    const [first, second, third] = KVUE_PIVOT.f13Holders;
    stubApi({
      pivot: () => json({
        releaseId: 'rel-a',
        builtAt: BUILT_AT,
        data: {
          ...KVUE_PIVOT,
          f13Holders: [first, { ...first, weightPct: 15 }, second, { ...third, deltaStatus: 'exited', weightPct: 0 }],
        },
      }),
    });
    renderApp(`/overlap?issuer=${ISSUER.KVUE}`);
    const bar = await screen.findByTestId('ticker-pivot-bar');
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-13f').textContent).toBe('13F Overlap (2 holders)'));
  });

  it('pivots 13F → Form 4 → 13D and returns to the original /overlap view on the pinned snapshot', async () => {
    const api = stubApi();
    const { router } = renderApp(`/overlap?quarter=2026Q3&edge=${encodeURIComponent(EDGE_ES)}`);
    await openEdge();

    // 13F: pivot from a shared-holding chip in the ranked table.
    fireEvent.click(within(rowFor(EDGE_ES)).getByRole('button', { name: 'Pivot KVUE across 13F, Form 4 and 13D' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/overlap'));
    await waitFor(() => expect(router.state.location.search.issuer).toBe(ISSUER.KVUE));
    const first = router.state.location.search;
    expect(first.releaseId).toBe('rel-a');
    expect(first.quarter).toBe('2026Q3');
    expect(first.edge).toBeUndefined();
    expect(parseReturnTo(first.returnTo)).toEqual({
      to: '/overlap',
      search: expect.objectContaining({ quarter: '2026Q3', edge: EDGE_ES }),
    });

    let bar = await screen.findByTestId('ticker-pivot-bar');
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-13f').textContent).toBe('13F Overlap (3 holders)'));
    expect(within(bar).getByTestId('pivot-issuer-badge').textContent).toContain(`KVUE · Kenvue Inc · CIK ${ISSUER.KVUE}`);
    expect(within(bar).getByTestId('pivot-link-form4').textContent).toBe('Form 4 Clusters (1 across all windows)');
    expect(within(bar).getByTestId('pivot-link-13d').textContent).toBe('13D Campaigns (1)');
    expect(within(bar).getByTestId('pivot-link-13f').getAttribute('aria-current')).toBe('page');
    expect(api.pivotCalls().at(-1)!.pathname).toBe(`/api/tickers/${ISSUER.KVUE}/pivot`);
    expect(api.pivotCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    await waitFor(() => expect(api.overlapCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE));
    expect(within(bar).getByTestId('pivot-return').textContent).toBe('← Return to 13F Overlap');

    // Form 4
    fireEvent.click(within(bar).getByTestId('pivot-link-form4'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/clusters'));
    expect(router.state.location.search).toMatchObject({ issuer: ISSUER.KVUE, releaseId: 'rel-a', returnTo: first.returnTo });
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    expect(api.clusterCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE);
    expect(api.clusterCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    bar = screen.getByTestId('ticker-pivot-bar');
    expect(within(bar).getByTestId('pivot-link-form4').getAttribute('aria-current')).toBe('page');

    // 13D
    fireEvent.click(within(bar).getByTestId('pivot-link-13d'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/campaigns'));
    expect(router.state.location.search).toMatchObject({ issuer: ISSUER.KVUE, releaseId: 'rel-a', returnTo: first.returnTo });
    await waitFor(() => expect(screen.getAllByTestId('campaign-row')).toHaveLength(1));
    expect(api.campaignCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE);
    bar = screen.getByTestId('ticker-pivot-bar');
    expect(within(bar).getByTestId('pivot-link-13d').getAttribute('aria-current')).toBe('page');

    // Return to the exact /overlap view the analyst started from, still pinned.
    fireEvent.click(within(bar).getByTestId('pivot-return'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/overlap'));
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', edge: EDGE_ES, releaseId: 'rel-a' });
    expect(router.state.location.search.issuer).toBeUndefined();
    expect(router.state.location.search.returnTo).toBeUndefined();
    expect(screen.queryByTestId('ticker-pivot-bar')).toBeNull();
    const drawer = await screen.findByTestId('edge-audit-drawer');
    await waitFor(() => expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('42.5%'));
  });

  it('pivots from the manager holdings drawer and from /clusters, and Clear removes the issuer', async () => {
    const api = stubApi();
    const { router } = renderApp(`/overlap?manager=${ELLIOTT}`);
    const drawer = await screen.findByTestId('manager-holdings-drawer');
    await waitFor(() => within(drawer).getAllByTestId('position-row'));
    const kvue = within(drawer).getAllByTestId('position-row').find((row) => row.dataset.ticker === 'KVUE')!;
    fireEvent.click(within(kvue).getByRole('button', { name: 'Pivot KVUE across 13F, Form 4 and 13D' }));
    await waitFor(() => expect(router.state.location.search.issuer).toBe(ISSUER.KVUE));
    expect(parseReturnTo(router.state.location.search.returnTo)?.search.manager).toBe(ELLIOTT);
    expect(router.state.location.search.manager).toBeUndefined();

    const bar = await screen.findByTestId('ticker-pivot-bar');
    fireEvent.click(within(bar).getByRole('button', { name: 'Clear issuer' }));
    await waitFor(() => expect(screen.queryByTestId('ticker-pivot-bar')).toBeNull());
    expect(router.state.location.search.issuer).toBeUndefined();
    expect(router.state.location.search.returnTo).toBeUndefined();

    // From /clusters: the issuer cell pivot keeps the cluster view as the return point.
    await router.navigate({ to: '/clusters', search: {} });
    const clusterRows = await screen.findAllByTestId('cluster-row');
    expect(clusterRows).toHaveLength(2);
    const kvueRow = clusterRows.find((row) => row.textContent?.includes('Kenvue Inc'))!;
    fireEvent.click(within(kvueRow).getByRole('button', { name: 'Pivot KVUE across 13F, Form 4 and 13D' }));
    await waitFor(() => expect(router.state.location.search.issuer).toBe(ISSUER.KVUE));
    expect(router.state.location.pathname).toBe('/clusters');
    expect(router.state.location.search.returnTo).toBe('/clusters');
    expect(router.state.location.search.cluster).toBeUndefined();
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    expect(api.clusterCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE);
    expect(within(screen.getByTestId('ticker-pivot-bar')).getByTestId('pivot-return').textContent).toBe(
      '← Return to Form 4 Clusters',
    );
  });

  it('degrades gracefully when the issuer has no cross-pillar records', async () => {
    stubApi();
    renderApp(`/overlap?issuer=${ISSUER.ACMI}`);
    const bar = await screen.findByTestId('ticker-pivot-bar');
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-form4').textContent).toBe('Form 4 Clusters (0 across all windows)'));
    expect(bar.textContent).toContain('This issuer has no 13F, Form 4 or 13D records in this snapshot.');
    expect(within(bar).queryByTestId('pivot-return')).toBeNull();
    expect(within(bar).getByTestId('pivot-issuer-badge').textContent).toContain(`CIK ${ISSUER.ACMI}`);
  });
});

it('shows calendar dates without a surrogate clock and keeps exact acceptance times', async () => {
  const data = edgeDetail(false);
  data.managerAFilings[0] = filing(ELLIOTT, { accessionNumber: ELLIOTT + '-26-000009',
    timestampPrecision: 'filing_date', edgarAcceptanceTime: '2026-08-14T23:59:59Z' });
  stubApi({ edge: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data }) });
  renderApp();
  const drawer = await openEdge();
  const audits = await within(drawer).findAllByTestId('filing-audit-row');
  expect(audits[0]!.querySelector('[data-label="Accepted"]')?.textContent).toBe('Aug 14, 2026Filing date only');
  expect(audits[1]!.querySelector('[data-label="Accepted"]')?.textContent).toMatch(/\d+:\d+/);
});

it.each(['/overlap', '/campaigns', '/clusters', '/'])('only shares a visible status filter from %s', async (path) => {
  stubApi();
  renderApp(`${path}?status=withheld`);
  const nav = await screen.findByRole('navigation', { name: 'Workspace sections' });
  for (const name of ['Overview', 'Form 4 Clusters']) {
    const href = within(nav).getByRole('link', { name }).getAttribute('href')!;
    expect(href.includes('status=withheld')).toBe(path === '/' || path === '/clusters');
  }
});

it('returns to the exact graph list button and drops unrelated evidence status on navigation', async () => {
  stubApi();
  const { router } = renderApp('/clusters?status=withheld');
  fireEvent.click(await screen.findByRole('link', { name: '13F Overlap' }));
  const graph = await screen.findByTestId('overlap-graph');
  expect(router.state.location.search.status).toBeUndefined();
  const button = within(graph).getAllByTestId('graph-edge-button').find((item) => item.dataset.edgeId === EDGE_ES)!;
  button.focus();
  fireEvent.click(button);
  const drawer = await screen.findByTestId('edge-audit-drawer');
  fireEvent.keyDown(drawer, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(button));
});

it('restores the canvas after consecutive edge and manager taps and refreshes changed node labels', async () => {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Canvas test');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  const collection = {
    removeClass: vi.fn(), addClass: () => collection, connectedNodes: () => collection,
    connectedEdges: () => collection, union: () => collection, nonempty: () => false,
  };
  const on = vi.fn();
  const cy = { on, destroy: vi.fn(), elements: () => collection, collection: () => collection, getElementById: () => collection };
  graphRenderer.mockReturnValue(cy);
  stubApi({ overlap: (url) => {
    const list = overlapList('rel-a', new URL(url.pathname, url.origin));
    if (url.searchParams.has('q')) list.data.managers[0]!.managerName = 'Renamed Manager';
    return json(list);
  } });
  const { router } = renderApp();
  const canvas = await screen.findByRole('img', { name: /Pair and manager audits/ });
  for (const id of [EDGE_ES, ELLIOTT]) {
    const tap = on.mock.calls.find(([event]) => event === 'tap')![2];
    await act(async () => tap({ target: { id: () => id, isNode: () => id === ELLIOTT } }));
    const drawer = await screen.findByRole('dialog');
    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(canvas));
  }
  const calls = graphRenderer.mock.calls.length;
  await router.navigate({ to: '/overlap', search: { q: 'a' } });
  await waitFor(() => expect(graphRenderer.mock.calls.length).toBeGreaterThan(calls));
  expect(JSON.stringify(graphRenderer.mock.calls.at(-1)?.[0]?.elements)).toContain('Renamed');
});

it('keeps all holdings in the total and bar while expanding the ranked contributors', async () => {
  stubApi();
  renderApp();
  await rows();
  const expand = screen.getByRole('button', { name: 'Show all 5 holdings' });
  const breakdown = expand.closest('section')!;
  expect(breakdown.querySelectorAll('.breakdown__rows > div')).toHaveLength(4);
  expect(breakdown.querySelectorAll('.breakdown__bar i')).toHaveLength(5);
  expect(breakdown.querySelector('.breakdown__total')?.textContent).toBe('42.5%');
  fireEvent.click(expand);
  expect(breakdown.querySelectorAll('.breakdown__rows > div')).toHaveLength(5);
  expect(breakdown.querySelector('.breakdown__total')?.textContent).toBe('42.5%');
  expect(breakdown.querySelector('.breakdown__rows')?.getAttribute('tabindex')).toBe('0');
});
