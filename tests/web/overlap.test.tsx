// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  toOverlapPairs,
  type ApiEnvelope,
  type CampaignSummary,
  type CampaignsListData,
  type ClustersListData,
  type Form13fFilingAudit,
  type Form13fManagerSummary,
  type Form13fOverlapEdgeSummary,
  type Form13fPosition,
  type Form13fSharedHolding,
  type Form4ClusterSummary,
  type ManagerHoldingsDetail,
  type OverlapEdgeDetail,
  type OverlapListData,
  type ReleaseConflictResponse,
  type TickerPivotData,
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
/** Common stock only: SPY drops out and overlap shrinks, while denominators and N stay pinned. */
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
      ...toOverlapPairs(edges),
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
      if (path.startsWith('/api/releases/by-id/') && handlers.retained) return handlers.retained(url);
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
    expect(formatSignedPercent(-100)).toBe('−100.0%');
    expect(formatSignedPercent(null)).toBe('—');
    expect(formatBps(1000)).toBe('+1,000.0 bps');
    expect(formatBps(-5000)).toBe('−5,000.0 bps');
    expect(formatBps(null)).toBe('—');
    expect(formatConviction(50.33694)).toBe('50.34');
    expect(formatConviction(null)).toBe('Withheld');
    expect(formatSecurityType('closed_end_fund')).toBe('Closed-end fund');
    expect(formatSecurityType('etf')).toBe('ETF');
    expect(formatPortfolioStatusLabel('verified')).toBe('Verified');
    expect(formatPortfolioStatusLabel('withheld_high_unmapped_weight')).toMatch(/^Withheld: [a-z ]+$/);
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
    expect(links[0]).toMatchObject({ source: ELLIOTT, target: STARBOARD, label: '42.50%', weight: 42.5 });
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
    expect(screen.getByRole('heading', { level: 1, name: '13F manager overlap' })).toBeTruthy();
    expect(rowIds()).toEqual([EDGE_ES, EDGE_SS, EDGE_SE]);
    expect(within(rowFor(EDGE_ES)).getByText('42.50%')).toBeTruthy();

    const kpis = screen.getByLabelText('Overlap summary');
    expect(kpis.textContent).toContain('Verified managers3');
    expect(kpis.textContent).toContain('Withheld managers1');
    expect(kpis.textContent).toContain('Overlap pairs3');
    expect(kpis.textContent).toContain('Peak pair overlap42.50%');
    expect(kpis.textContent).toContain('Shared securities5');

    const denominators = within(rowFor(EDGE_ES)).getByText('$1,965,000,000').closest('dl')!;
    expect(denominators.textContent).toContain('6 positions');
    expect(denominators.textContent).toContain('$900,000,000');
    expect(denominators.textContent).toContain('5 positions');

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
    expect(screen.getByRole('button', { name: 'Hide graph' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Hide graph' }));
    await waitFor(() => expect(screen.queryByTestId('overlap-graph')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Show graph' }));
    expect(await screen.findByTestId('overlap-graph')).toBeTruthy();
  });

  it('sorts with TanStack Table by manager pair and by overlap', async () => {
    stubApi();
    renderApp();
    await rows();

    const pairHeader = screen.getByRole('button', { name: /Manager pair/ }).closest('th')!;
    const overlapHeader = screen.getByRole('button', { name: /^Overlap/ }).closest('th')!;
    expect(overlapHeader.getAttribute('aria-sort')).toBe('descending');

    fireEvent.click(within(pairHeader).getByRole('button'));
    await waitFor(() => {
      expect(pairHeader.getAttribute('aria-sort')).toBe('ascending');
      expect(rowIds()).toEqual([EDGE_ES, EDGE_SE, EDGE_SS]);
    });

    fireEvent.click(within(overlapHeader).getByRole('button'));
    await waitFor(() => {
      expect(overlapHeader.getAttribute('aria-sort')).toBe('descending');
      expect(pairHeader.getAttribute('aria-sort')).toBe('none');
      expect(rowIds()).toEqual([EDGE_ES, EDGE_SS, EDGE_SE]);
    });

    fireEvent.click(within(overlapHeader).getByRole('button'));
    await waitFor(() => {
      expect(overlapHeader.getAttribute('aria-sort')).toBe('ascending');
      expect(rowIds()).toEqual([EDGE_SE, EDGE_SS, EDGE_ES]);
    });
  });

  it('shows two shared holdings with an explicit "2 of N" toggle that expands without opening the drawer', async () => {
    stubApi();
    const { router } = renderApp();
    await rows();

    const cell = within(rowFor(EDGE_ES)).getByTestId('shared-holdings');
    expect(within(cell).getAllByTestId('shared-holding-chip').map((chip) => chip.textContent)).toEqual([
      'KVUE22.50%',
      'LUV12.00%',
    ]);
    expect(within(cell).getByTestId('shared-holdings-count').textContent).toBe('2 of 5');

    fireEvent.click(within(cell).getByRole('button', { name: 'Show all 5' }));
    // The list has only the top two, so the count stays true until the pair's own answer is in.
    await within(cell).findByText('5 of 5');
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

  it('Common stock only filters SPY and updates overlap while pinned denominators stay identical', async () => {
    const api = stubApi();
    const { router } = renderApp();
    await rows();
    expect(within(rowFor(EDGE_ES)).getByText('42.50%')).toBeTruthy();

    const toggle = screen.getByRole('switch', { name: 'Common stock only' });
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
    await within(cell).findByText('4 of 4');
    expect(cell.textContent).not.toContain('SPY');
    const denominators = within(rowFor(EDGE_ES)).getByText('$1,965,000,000').closest('dl')!;
    expect(denominators.textContent).toContain('6 positions');
    expect(denominators.textContent).toContain('$900,000,000');
    expect(denominators.textContent).toContain('5 positions');

    const drawer = await openEdge();
    await waitFor(() => expect(api.edgeCalls().at(-1)!.searchParams.get('commonStockOnly')).toBe('true'));
    expect(within(drawer).getAllByTestId('edge-holding-row').map((row) => row.dataset.ticker)).toEqual(['KVUE', 'LUV', 'VRTX', 'ACMI']);
    // Conviction is pinned to the full portfolio, so it is unchanged by the filter.
    expect(within(drawer).getAllByText('50.34').length).toBeGreaterThan(0);

    fireEvent.click(toggle);
    await waitFor(() => expect(within(rowFor(EDGE_ES)).getByText('42.50%')).toBeTruthy());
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
    expect(screen.getByText(/1 manager pair shown, 2026 Q2/)).toBeTruthy();
  });

  it.each([
    ['Common stock only', 'commonStockOnly=true', () => fireEvent.click(screen.getByRole('switch', { name: 'Common stock only' })), EDGE_ES, '41.25%'],
    ['the quarter', 'quarter=2026Q2', () => fireEvent.change(screen.getByRole('combobox', { name: 'Quarter' }), { target: { value: '2026Q2' } }), EDGE_Q2, '37.50%'],
  ] as const)('shows no numbers from before a change of %s while the new ones load', async (_name, param, change, edgeId, pct) => {
    let answer!: () => void;
    stubApi({
      overlap: (url) => {
        const list = json(overlapList('rel-a', url));
        return url.search.includes(param) ? new Promise((resolve) => { answer = () => resolve(list); }) : list;
      },
    });
    renderApp();
    await rows();
    expect(within(rowFor(EDGE_ES)).getByText('42.50%')).toBeTruthy();
    change();
    await waitFor(() => expect(answer).toBeDefined());
    // No old row is left to open an audit from, and the controls stay usable.
    expect(document.body.textContent).not.toContain('42.50%');
    expect(screen.queryAllByTestId('overlap-row')).toHaveLength(0);
    expect(screen.queryAllByTestId('manager-card')).toHaveLength(0);
    expect(screen.getByText('Loading overlap…')).toBeTruthy();
    const select = screen.getByRole('combobox', { name: 'Quarter' }) as HTMLSelectElement;
    expect([select.disabled, select.value]).toEqual([false, param === 'quarter=2026Q2' ? '2026Q2' : '2026Q3']);
    await act(async () => answer());
    await rows();
    expect(within(rowFor(edgeId)).getByText(pct)).toBeTruthy();
  });

  it('keeps the rows on screen while a search loads, because it changes no number', async () => {
    let answer!: () => void;
    stubApi({
      overlap: (url) => {
        const list = json(overlapList('rel-a', url));
        return url.searchParams.has('q') ? new Promise((resolve) => { answer = () => resolve(list); }) : list;
      },
    });
    renderApp();
    await rows();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Southwest' } });
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.getAllByTestId('overlap-row')).toHaveLength(3);
    await act(async () => answer());
    await waitFor(() => expect(screen.getAllByTestId('overlap-row')).toHaveLength(2));
  });

  it.each(['/overlap?quarter=2025Q4', '/overlap?quarter=2025Q4&commonStockOnly=true'])('says that a linked quarter is not in the snapshot (%s)', async (path) => {
    stubApi({
      overlap: (url) => {
        const list = overlapList('rel-a', url);
        const summary = { verifiedManagers: 0, withheldManagers: 0, overlapPairs: 0, maxOverlapPct: null, uniqueSharedSecurities: 0 };
        return json(url.searchParams.get('quarter') === '2025Q4' ? { ...list, data: { ...list.data, summary, edges: [], managers: [] } } : list);
      },
    });
    const { router } = renderApp(path);
    await screen.findByRole('heading', { name: '2025 Q4 is not available in this snapshot' });
    const select = screen.getByRole('combobox', { name: 'Quarter' }) as HTMLSelectElement;
    expect(select.selectedOptions[0]!.textContent).toBe('2025 Q4 (not available)');
    expect(select.selectedOptions[0]!.disabled).toBe(true);
    expect(router.state.location.search.quarter).toBe('2025Q4');
    fireEvent.change(select, { target: { value: '2026Q3' } });
    await rows();
    expect([...select.options].map((option) => option.textContent)).toEqual(['2026 Q3', '2026 Q2']);
  });

  describe('a linked pair', () => {
    const LINK = `edge=${encodeURIComponent(EDGE_Q2)}`;
    const q2Audit: Handler = (url) => (url.pathname.endsWith(encodeURIComponent(EDGE_Q2))
      ? json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...edgeDetail(false), edge: Q2 } })
      : defaultHandlers().edge!(url));
    const selected = () => (screen.getByRole('combobox', { name: 'Quarter', hidden: true }) as HTMLSelectElement).value;

    it('decides the quarter when the address has none, also after its audit is closed', async () => {
      stubApi({ edge: q2Audit });
      const seen = new Set<string>();
      const observer = new MutationObserver(() => screen.queryAllByTestId('overlap-row').forEach((row) => seen.add(row.dataset.edgeId!)));
      observer.observe(document.body, { subtree: true, childList: true });
      const { router } = renderApp(`/overlap?${LINK}`);
      const drawer = await screen.findByTestId('edge-audit-drawer');
      await waitFor(() => expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('37.50%'));
      expect([selected(), rowIds()]).toEqual(['2026Q2', [EDGE_Q2]]);
      fireEvent.click(within(drawer).getByRole('button', { name: 'Close overlap audit' }));
      await waitFor(() => expect(screen.queryByTestId('edge-audit-drawer')).toBeNull());
      await waitFor(() => expect(router.state.status).toBe('idle'));
      expect([selected(), rowIds()]).toEqual(['2026Q2', [EDGE_Q2]]);
      observer.disconnect();
      expect([...seen]).toEqual([EDGE_Q2]);
      // Back leaves the page instead of coming back to the address without a quarter.
      expect(router.history.length).toBe(2);
    });

    it('does not open over a quarter that the address names itself', async () => {
      const api = stubApi({ edge: q2Audit });
      renderApp(`/overlap?quarter=2026Q3&${LINK}`);
      await rows();
      await waitFor(() => expect(screen.getByTestId('snapshot-pill').textContent).toContain('rel-a'));
      expect(screen.queryByTestId('edge-audit-drawer')).toBeNull();
      expect([selected(), rowIds()]).toEqual(['2026Q3', [EDGE_ES, EDGE_SS, EDGE_SE]]);
      expect(api.edgeCalls().some((url) => url.pathname.endsWith(encodeURIComponent(EDGE_Q2)))).toBe(false);
    });

    it('says so when the snapshot does not have its quarter', async () => {
      stubApi({
        overlap: (url) => {
          const list = overlapList('rel-a', url);
          return json(url.searchParams.get('quarter') === '2025Q4' ? { ...list, data: { ...list.data, edges: [], managers: [] } } : list);
        },
      });
      renderApp(`/overlap?edge=${encodeURIComponent(EDGE_Q2.replace('2026Q2', '2025Q4'))}`);
      await screen.findByText('This manager pair is not in the current snapshot');
      expect(screen.getByRole('heading', { name: '2025 Q4 is not available in this snapshot', hidden: true })).toBeTruthy();
      expect([selected(), screen.queryAllByTestId('overlap-row')]).toEqual(['2025Q4', []]);
    });

    describe('after its snapshot is gone', () => {
      const evicted = (): Response => json({ error: 'release_evicted', currentReleaseId: 'rel-c', message: 'This snapshot is no longer available.' }, 409);
      /** rel-c has a third and a second quarter. rel-b, which it replaces, had only the second. */
      function stubReplaced(gone: () => boolean, quarters = ['2026Q3', '2026Q2']) {
        const answers = (handler: Handler): Handler => (url) => (url.searchParams.get('releaseId') === 'rel-b' && gone() ? evicted() : handler(url));
        return stubApi({
          overlap: answers((url) => {
            const available = url.searchParams.get('releaseId') === 'rel-b' ? ['2026Q2'] : quarters;
            const at = new URL(url);
            at.searchParams.set('quarter', url.searchParams.get('quarter') ?? available[0]!);
            const body = overlapList(url.searchParams.get('releaseId')!, at);
            return json({ ...body, data: { ...body.data, availableQuarters: available } });
          }),
          edge: answers((url) => {
            const edge = url.pathname.endsWith(encodeURIComponent(EDGE_Q2)) ? Q2 : ES;
            return json({ releaseId: url.searchParams.get('releaseId'), builtAt: BUILT_AT, data: { ...edgeDetail(false), edge } });
          }),
          current: () => json(gone() ? health('rel-c', { servedSequence: 2 }) : health('rel-b', { servedSequence: 1 })),
          retained: () => (gone() ? json({ error: 'release_not_found' }, 404) : json(health('rel-b', { servedSequence: 1 }))),
        });
      }
      const loadLatest = async () => fireEvent.click(within(await screen.findByTestId('snapshot-closed')).getByRole('button', { name: 'Load latest data' }));

      it('opens in its own quarter of the latest snapshot', async () => {
        const api = stubReplaced(() => true);
        const { router } = renderApp(`/overlap?${LINK}&releaseId=rel-b`);
        await loadLatest();
        const drawer = await screen.findByTestId('edge-audit-drawer');
        await waitFor(() => expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('37.50%'));
        expect([selected(), rowIds()]).toEqual(['2026Q2', [EDGE_Q2]]);
        expect(router.state.location.search).toEqual({ edge: EDGE_Q2, quarter: '2026Q2' });
        expect(api.overlapCalls().filter((url) => url.searchParams.get('releaseId') === 'rel-c').map((url) => url.searchParams.get('quarter'))).toEqual([null, '2026Q2']);
      });

      it.each([
        ['is the latest one', ['2026Q2'], { edge: EDGE_Q2 }], ['is not in the latest snapshot', ['2026Q3'], {}],
      ] as const)('keeps the quarter out of the address when it %s', async (_name, quarters, search) => {
        stubReplaced(() => true, [...quarters]);
        const { router } = renderApp(`/overlap?${LINK}&releaseId=rel-b`);
        await loadLatest();
        await rows();
        expect(selected()).toBe(quarters[0]);
        expect(router.state.location.search).toEqual(search);
        expect(Boolean(screen.queryByTestId('edge-audit-drawer'))).toBe('edge' in search);
      });

      it.each([
        ['on this page', async () => {}],
        ['before another page', async () => {
          fireEvent.click(screen.getByRole('link', { name: 'Form 4 clusters', hidden: true }));
          await screen.findByRole('heading', { name: 'Form 4 officer purchase clusters' });
        }],
      ])('moves on with the latest quarter when the reader has seen it as the latest one (%s)', async (_name, leave) => {
        let gone = false;
        stubReplaced(() => gone);
        const { router } = renderApp(`/overlap?${LINK}&releaseId=rel-b`);
        await screen.findByTestId('edge-audit-drawer');
        await waitFor(() => expect(selected()).toBe('2026Q2'));
        await leave();
        gone = true;
        window.dispatchEvent(new Event('focus'));
        await screen.findByTestId('snapshot-closed');
        await act(() => router.navigate({ to: '/overlap', search: { edge: EDGE_Q2, releaseId: 'rel-b' } }));
        await loadLatest();
        await rows();
        expect([selected(), rowIds()]).toEqual(['2026Q3', [EDGE_ES, EDGE_SS, EDGE_SE]]);
        expect(router.state.location.search).toEqual({});
      });
    });

    it('keeps the default quarter out of the address when it is opened from the table', async () => {
      stubApi();
      const { router } = renderApp();
      const drawer = await openEdge();
      expect(router.state.location.search).toEqual({ edge: EDGE_ES });
      fireEvent.click(within(drawer).getByRole('button', { name: 'Close overlap audit' }));
      await waitFor(() => expect(router.state.location.search).toEqual({}));
    });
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
    expect(within(icahn).getByTestId('badge-portfolio-status').textContent).toBe('Withheld: incomplete filing coverage');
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
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('Portfolio value usedWithheld');
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('PositionsWithheld');
    expect(within(drawer).getByTestId('manager-facts').textContent).toContain('Changes comparedWithheld');
    const acmi = within(drawer).getByTestId('position-row');
    expect(within(acmi).getAllByText('Withheld')).toHaveLength(2);
    expect(within(acmi).getByText('Withheld (prior quarter)')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/0\*/);
  });
});

describe('/overlap audit drawers', () => {
  it('says which manager of a pair the changes belong to when the other has no verified quarter before this one', async () => {
    let without: ('managerA' | 'managerB')[] = ['managerB'];
    stubApi({
      edge: () => {
        const data = { ...edgeDetail(false), comparisonPriorQuarter: null };
        for (const side of without) data[side] = { ...data[side], priorStatus: null };
        return json({ releaseId: 'rel-a', builtAt: BUILT_AT, data });
      },
    });
    renderApp('/overlap?quarter=2026Q3');
    const drawer = await openEdge();
    expect(within(drawer).getByTestId('edge-comparison').textContent).toBe('2026 Q2 → 2026 Q3, Elliott only');
    expect(drawer.textContent).toContain('change in portfolio weight (2026 Q2 → 2026 Q3, Elliott only)');

    cleanup();
    without = ['managerA', 'managerB'];
    renderApp('/overlap?quarter=2026Q3');
    expect(within(await openEdge()).getByTestId('edge-comparison').textContent).toBe('No verified prior quarter');
  });

  it('opens the edge audit drawer from a row with distinct % and bps deltas and filing audits', async () => {
    const api = stubApi();
    const { router } = renderApp('/overlap?quarter=2026Q3');
    const drawer = await openEdge();

    expect(router.state.location.search).toMatchObject({ edge: EDGE_ES, quarter: '2026Q3' });
    expect(router.state.location.search.manager).toBeUndefined();
    expect(api.edgeCalls().at(-1)!.pathname).toBe(`/api/overlap/edges/${encodeURIComponent(EDGE_ES)}`);
    expect(api.edgeCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');

    expect(within(drawer).getByRole('heading', { name: 'Elliott Investment Management L.P. ↔ Starboard Value LP' })).toBeTruthy();
    expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('42.50%');
    expect(within(drawer).getByTestId('edge-comparison').textContent).toBe('2026 Q2 → 2026 Q3');
    const cards = within(drawer).getAllByTestId('edge-manager-card');
    expect(cards[0]!.textContent).toContain('$1,965,000,000');
    expect(cards[0]!.textContent).toContain('Positions6');
    expect(cards[1]!.textContent).toContain('$900,000,000');
    expect(cards[1]!.textContent).toContain('Positions5');

    const kvue = within(drawer).getAllByTestId('edge-holding-row').find((row) => row.dataset.ticker === 'KVUE')!;
    const [aSide, bSide] = within(kvue).getAllByTestId('delta');
    expect(within(aSide!).getByTestId('delta-share').textContent).toBe('+20.0%');
    expect(within(aSide!).getByTestId('delta-weight').textContent).toBe('+1,000.0 bps');
    expect(aSide!.textContent).toContain('Share Δ');
    expect(aSide!.textContent).toContain('Weight Δ');
    expect(within(bSide!).getByTestId('delta-share').textContent).toBe('New position');
    expect(within(bSide!).getByTestId('delta-weight').textContent).toBe('+2,250.0 bps');
    expect(within(kvue).getByTestId('edge-holding-min').textContent).toBe('22.50%');
    expect(kvue.textContent).toContain('50.34');
    expect(within(kvue).getByRole('button', { name: 'See all filings for KVUE' })).toBeTruthy();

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
    expect(within(elliottRows[1]!).getByTestId('badge-scale-check').textContent).toBe('Verified in whole dollars');
    expect(within(elliottRows[1]!).getByTestId('badge-totals-check').textContent).toBe('Reconciled');
    expect(elliottRows[0]!.textContent).toContain('Superseded');
    expect(within(audits[1]!).getByTestId('badge-scale-check').textContent).toBe('Verified in thousands');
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
    expect(facts).toContain('Portfolio value used$1,965,000,000');
    expect(facts).toContain('Positions6');
    expect(facts).toContain('Unidentified weight0.00%');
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
    expect(within(byTicker('VRTX')).getByTestId('delta-share').textContent).toBe('Exited (−100.0%)');
    expect(within(byTicker('VRTX')).getByTestId('delta-weight').textContent).toBe('−5,000.0 bps');
    expect(byTicker('BLDR').textContent).toContain('Common stock');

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
      currentReleaseId: 'rel-c',
      message: 'This snapshot is no longer available.',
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

    fireEvent.click(screen.getByRole('switch', { name: 'Common stock only' }));
    const banner = await screen.findByTestId('banner-release-expired');
    expect(banner.textContent).toContain('Your search and filters are kept.');
    expect(api.overlapCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    // The rows from before the switch count every security, so they may not stand under its caption.
    expect(screen.queryAllByTestId('overlap-row')).toHaveLength(0);
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', commonStockOnly: true, edge: EDGE_ES });

    fireEvent.click(within(banner).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    const latest = api.overlapCalls().at(-1)!;
    expect(latest.searchParams.get('releaseId')).toBe('rel-c');
    expect(latest.searchParams.get('quarter')).toBe('2026Q3');
    expect(latest.searchParams.get('commonStockOnly')).toBe('true');
    await waitFor(() => expect(api.edgeCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-c'));
    expect(within(screen.getByTestId('edge-audit-drawer')).getByTestId('edge-overlap-pct').textContent).toBe('41.25%');
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', commonStockOnly: true, edge: EDGE_ES });
  });

  it('swaps badge, pivot bar, list, graph and drawer in one step when loading the latest snapshot', async () => {
    let served = { id: 'rel-a', servedSequence: 0 };
    let openDrawer!: () => void;
    const held = new Promise<void>((resolve) => { openDrawer = resolve; });
    const handlers = defaultHandlers();
    /** The same fixtures in both releases, with every name changed in rel-b. */
    const named = (handler: Handler): Handler => async (url) => {
      const text = await (await handler(url)).text();
      return json(JSON.parse(url.searchParams.get('releaseId') === 'rel-b' ? text.replaceAll('Elliott', 'Zelliott').replaceAll('Kenvue', 'Zenvue') : text));
    };
    const edge = named(handlers.edge!);
    const api = stubApi({
      overlap: named(handlers.overlap!),
      pivot: named(handlers.pivot!),
      edge: async (url) => {
        if (url.searchParams.get('releaseId') === 'rel-b') await held;
        return edge(url);
      },
      // Like the real one, it also answers for the snapshot on screen. Without that the views close until a lookup by ID has.
      current: () => json({ ...health(served.id, served), shown: health('rel-a', { servedSequence: served.servedSequence }) }),
      retained: (url) => json(health(url.pathname.split('/').at(-1)!, { servedSequence: served.servedSequence })),
    });
    renderApp(`/overlap?issuer=${ISSUER.KVUE}&edge=${encodeURIComponent(EDGE_ES)}`);
    const parts = () => ({
      badge: screen.getByTestId('snapshot-pill').textContent!.includes('rel-b'),
      pivot: screen.getByTestId('pivot-issuer-badge').textContent!.includes('Zenvue'),
      list: screen.getAllByTestId('overlap-row').some((row) => row.textContent!.includes('Zelliott')),
      graph: document.getElementById('overlap-graph-section')!.textContent!.includes('Zelliott'),
      drawer: within(screen.getByTestId('edge-audit-drawer')).getByRole('heading', { level: 2 }).textContent!.includes('Zelliott'),
    });
    await waitFor(() => {
      expect(screen.getByTestId('edge-audit-drawer').textContent).toContain('Elliott');
      expect(screen.getByTestId('pivot-issuer-badge').textContent).toContain('Kenvue');
      expect(screen.getByTestId('snapshot-pill').textContent).toContain('rel-a');
      expect(document.getElementById('overlap-graph-section')!.textContent).toContain('Elliott');
    });

    const screens = new Set<string>();
    const observer = new MutationObserver(() => screens.add(JSON.stringify(parts())));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    served = { id: 'rel-b', servedSequence: 1 };
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.getAllByTestId('snapshot-prompt').length).toBeGreaterThan(0));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(api.edgeCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-b'));
    // The list and the pivot counts are already in, but nothing changes until the drawer's data is too.
    expect(Object.values(parts())).toEqual([false, false, false, false, false]);
    openDrawer();
    await waitFor(() => expect(Object.values(parts())).toEqual([true, true, true, true, true]));
    observer.disconnect();
    expect([...screens].map((screen) => new Set(Object.values(JSON.parse(screen))).size)).toEqual([1, 1]);
  });

  it.each([
    ['the default quarter moves on', '', '2026Q2', {}],
    ['the chosen quarter is gone', '&quarter=2026Q2', '2026Q2', {}],
    ['the chosen quarter is gone and the manager too', '&quarter=2026Q2', '2026Q2', { manager: undefined }],
    ['the open pair is still readable for the old quarter', '', '2026Q2', { edge: 'other quarter' }],
    ['the chosen pair is gone with its quarter', '&quarter=2026Q2', '2026Q2', { edge: undefined }],
  ])('loads the drawer for the quarter the latest snapshot shows when %s', async (_name, chosen, quarterA, lost: { edge?: string; manager?: string }) => {
    const [quarterB, edgeA] = ['2026Q3', EDGE_Q2];
    let served = { id: 'rel-a', servedSequence: 0 };
    const pinnedTo = (url: URL, id: string) => (url.searchParams.get('releaseId') ?? served.id) === id;
    const withEdge = 'edge' in lost;
    const api = stubApi({
      /** rel-a has only the second quarter, rel-b only the third. */
      overlap: (url) => {
        const only = pinnedTo(url, 'rel-a') ? quarterA : quarterB;
        const at = new URL(url);
        at.searchParams.set('quarter', only);
        const body = overlapList(url.searchParams.get('releaseId') ?? served.id, at);
        const quarter = url.searchParams.get('quarter') ?? only;
        return json({ ...body, data: { ...body.data, quarter, availableQuarters: [only], ...(quarter === only ? {} : { edges: [], managers: [] }) } });
      },
      manager: (url) => {
        const found = url.searchParams.get('quarter') === (pinnedTo(url, 'rel-a') ? quarterA : quarterB) && !(pinnedTo(url, 'rel-b') && 'manager' in lost);
        return found ? json({ releaseId: url.searchParams.get('releaseId'), builtAt: BUILT_AT, data: ELLIOTT_HOLDINGS })
          : json({ error: 'manager_not_found', managerCik: ELLIOTT, message: 'Not found.' }, 404);
      },
      edge: (url) => pinnedTo(url, 'rel-a') ? json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: edgeDetail(false) })
        : lost.edge ? json({ releaseId: 'rel-b', builtAt: BUILT_AT, data: { ...edgeDetail(false), edge: Q2 } })
        : json({ error: 'overlap_edge_not_found', edgeId: edgeA, message: 'Not found.' }, 404),
      current: () => json(health(served.id, served)),
      retained: (url) => json(health(url.pathname.split('/').at(-1)!, { servedSequence: served.servedSequence })),
    });
    const { router } = renderApp(`/overlap?${withEdge ? `edge=${encodeURIComponent(edgeA)}` : `manager=${encodeURIComponent(JSON.stringify(ELLIOTT))}`}${chosen}`);
    const drawer = withEdge ? 'edge-audit-drawer' : 'manager-holdings-drawer';
    await waitFor(() => expect(within(screen.getByTestId(drawer)).getAllByRole('heading', { level: 2 })[0]!.textContent).toContain('Elliott'));
    served = { id: 'rel-b', servedSequence: 1 };
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.getAllByTestId('snapshot-prompt').length).toBeGreaterThan(0));
    const messages = new Set<string>();
    const observer = new MutationObserver(() => {
      if (/Loading manager|Loading overlap|not in the current snapshot/.test(document.body.textContent!)) messages.add(document.body.textContent!);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(screen.queryAllByTestId('snapshot-prompt')).toHaveLength(0));
    await waitFor(() => expect(screen.getByTestId('snapshot-pill').textContent).toContain('rel-b'));
    const kept = Object.keys(lost).length === 0;
    await waitFor(() => expect(Boolean(screen.queryByTestId(drawer))).toBe(kept));
    observer.disconnect();
    expect([...messages]).toEqual([]);
    expect(router.state.location.search).toEqual(kept ? { manager: ELLIOTT } : {});
    // One request for the drawer, for the quarter on screen.
    expect(api.managerCalls().filter((url) => pinnedTo(url, 'rel-b')).map((url) => url.searchParams.get('quarter'))).toEqual(withEdge ? [] : [quarterB]);
  });

  it('shows the onboarding card when no snapshot is published (503)', async () => {
    stubApi({ overlap: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderApp();
    expect(await screen.findByTestId('empty-no-release')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'No filings are available right now' })).toBeTruthy();
    expect(screen.queryByTestId('overlap-table')).toBeNull();
  });

  it('shows a no-matches card with active filters and resets them', async () => {
    stubApi();
    const { router } = renderApp('/overlap?q=nothing-matches');
    expect(await screen.findByTestId('empty-no-matches')).toBeTruthy();
    expect(screen.getByLabelText('Active filters').textContent).toContain('Search “nothing-matches”');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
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
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-13f').textContent).toBe('13F overlap (2 holders)'));
  });

  it('pivots 13F → Form 4 → 13D and returns to the original /overlap view on the pinned snapshot', async () => {
    const api = stubApi();
    const { router } = renderApp(`/overlap?quarter=2026Q3&edge=${encodeURIComponent(EDGE_ES)}`);
    await openEdge();

    // 13F: pivot from a shared-holding chip in the ranked table.
    fireEvent.click(within(rowFor(EDGE_ES)).getByRole('button', { name: 'See all filings for KVUE, counts 22.50% toward overlap' }));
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
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-13f').textContent).toBe('13F overlap (3 holders)'));
    expect(within(bar).getByTestId('pivot-issuer-badge').textContent).toContain(`KVUE, Kenvue Inc, CIK ${ISSUER.KVUE}`);
    expect(within(bar).getByTestId('pivot-link-form4').textContent).toBe('Form 4 clusters (1 across all windows)');
    expect(within(bar).getByTestId('pivot-link-13d').textContent).toBe('13D campaigns (1)');
    expect(within(bar).getByTestId('pivot-link-13f').getAttribute('aria-current')).toBe('page');
    expect(api.pivotCalls().at(-1)!.pathname).toBe(`/api/tickers/${ISSUER.KVUE}/pivot`);
    expect(api.pivotCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    await waitFor(() => expect(api.overlapCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE));
    expect(within(bar).getByTestId('pivot-return').textContent).toBe('← Return to 13F overlap');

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
    await waitFor(() => expect(within(drawer).getByTestId('edge-overlap-pct').textContent).toBe('42.50%'));
  });

  it('pivots from the manager holdings drawer and from /clusters, and Clear removes the issuer', async () => {
    const api = stubApi();
    const { router } = renderApp(`/overlap?manager=${ELLIOTT}`);
    const drawer = await screen.findByTestId('manager-holdings-drawer');
    await waitFor(() => within(drawer).getAllByTestId('position-row'));
    const kvue = within(drawer).getAllByTestId('position-row').find((row) => row.dataset.ticker === 'KVUE')!;
    fireEvent.click(within(kvue).getByRole('button', { name: 'See all filings for KVUE' }));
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
    fireEvent.click(within(kvueRow).getByRole('button', { name: 'See all filings for KVUE' }));
    await waitFor(() => expect(router.state.location.search.issuer).toBe(ISSUER.KVUE));
    expect(router.state.location.pathname).toBe('/clusters');
    expect(router.state.location.search.returnTo).toBe('/clusters');
    expect(router.state.location.search.cluster).toBeUndefined();
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    expect(api.clusterCalls().at(-1)!.searchParams.get('issuer')).toBe(ISSUER.KVUE);
    expect(within(screen.getByTestId('ticker-pivot-bar')).getByTestId('pivot-return').textContent).toBe(
      '← Return to Form 4 clusters',
    );
  });

  it('keeps keyboard focus on the page when the pressed control goes away with the issuer', async () => {
    stubApi();
    const { router } = renderApp(`/overlap?issuer=${ISSUER.KVUE}&returnTo=%2Foverlap`);
    const press = (control: HTMLElement) => {
      control.focus();
      fireEvent.click(control);
    };
    const onMain = () => waitFor(() => expect(document.activeElement).toBe(document.getElementById('main')));

    press(within(await screen.findByTestId('ticker-pivot-bar')).getByTestId('pivot-link-13d'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/campaigns'));
    await onMain();
    press(within(await screen.findByTestId('ticker-pivot-bar')).getByTestId('pivot-return'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/overlap'));
    await onMain();
    press((await screen.findAllByRole('button', { name: /^See all filings for KVUE/ }))[0]!);
    press(within(await screen.findByTestId('ticker-pivot-bar')).getByRole('button', { name: 'Clear issuer' }));
    await waitFor(() => expect(screen.queryByTestId('ticker-pivot-bar')).toBeNull());
    await onMain();
  });

  /** Two holders in 2026 Q2 and three in 2026 Q3. Without a quarter the server counts the latest one in which the issuer was held. */
  const byQuarter = (latest: string): Handler => (url) => {
    const quarterLabel = url.searchParams.get('quarter') ?? latest;
    const f13Holders = KVUE_PIVOT.f13Holders.slice(quarterLabel === '2026Q2' ? 1 : 0).map((holder) => ({ ...holder, quarterLabel }));
    return json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...KVUE_PIVOT, f13Holders } });
  };
  const link13f = async () => within(await screen.findByTestId('ticker-pivot-bar')).getByTestId('pivot-link-13f');

  it('counts the holders of the quarter on screen', async () => {
    const api = stubApi({ pivot: byQuarter('2026Q3') });
    const { router } = renderApp(`/overlap?quarter=2026Q2&issuer=${ISSUER.KVUE}&releaseId=rel-a`);
    await rows();
    await waitFor(async () => expect((await link13f()).textContent).toMatch(/\d holders/));
    expect((await link13f()).textContent).toBe('13F overlap (2 holders)');
    fireEvent.click(await link13f());
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect(router.state.location.search.quarter).toBe('2026Q2');

    fireEvent.change(screen.getByRole('combobox', { name: 'Quarter' }), { target: { value: '2026Q3' } });
    await waitFor(async () => expect((await link13f()).textContent).toBe('13F overlap (3 holders)'));
    expect(api.pivotCalls().map((url) => url.searchParams.get('quarter'))).toEqual(['2026Q2', '2026Q3']);
  });

  it('says that the holders are of any security type while the page shows common stock only', async () => {
    stubApi();
    renderApp(`/overlap?issuer=${ISSUER.KVUE}&commonStockOnly=true`);
    await waitFor(async () => expect((await link13f()).textContent).toMatch(/\d holders/));
    expect((await link13f()).textContent).toBe('13F overlap (3 holders of any security type)');
    fireEvent.click(screen.getByRole('switch', { name: 'Common stock only' }));
    await waitFor(async () => expect((await link13f()).textContent).toBe('13F overlap (3 holders)'));
  });

  it('waits for the default quarter before it counts, and does not fix it in the address', async () => {
    const api = stubApi({ pivot: byQuarter('2026Q2') });
    const { router } = renderApp(`/overlap?issuer=${ISSUER.KVUE}&releaseId=rel-a`);
    await waitFor(async () => expect((await link13f()).textContent).toMatch(/\d holders/));
    expect((await link13f()).textContent).toBe('13F overlap (3 holders)');
    expect(api.pivotCalls().map((url) => url.searchParams.get('quarter'))).toEqual(['2026Q3']);
    fireEvent.click(await link13f());
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect(router.state.location.search.quarter).toBeUndefined();
  });

  it.each(['/clusters', '/campaigns'])('opens the quarter it counted from %s', async (path) => {
    stubApi({ pivot: byQuarter('2026Q2') });
    renderApp(`${path}?issuer=${ISSUER.KVUE}`);
    await waitFor(async () => expect((await link13f()).textContent).toBe('13F overlap (2 holders)'));
    fireEvent.click(await link13f());
    expect((await rows()).map((row) => row.dataset.edgeId)).toEqual([EDGE_Q2]);
    await waitFor(async () => expect((await link13f()).textContent).toBe('13F overlap (2 holders)'));
  });

  it('degrades gracefully when the issuer has no cross-pillar records', async () => {
    stubApi();
    renderApp(`/overlap?issuer=${ISSUER.ACMI}`);
    const bar = await screen.findByTestId('ticker-pivot-bar');
    await waitFor(() => expect(within(bar).getByTestId('pivot-link-form4').textContent).toBe('Form 4 clusters (0 across all windows)'));
    expect(bar.textContent).toContain('This issuer has no 13F records for 2026 Q3, and no Form 4 or 13D records in this snapshot.');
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
  for (const name of ['Overview', 'Form 4 clusters']) {
    const href = within(nav).getByRole('link', { name }).getAttribute('href')!;
    expect(href.includes('status=withheld')).toBe(path === '/' || path === '/clusters');
  }
});

it('returns to the exact graph list button and drops unrelated evidence status on navigation', async () => {
  stubApi();
  const { router } = renderApp('/clusters?status=withheld');
  fireEvent.click(await screen.findByRole('link', { name: '13F overlap' }));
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
  const expand = await screen.findByRole('button', { name: 'Show all 5 holdings' });
  const breakdown = expand.closest('section')!;
  expect(breakdown.querySelectorAll('.breakdown__rows > div')).toHaveLength(4);
  expect(breakdown.querySelectorAll('.breakdown__bar i')).toHaveLength(5);
  expect(breakdown.querySelector('.breakdown__total')?.textContent).toBe('42.50%');
  fireEvent.click(expand);
  expect(breakdown.querySelectorAll('.breakdown__rows > div')).toHaveLength(5);
  expect(breakdown.querySelector('.breakdown__total')?.textContent).toBe('42.50%');
  expect(breakdown.querySelector('.breakdown__rows')?.getAttribute('tabindex')).toBe('0');
});

describe('many manager pairs', () => {
  const CIKS = Array.from({ length: 21 }, (_, i) => String(1_700_000 + i).padStart(10, '0'));
  /** 21 managers make 210 pairs, from the highest overlap down, like the server sends them. */
  const MANY = CIKS.flatMap((a, i) => CIKS.slice(i + 1).map((b) => [a, b] as const)).map(([a, b], i): Form13fOverlapEdgeSummary => ({
    ...edge(`2026Q3:${a}:${b}`, ELLIOTT, STARBOARD, 60 - i / 10, [KVUE_ES, LUV_ES, VRTX_ES, ACMI_ES, SPY_ES]),
    managerACik: a, managerAName: `Fund ${a.slice(-2)}`, managerBCik: b, managerBName: `Fund ${b.slice(-2)}`,
  }));
  const many = (edges = MANY) => stubApi({
    overlap: (url) => {
      const list = overlapList(url.searchParams.get('releaseId') ?? 'rel-a', new URL(url.pathname, url.origin));
      const matches = edges.filter((e) => `${e.managerAName} ${e.managerBName}`.includes(url.searchParams.get('q') ?? ''));
      return json({ ...list, data: { ...list.data, ...toOverlapPairs(matches), managers: [] } });
    },
    edge: (url) => {
      const found = edges.find((e) => e.edgeId === decodeURIComponent(url.pathname.split('/').at(-1)!))!;
      return json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...edgeDetail(false), edge: found } });
    },
  });

  it('shows the first 100 rows, then the rest on request, with focus on the first new row', async () => {
    many();
    renderApp();
    expect(await rows()).toHaveLength(100);
    expect(rowIds()).toEqual(MANY.slice(0, 100).map((e) => e.edgeId));
    screen.getByText(/First 100 of 210 manager pairs shown, 2026 Q3/);
    const button = screen.getByRole('button', { name: 'Show all 210 manager pairs' });
    button.focus();
    fireEvent.click(button);
    expect(await rows()).toHaveLength(210);
    screen.getByText(/^210 manager pairs shown, 2026 Q3/);
    expect(document.activeElement).toBe(rowFor(MANY[100]!.edgeId));
    expect(screen.queryByRole('button', { name: 'Show all 210 manager pairs' })).toBeNull();
  });

  it('sorts every pair, not only the ones on screen, and starts over for another search', async () => {
    many();
    const { router } = renderApp();
    await rows();
    fireEvent.click(screen.getByRole('button', { name: /^Overlap/ }));
    await waitFor(() => expect(rowIds()).toEqual(MANY.toReversed().slice(0, 100).map((e) => e.edgeId)));
    fireEvent.click(screen.getByRole('button', { name: 'Show all 210 manager pairs' }));
    expect(await rows()).toHaveLength(210);
    await router.navigate({ to: '/overlap', search: { q: 'Fund' } });
    await waitFor(() => expect(rowIds()).toHaveLength(100));
  });

  it('opens a linked pair that sits past the first rows, and returns focus to its row', async () => {
    many();
    const { router } = renderApp(`/overlap?edge=${encodeURIComponent(MANY[180]!.edgeId)}`);
    const drawer = await screen.findByTestId('edge-audit-drawer');
    await within(drawer).findByText('42.00%', { selector: '[data-testid="edge-overlap-pct"]' });
    expect(rowIds()).toHaveLength(101);
    expect(screen.getByText(/^First 100 of 210 manager pairs shown/)).toBeTruthy();
    expect(screen.getByText('The last row is the pair you opened, from further down the list.')).toBeTruthy();
    fireEvent.keyDown(drawer, { key: 'Escape' });
    await waitFor(() => expect(router.state.location.search.edge).toBeUndefined());
    await waitFor(() => expect(document.activeElement).toBe(rowFor(MANY[180]!.edgeId)));
    // Not once the row stands among the others.
    fireEvent.click(screen.getByRole('button', { name: 'Show all 210 manager pairs' }));
    expect(screen.queryByText(/^The last row is/)).toBeNull();
  });

  it('caps the pair buttons next to the graph and in its list', async () => {
    many();
    renderApp();
    await rows();
    const switcher = screen.getByRole('group', { name: 'Compare manager pairs' });
    expect(within(switcher).getAllByRole('button')).toHaveLength(20);
    const graph = await screen.findByTestId('overlap-graph');
    expect(graph.dataset.edgeCount).toBe('210');
    expect(within(graph).getAllByTestId('graph-edge-button')).toHaveLength(100);
    fireEvent.click(within(graph).getByRole('button', { name: 'Show all 210 pairs' }));
    const buttons = within(graph).getAllByTestId('graph-edge-button');
    expect(buttons).toHaveLength(210);
    expect(document.activeElement).toBe(buttons[100]);
    // A pair chosen past the cap joins the buttons, so the one on screen is always among them.
    fireEvent.click(buttons[150]!);
    await waitFor(() => expect(within(switcher).getAllByRole('button')).toHaveLength(21));
    expect(within(switcher).getAllByRole('button').at(-1)!.getAttribute('aria-pressed')).toBe('true');
  });

  it('asks for the graph code only when the graph is about to come into view', async () => {
    let arrive!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { arrive = () => callback([{ isIntersecting: true }]); }
      observe() {}
      disconnect = disconnect;
    });
    many();
    renderApp();
    await rows();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByTestId('overlap-graph')).toBeNull();
    screen.getByText('Loading overlap graph…');
    act(() => arrive());
    await screen.findByTestId('overlap-graph');
    expect(disconnect).toHaveBeenCalled();
  });
});

it('keeps the top holdings and offers another try when the rest cannot be loaded', async () => {
  let broken = true;
  const { edge: answer } = defaultHandlers();
  stubApi({ edge: (url) => (broken ? json({ error: 'internal_error' }, 500) : answer!(url)) });
  renderApp();
  await rows();
  const cell = within(rowFor(EDGE_ES)).getByTestId('shared-holdings');
  fireEvent.click(within(cell).getByRole('button', { name: 'Show all 5' }));
  await within(cell).findByRole('alert');
  expect(within(cell).getByTestId('shared-holdings-count').textContent).toBe('2 of 5');
  broken = false;
  const again = within(cell).getByRole('button', { name: 'Try again' });
  again.focus();
  fireEvent.click(again);
  await within(cell).findByText('5 of 5');
  expect(screen.queryByTestId('edge-audit-drawer')).toBeNull();
  // The button is gone. Focus stays in the row.
  expect(document.activeElement).toBe(within(cell).getByRole('button', { name: 'Collapse' }));
});

it('keeps keyboard focus on the page once another try for the holdings next to the graph works', async () => {
  let broken = true;
  const { edge: answer } = defaultHandlers();
  stubApi({ edge: (url) => (broken ? json({ error: 'internal_error' }, 500) : answer!(url)) });
  renderApp();
  const again = await screen.findByRole('button', { name: 'Try again' });
  broken = false;
  again.focus();
  fireEvent.click(again);
  await screen.findByRole('button', { name: 'Show all 5 holdings' });
  expect(document.activeElement).toBe(document.getElementById('main'));
});

it.each([
  ['/overlap', 'overlap', '#main'],
  [`/overlap?quarter=2026Q3&edge=${encodeURIComponent(EDGE_ES)}`, 'edge', '.detail-sheet__close'],
  ['/clusters', 'clusters', '#main'],
  ['/campaigns', 'campaigns', '#main'],
] as const)('keeps keyboard focus on the page once another try works: %s', async (path, part, next) => {
  let broken = true;
  const answer = defaultHandlers()[part]!;
  stubApi({ [part]: (url: URL) => (broken ? json({ error: 'internal_error' }, 500) : answer(url)) });
  renderApp(path);
  // An open drawer comes last. The breakdown behind it can fail at the same time.
  const again = (await screen.findAllByRole('button', { name: 'Try again' })).at(-1)!;
  broken = false;
  again.focus();
  fireEvent.click(again);
  await waitFor(() => expect(again.isConnected).toBe(false));
  expect(document.activeElement).toBe(document.querySelector(next));
});

it('draws the switch that is off with enough contrast against its thumb and the page', async () => {
  // Vitest empties style sheets that are imported, and this browser-typed program does not know the Node modules.
  const fs = 'node:fs/promises';
  const { readFile } = await import(/* @vite-ignore */ fs) as { readFile(path: string, encoding: 'utf8'): Promise<string> };
  const styles = await readFile('src/web/styles.css', 'utf8');
  const value = (name: string): string => {
    const found = new RegExp(`^\\s*${name}: ([^;]+);`, 'm').exec(styles)![1]!;
    return found.startsWith('var(') ? value(found.slice(4, -1)) : found;
  };
  const background = (selector: string) => {
    const rule = styles.slice(styles.indexOf(`\n${selector} {`));
    return value(/background: var\((--[\w-]+)\)/.exec(rule.slice(0, rule.indexOf('}')))![1]!);
  };
  const luminance = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
  const contrast = (a: string, b: string) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light! + 0.05) / (dark! + 0.05);
  };
  const track = background('.switch-pill__track');
  expect(contrast(track, background('.switch-pill__track::after'))).toBeGreaterThanOrEqual(3);
  expect(contrast(track, background('.switch-pill'))).toBeGreaterThanOrEqual(3);
});
