// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiEnvelope,
  ClusterOfficerSummary,
  ClustersListData,
  ClusterWindow,
  Form4AttributedTrade,
  Form4ClusterDetail,
  Form4ClusterSummary,
  Form4ReconciliationRecord,
  ReleaseConflictResponse,
} from '../../src/shared/contracts.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { health } from './helpers.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BUILT_AT = '2026-12-06T14:05:00.000Z';
const EDGAR = 'https://www.sec.gov/Archives/edgar/data';

const ACME_ID = '0000320193:14d:2026-11-14';
const GLOBEX_ID = '0000051143:14d:2026-11-14';
const INITECH_ID = '0000789019:14d:2026-11-14';

function cluster(overrides: Partial<Form4ClusterSummary> & Pick<Form4ClusterSummary, 'clusterId'>): Form4ClusterSummary {
  return {
    issuerCik: '0000320193',
    ticker: 'ACME',
    issuerName: 'Acme Corp',
    window: '14d',
    windowStartDate: '2026-11-01',
    windowEndDate: '2026-11-14',
    asOfAcceptanceTime: '2026-11-14T21:30:00.000Z',
    status: 'verified',
    distinctOfficerCount: 2,
    totalPurchaseCount: 3,
    totalShares: 5_000,
    totalUsd: 250_000,
    officerTitles: ['Chief Executive Officer', 'Chief Financial Officer'],
    footnoteVerifiedOpenMarket: false,
    openMarketVerifiedCount: 0,
    withheldTradeCount: 0,
    withheldReasons: [],
    amendmentReconciledCount: 0,
    latestFilingDate: '2026-11-13',
    latestAcceptanceTime: '2026-11-13T20:00:00.000Z',
    latestEdgarUrl: `${EDGAR}/320193/000190000126000050/`,
    ...overrides,
  };
}

const ACME = cluster({
  clusterId: ACME_ID,
  footnoteVerifiedOpenMarket: true,
  openMarketVerifiedCount: 1,
  withheldTradeCount: 1,
  withheldReasons: ['unattributed_joint_filing'],
  amendmentReconciledCount: 1,
});

const GLOBEX = cluster({
  clusterId: GLOBEX_ID,
  issuerCik: '0000051143',
  ticker: 'GLBX',
  issuerName: 'Globex Holdings',
  status: 'withheld',
  distinctOfficerCount: 0,
  totalPurchaseCount: 0,
  totalShares: 0,
  totalUsd: 0,
  officerTitles: ['General Counsel'],
  withheldTradeCount: 2,
  withheldReasons: ['withheld_ambiguous_amendment'],
  amendmentReconciledCount: 1,
  latestEdgarUrl: `${EDGAR}/51143/000110465926000456/`,
});

const INITECH = cluster({
  clusterId: INITECH_ID,
  issuerCik: '0000789019',
  ticker: 'INTC',
  issuerName: 'Initech Inc',
  distinctOfficerCount: 4,
  totalPurchaseCount: 5,
  totalShares: 20_000,
  totalUsd: 900_000,
  officerTitles: ['Chief Operating Officer'],
  latestEdgarUrl: `${EDGAR}/789019/000078901926000010/`,
});

const ALL = [ACME, GLOBEX, INITECH];

function officer(overrides: Partial<ClusterOfficerSummary> & Pick<ClusterOfficerSummary, 'officerCik' | 'officerName'>): ClusterOfficerSummary {
  return {
    officerRelationships: ['OFFICER'],
    officerTitle: null,
    tradeCount: 1,
    totalShares: 1_000,
    totalUsd: 50_000,
    avgPricePerShare: 50,
    firstTransDate: '2026-11-03',
    lastTransDate: '2026-11-03',
    meetsBuyerThreshold: true,
    footnoteVerifiedOpenMarket: false,
    latestEdgarUrl: `${EDGAR}/320193/000190000126000040/`,
    ...overrides,
  };
}

function trade(overrides: Partial<Form4AttributedTrade> & Pick<Form4AttributedTrade, 'tradeId' | 'transDate'>): Form4AttributedTrade {
  return {
    accession: '0001900001-26-000040',
    formType: '4',
    issuerCik: '0000320193',
    issuerName: 'Acme Corp',
    ticker: 'ACME',
    filingDate: '2026-11-06',
    edgarAcceptanceTime: '2026-11-06T20:00:00.000Z',
    timestampPrecision: 'acceptance_datetime',
    transCode: 'P',
    shares: 1_000,
    pricePerShare: 50,
    totalUsd: 50_000,
    planStatus: 'no_plan_indicated',
    tradeStatus: 'attributed',
    statusReason: 'Officer purchase with no 10b5-1 plan indicated; counted toward the cluster.',
    officerCik: '0001900001',
    officerName: 'Jane Roe',
    officerRelationships: ['DIRECTOR', 'OFFICER'],
    officerTitle: 'Chief Executive Officer',
    isJointFiling: false,
    directOrIndirect: 'D',
    natureOfOwnership: null,
    footnoteVerifiedOpenMarket: false,
    openMarketEvidence: null,
    reconciliationAction: 'initial',
    reconciliationNote: null,
    supersededByAccession: null,
    edgarUrl: `${EDGAR}/320193/000190000126000040/`,
    ...overrides,
  };
}

const OPEN_MARKET_TEXT = 'The shares were purchased in open market transactions on the Nasdaq Global Select Market.';
const CORRECTION_TEXT = 'This amendment is being filed to correct the number of shares reported in Table I.';
const AMBIGUOUS_TEXT = 'This amendment reports additional information regarding the transactions.';

const ACME_RECONCILIATION: Form4ReconciliationRecord = {
  id: 'rec-acme-1',
  amendmentAccession: '0001900001-26-000045',
  originalAccession: '0001900001-26-000040',
  issuerCik: '0000320193',
  dateOfOrigSub: '2026-11-06',
  ownerSetKey: '0001900001',
  amendmentLineId: 'line-a1',
  targetLineId: 'line-o1',
  action: 'correct',
  evidenceText: CORRECTION_TEXT,
  reason: 'The amendment says it corrects the share count reported on the original Form 4.',
};

const ACME_DETAIL: Form4ClusterDetail = {
  cluster: ACME,
  officers: [
    officer({
      officerCik: '0001900001',
      officerName: 'Jane Roe',
      officerRelationships: ['DIRECTOR', 'OFFICER'],
      officerTitle: 'Chief Executive Officer',
      tradeCount: 2,
      totalShares: 3_000,
      totalUsd: 150_000,
      avgPricePerShare: 50,
      firstTransDate: '2026-11-03',
      lastTransDate: '2026-11-05',
      footnoteVerifiedOpenMarket: true,
    }),
    officer({
      officerCik: '0001900002',
      officerName: 'John Smith',
      officerTitle: 'Chief Financial Officer',
      tradeCount: 1,
      totalShares: 2_000,
      totalUsd: 100_000,
      avgPricePerShare: 50,
      firstTransDate: '2026-11-10',
      lastTransDate: '2026-11-10',
      latestEdgarUrl: `${EDGAR}/320193/000190000226000050/`,
    }),
  ],
  trades: [
    trade({
      tradeId: 't-joint',
      transDate: '2026-11-12',
      accession: '0001900003-26-000060',
      officerCik: null,
      officerName: null,
      officerRelationships: [],
      officerTitle: null,
      isJointFiling: true,
      shares: 500,
      pricePerShare: 48,
      totalUsd: 24_000,
      tradeStatus: 'unattributed_joint_filing',
      statusReason: 'Filed jointly by two reporting owners; the filing does not say which one bought the shares.',
    }),
    trade({
      tradeId: 't-jane-1',
      transDate: '2026-11-03',
      footnoteVerifiedOpenMarket: true,
      openMarketEvidence: OPEN_MARKET_TEXT,
    }),
    trade({
      tradeId: 't-jane-2',
      transDate: '2026-11-05',
      formType: '4/A',
      accession: '0001900001-26-000045',
      shares: 2_000,
      totalUsd: 100_000,
      reconciliationAction: 'correct',
      reconciliationNote: 'Share count corrected from 1,800 to 2,000 by the amendment.',
    }),
    trade({
      tradeId: 't-john-1',
      transDate: '2026-11-10',
      accession: '0001900002-26-000050',
      officerCik: '0001900002',
      officerName: 'John Smith',
      officerRelationships: ['OFFICER'],
      officerTitle: 'Chief Financial Officer',
      shares: 2_000,
      totalUsd: 100_000,
    }),
  ],
  reconciliations: [ACME_RECONCILIATION],
};

const GLOBEX_DETAIL: Form4ClusterDetail = {
  cluster: GLOBEX,
  officers: [],
  trades: [
    trade({
      tradeId: 't-globex-1',
      transDate: '2026-11-04',
      accession: '0001104659-26-000456',
      formType: '4/A',
      issuerCik: '0000051143',
      issuerName: 'Globex Holdings',
      ticker: 'GLBX',
      officerCik: '0001800001',
      officerName: 'Ann Lee',
      officerRelationships: ['OFFICER'],
      officerTitle: 'General Counsel',
      tradeStatus: 'withheld_ambiguous_amendment',
      statusReason: 'The amendment does not say whether it adds a purchase or corrects one already reported.',
      reconciliationAction: 'withheld_ambiguous_amendment',
      reconciliationNote: 'Held back until the filer clarifies the amendment.',
      edgarUrl: `${EDGAR}/51143/000110465926000456/`,
    }),
  ],
  reconciliations: [
    {
      ...ACME_RECONCILIATION,
      id: 'rec-globex-1',
      amendmentAccession: '0001104659-26-000456',
      originalAccession: '0001104659-26-000400',
      issuerCik: '0000051143',
      action: 'withheld_ambiguous_amendment',
      evidenceText: AMBIGUOUS_TEXT,
      reason: 'The amendment does not say whether it adds or corrects purchases, so they are held back.',
    },
  ],
};

function list(releaseId: string, clusters: Form4ClusterSummary[], window: ClusterWindow = '14d'): ApiEnvelope<ClustersListData> {
  const verified = clusters.filter((item) => item.status === 'verified');
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      window,
      summary: {
        totalClusters: clusters.length,
        verifiedClusters: verified.length,
        withheldClusters: clusters.length - verified.length,
        totalOfficers: verified.reduce((total, item) => total + item.distinctOfficerCount, 0),
        totalUsd: verified.reduce((total, item) => total + item.totalUsd, 0),
        openMarketVerifiedClusters: verified.filter((item) => item.footnoteVerifiedOpenMarket).length,
      },
      availableTitles: [...new Set(ALL.flatMap((item) => item.officerTitles))].sort(),
      clusters,
    },
  };
}

/** Mirrors the API's filters closely enough for the UI tests. */
function filtered(url: URL): Form4ClusterSummary[] {
  const q = url.searchParams.get('q')?.toLowerCase();
  const status = url.searchParams.get('status');
  const title = url.searchParams.get('title');
  return ALL.filter(
    (item) =>
      (!q ||
        [item.issuerName, item.ticker ?? '', item.issuerCik, ...item.officerTitles].some((text) =>
          text.toLowerCase().includes(q),
        )) &&
      (!status || item.status === status) &&
      (!title || item.officerTitles.includes(title)),
  );
}

function listFor(releaseId: string) {
  return (url: URL) => json(list(releaseId, filtered(url), (url.searchParams.get('window') ?? '14d') as ClusterWindow));
}

const NO_RELEASE = { error: 'no_release_published', message: 'No release has been published yet.' } as const;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

type Handler = (url: URL) => Response | Promise<Response>;

function detailFor(url: URL): Response {
  const id = decodeURIComponent(url.pathname.slice('/api/clusters/'.length));
  const releaseId = url.searchParams.get('releaseId') ?? 'rel-a';
  const data = id === ACME_ID ? ACME_DETAIL : id === GLOBEX_ID ? GLOBEX_DETAIL : null;
  if (!data) return json({ error: 'cluster_not_found', clusterId: id, message: 'Not found.' }, 404);
  return json({ releaseId, builtAt: BUILT_AT, data });
}

function stubApi(handlers: { clusters: Handler; detail?: Handler; current: Handler }) {
  const calls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
      calls.push(url);
      if (url.pathname === '/api/clusters') return handlers.clusters(url);
      if (url.pathname.startsWith('/api/clusters/')) return (handlers.detail ?? detailFor)(url);
      if (url.pathname === '/api/health') return handlers.current(url);
      return json({ error: 'not_found' }, 404);
    }),
  );
  return {
    listCalls: () => calls.filter((url) => url.pathname === '/api/clusters'),
    detailCalls: () => calls.filter((url) => url.pathname.startsWith('/api/clusters/')),
  };
}

const current = (releaseId: string) => () => json(health(releaseId));

function renderClusters(path = '/clusters') {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const appDefaults = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...appDefaults, retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

function issuerOrder(): string[] {
  return screen.getAllByTestId('cluster-row').map((row) => row.querySelector('.issuer')!.textContent!);
}

function header(name: string): HTMLElement {
  return screen.getByRole('button', { name }).closest('th')!;
}

async function selectCluster(issuer: string) {
  const rows = await screen.findAllByTestId('cluster-row');
  fireEvent.click(rows.find((row) => row.textContent?.includes(issuer))!);
  await waitFor(() => within(screen.getByTestId('cluster-audit-drawer')).getByRole('heading', { name: issuer }));
  return screen.getByTestId('cluster-audit-drawer');
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('/clusters table', () => {
  it('renders the honest heading, KPI strip and verified and withheld rows sorted by value', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    renderClusters();

    expect(await screen.findAllByTestId('cluster-row')).toHaveLength(3);
    expect(screen.getByRole('heading', { level: 1, name: 'Form 4 officer purchase clusters' })).toBeTruthy();
    expect(document.body.textContent).toContain(
      'Reported officer purchases (no plan indicated). SEC Transaction Code P includes private purchases',
    );

    const kpis = screen.getByLabelText('Cluster summary');
    expect(kpis.textContent).toContain('Clusters3');
    expect(kpis.textContent).toContain('Verified2');
    expect(kpis.textContent).toContain('Withheld1');
    expect(kpis.textContent).toContain('Officer counts summed6');
    expect(kpis.textContent).toContain('Reported value$1,150,000');
    expect(kpis.textContent).toContain('Open-market verified1');

    // Default sort: total value, largest first.
    expect(issuerOrder()).toEqual(['Initech Inc', 'Acme Corp', 'Globex Holdings']);
    expect(header('Total value').getAttribute('aria-sort')).toBe('descending');
    expect(header('Issuer').getAttribute('aria-sort')).toBe('none');
  });

  it('reorders rows when sortable headers are clicked and updates aria-sort', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    renderClusters();
    await screen.findAllByTestId('cluster-row');

    fireEvent.click(screen.getByRole('button', { name: 'Total value' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Globex Holdings', 'Acme Corp', 'Initech Inc']);
      expect(header('Total value').getAttribute('aria-sort')).toBe('ascending');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Total value' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Initech Inc', 'Acme Corp', 'Globex Holdings']);
      expect(header('Total value').getAttribute('aria-sort')).toBe('descending');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Officers' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Initech Inc', 'Acme Corp', 'Globex Holdings']);
      expect(header('Officers').getAttribute('aria-sort')).toBe('descending');
      expect(header('Total value').getAttribute('aria-sort')).toBe('none');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Officers' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Globex Holdings', 'Acme Corp', 'Initech Inc']);
      expect(header('Officers').getAttribute('aria-sort')).toBe('ascending');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Issuer' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Acme Corp', 'Globex Holdings', 'Initech Inc']);
      expect(header('Issuer').getAttribute('aria-sort')).toBe('ascending');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Issuer' }));
    await waitFor(() => {
      expect(issuerOrder()).toEqual(['Initech Inc', 'Globex Holdings', 'Acme Corp']);
      expect(header('Issuer').getAttribute('aria-sort')).toBe('descending');
    });

    // The source column is a link, not a sort control.
    expect(screen.queryByRole('button', { name: 'Source' })).toBeNull();
  });

  it('renders explicit plan, withheld and open-market badges and never a starred zero', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    renderClusters();
    const rows = await screen.findAllByTestId('cluster-row');

    const acme = rows.find((row) => row.textContent?.includes('Acme Corp'))!;
    expect(within(acme).getByTestId('badge-plan-status').textContent).toBe('No plan indicated');
    expect(within(acme).getByTestId('badge-open-market').textContent).toBe('Open-market verified');
    expect(within(acme).getByTestId('badge-withheld-count').textContent).toBe('+1 withheld');
    expect(acme.textContent).toContain('2 officers');
    expect(acme.textContent).toContain('$250,000');
    expect(acme.textContent).toContain('5,000');
    expect(acme.textContent).toContain('Chief Executive Officer, Chief Financial Officer');
    expect(acme.textContent).toContain('Nov 1 – Nov 14, 2026');
    expect(acme.textContent).toContain('Latest filed Nov 13, 2026');
    const link = within(acme).getByRole('link', { name: 'SEC EDGAR ↗' });
    expect(link.getAttribute('href')).toBe(ACME.latestEdgarUrl);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');

    const globex = rows.find((row) => row.textContent?.includes('Globex Holdings'))!;
    expect(within(globex).getByTestId('badge-withheld').textContent).toBe('Withheld');
    expect(within(globex).queryByTestId('badge-plan-status')).toBeNull();
    expect(within(globex).queryByTestId('badge-open-market')).toBeNull();
    expect(globex.textContent).toContain('Form 4: amendment or copies unclear');
    const cells = globex.querySelectorAll('td');
    expect(cells[1]!.textContent).toBe('Withheld');
    expect(cells[2]!.textContent).toBe('Withheld');
    expect(cells[3]!.textContent).toBe('Withheld');
    expect(globex.textContent).not.toContain('$0');
    expect(globex.textContent).not.toContain('0 officers');

    const initech = rows.find((row) => row.textContent?.includes('Initech Inc'))!;
    expect(within(initech).queryByTestId('badge-open-market')).toBeNull();
    expect(within(initech).queryByTestId('badge-withheld-count')).toBeNull();

    expect(document.body.textContent).not.toContain('0*');
  });
});

describe('/clusters filters', () => {
  it('sends window, status, officer title and search to /api/clusters and keeps them in the URL', async () => {
    const api = stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    const { router } = renderClusters();
    await screen.findAllByTestId('cluster-row');

    const first = api.listCalls()[0]!;
    expect(first.searchParams.get('window')).toBe('14d');
    expect(first.searchParams.get('releaseId')).toBeNull();
    const windowGroup = screen.getByRole('group', { name: 'Purchase window' });
    expect(within(windowGroup).getByRole('button', { name: '14 days' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(within(windowGroup).getByRole('button', { name: '30 days' }));
    await waitFor(() => expect(api.listCalls().at(-1)!.searchParams.get('window')).toBe('30d'));
    expect(api.listCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    expect(router.state.location.search.window).toBe('30d');
    await waitFor(() => expect(screen.getByText(/shown, 30-day window/)).toBeTruthy());

    fireEvent.click(within(windowGroup).getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(api.listCalls().at(-1)!.searchParams.get('window')).toBe('7d'));

    fireEvent.click(within(screen.getByRole('group', { name: 'Cluster status' })).getByRole('button', { name: 'Verified' }));
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(2));
    expect(api.listCalls().at(-1)!.searchParams.get('status')).toBe('verified');
    expect(api.listCalls().at(-1)!.searchParams.get('window')).toBe('7d');

    const titleSelect = screen.getByRole('combobox', { name: 'Officer title' }) as HTMLSelectElement;
    expect([...titleSelect.options].map((option) => option.text)).toEqual([
      'All officer titles',
      'Chief Executive Officer',
      'Chief Financial Officer',
      'Chief Operating Officer',
      'General Counsel',
    ]);
    fireEvent.change(titleSelect, { target: { value: 'Chief Financial Officer' } });
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    expect(api.listCalls().at(-1)!.searchParams.get('title')).toBe('Chief Financial Officer');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search clusters' }), { target: { value: 'acme' } });
    await waitFor(() => expect(api.listCalls().at(-1)!.searchParams.get('q')).toBe('acme'));
    const last = api.listCalls().at(-1)!;
    expect(Object.fromEntries(last.searchParams)).toEqual({
      releaseId: 'rel-a',
      window: '7d',
      q: 'acme',
      title: 'Chief Financial Officer',
      status: 'verified',
    });
    expect(router.state.location.search).toMatchObject({
      window: '7d',
      status: 'verified',
      title: 'Chief Financial Officer',
      q: 'acme',
    });
  });
});

describe('/clusters audit drawer', () => {
  it('opens the drawer with officers, trades, reconciliations and SEC EDGAR links', async () => {
    const api = stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    const { router } = renderClusters();

    const drawer = await selectCluster('Acme Corp');
    const call = api.detailCalls().at(-1)!;
    expect(decodeURIComponent(call.pathname)).toBe(`/api/clusters/${ACME_ID}`);
    expect(call.searchParams.get('releaseId')).toBe('rel-a');
    expect(router.state.location.search.cluster).toBe(ACME_ID);
    const acmeRow = screen.getAllByTestId('cluster-row').find((row) => row.textContent?.includes('Acme Corp'))!;
    expect(acmeRow.getAttribute('aria-selected')).toBe('true');

    expect(drawer.textContent).toContain('0000320193');
    expect(drawer.textContent).toContain('Nov 1 – Nov 14, 2026');
    expect(drawer.textContent).toContain('As of SEC acceptance');
    expect(within(drawer).getAllByTestId('badge-plan-status')[0]!.textContent).toBe('No plan indicated');
    const latest = within(drawer).getByRole('link', { name: 'View latest filing on SEC EDGAR ↗' });
    expect(latest.getAttribute('href')).toBe(ACME.latestEdgarUrl);

    const callout = within(drawer).getByTestId('withheld-callout');
    expect(callout.textContent).toContain('Some purchases are withheld');
    expect(callout.textContent).toContain('does not show which officer made the purchase');
    expect(callout.textContent).toContain('1 purchase is withheld');

    const officers = within(drawer).getAllByTestId('officer-row');
    expect(officers).toHaveLength(2);
    expect(officers[0]!.textContent).toContain('Jane Roe');
    expect(officers[0]!.textContent).toContain('Director, Officer, Chief Executive Officer');
    expect(officers[0]!.textContent).toContain('Purchases2');
    expect(officers[0]!.textContent).toContain('Shares3,000');
    expect(officers[0]!.textContent).toContain('Value$150,000');
    expect(officers[0]!.textContent).toContain('Avg. price$50.00');
    expect(officers[0]!.textContent).toContain('Nov 3 – Nov 5, 2026');
    expect(within(officers[0]!).getByTestId('badge-open-market')).toBeTruthy();
    expect(officers[1]!.textContent).toContain('Officer, Chief Financial Officer');
    expect(within(officers[1]!).queryByTestId('badge-open-market')).toBeNull();

    const trades = within(drawer).getAllByTestId('trade-row');
    expect(trades.map((row) => row.getAttribute('data-trade-status'))).toEqual([
      'attributed',
      'attributed',
      'attributed',
      'unattributed_joint_filing',
    ]);
    expect(trades[0]!.textContent).toContain('Nov 3, 2026');
    expect(trades[0]!.textContent).toContain('$50.00');
    expect(trades[0]!.textContent).toContain('$50,000');
    expect(within(trades[0]!).getByTestId('trade-open-market-evidence').textContent).toContain(OPEN_MARKET_TEXT);
    expect(trades[1]!.textContent).toContain('4/A');
    expect(within(trades[1]!).getByTestId('trade-reconciliation-note').textContent).toBe(
      'Corrected by 4/A: Share count corrected from 1,800 to 2,000 by the amendment.',
    );
    // The usual answers are not repeated on every trade.
    expect(within(trades[2]!).queryByTestId('badge-trade-status')).toBeNull();
    expect(within(trades[2]!).queryByTestId('badge-plan-status')).toBeNull();
    expect(trades[3]!.textContent).toContain('Joint filing: buyer not clear');
    expect(within(trades[3]!).getByTestId('badge-trade-status').textContent).toBe('Withheld: joint filing');
    expect(trades[3]!.textContent).toContain('does not say which one bought the shares');

    const reconciliation = within(drawer).getByTestId('reconciliation-section');
    const record = within(reconciliation).getByTestId('reconciliation-row');
    expect(within(record).getByTestId('badge-reconciliation').textContent).toBe('Corrected by 4/A');
    expect(record.textContent).toContain('0001900001-26-000045');
    expect(record.textContent).toContain('amends 0001900001-26-000040');
    expect(record.textContent).toContain(CORRECTION_TEXT);

    const links = within(drawer).getAllByRole('link');
    expect(links.length).toBeGreaterThanOrEqual(7);
    for (const link of links) {
      expect(new URL(link.getAttribute('href')!).hostname).toBe('www.sec.gov');
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }

    fireEvent.click(within(drawer).getByRole('button', { name: 'Close cluster audit' }));
    await waitFor(() => expect(screen.queryByTestId('cluster-audit-drawer')).toBeNull());
    expect(router.state.location.search.cluster).toBeUndefined();
  });

  it('opens a withheld cluster from the keyboard and explains why nothing is counted', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    renderClusters();
    const rows = await screen.findAllByTestId('cluster-row');

    fireEvent.keyDown(rows.find((row) => row.textContent?.includes('Globex Holdings'))!, { key: 'Enter' });
    await waitFor(() =>
      within(screen.getByTestId('cluster-audit-drawer')).getByRole('heading', { name: 'Globex Holdings' }),
    );
    const drawer = screen.getByTestId('cluster-audit-drawer');

    expect(within(drawer).getByTestId('badge-withheld').textContent).toBe('Withheld');
    const callout = within(drawer).getByTestId('withheld-callout');
    expect(callout.textContent).toContain('This cluster is withheld');
    expect(callout.textContent).toContain('It is unclear what was purchased, or by whom. Either the wording of a Form 4/A amendment or the order of the filings leaves open what it changes, or two copies of a filing disagree. What this affects is held back');
    expect(callout.textContent).toContain('2 purchases are withheld');
    expect(drawer.textContent).toContain('OfficersWithheld');
    expect(drawer.textContent).toContain('Reported valueWithheld');
    expect(drawer.textContent).toContain('No purchases in this window could be credited to a single officer.');

    const tradeRow = within(drawer).getByTestId('trade-row');
    expect(within(tradeRow).getByTestId('badge-trade-status').textContent).toBe('Withheld: unclear filing');
    expect(tradeRow.textContent).toContain('Ann Lee');
    expect(tradeRow.textContent).toContain('Officer, General Counsel');

    const record = within(drawer).getByTestId('reconciliation-row');
    expect(within(record).getByTestId('badge-reconciliation').textContent).toBe('Withheld (amendment or copies unclear)');
    expect(record.textContent).toContain(AMBIGUOUS_TEXT);

    expect(document.body.textContent).not.toContain('0*');
  });

  it('withholds totals and cluster-level open-market badge even when a withheld cluster has partial attributed trades', async () => {
    const partialWithheld: Form4ClusterSummary = {
      ...GLOBEX,
      distinctOfficerCount: 1,
      totalPurchaseCount: 1,
      totalShares: 800,
      totalUsd: 40_000,
      footnoteVerifiedOpenMarket: true,
      openMarketVerifiedCount: 1,
    };
    const partialDetail: Form4ClusterDetail = {
      ...GLOBEX_DETAIL,
      cluster: partialWithheld,
      officers: [ACME_DETAIL.officers[1]!],
    };
    stubApi({
      clusters: () => json(list('rel-a', [partialWithheld])),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: partialDetail }),
      current: current('rel-a'),
    });
    renderClusters();

    const row = (await screen.findAllByTestId('cluster-row'))[0]!;
    const cells = within(row).getAllByRole('cell');
    expect(cells[1]!.textContent).toBe('Withheld');
    expect(cells[2]!.textContent).toBe('Withheld');
    expect(cells[3]!.textContent).toBe('Withheld');
    expect(within(row).queryByTestId('badge-open-market')).toBeNull();

    const drawer = await selectCluster('Globex Holdings');
    expect(drawer.textContent).toContain('OfficersWithheld');
    expect(drawer.textContent).toContain('PurchasesWithheld');
    expect(drawer.textContent).toContain('SharesWithheld');
    expect(drawer.textContent).toContain('Reported valueWithheld');
    expect(within(drawer).queryByTestId('badge-open-market')).toBeNull();
  });

  it('shows a not-found message when the cluster is not in the snapshot', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    renderClusters(`/clusters?cluster=${encodeURIComponent('0000000001:14d:2026-11-14')}`);

    const drawer = await screen.findByTestId('cluster-audit-drawer');
    await waitFor(() => expect(drawer.textContent).toContain('This cluster is not in the current snapshot'));
  });
});

describe('a linked cluster', () => {
  const ACME_30D = cluster({ clusterId: '0000320193:30d:2026-11-14', window: '30d', windowStartDate: '2026-10-16' });
  const LINK = `cluster=${encodeURIComponent(ACME_30D.clusterId)}`;
  /** Acme has a cluster in the 30-day window only. */
  const stubLong = (evicted?: string) => {
    const denied = (url: URL) => url.searchParams.get('releaseId') === evicted
      && json({ error: 'release_evicted', currentReleaseId: 'rel-a', message: 'This snapshot is no longer available.' }, 409);
    return stubApi({
      clusters: (url) => {
        const window = (url.searchParams.get('window') ?? '14d') as ClusterWindow;
        return (evicted && denied(url)) || json(list('rel-a', window === '30d' ? [ACME_30D] : window === '14d' ? [INITECH] : [], window));
      },
      detail: (url) => (evicted && denied(url)) || (url.pathname.endsWith(encodeURIComponent(ACME_30D.clusterId))
        ? json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...ACME_DETAIL, cluster: ACME_30D } }) : detailFor(url)),
      current: () => json(health('rel-a', { servedSequence: 2 })),
    });
  };
  const pressed = () => within(screen.getByRole('group', { name: 'Purchase window', hidden: true }))
    .getAllByRole('button', { hidden: true }).filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent);
  const audited = async () => {
    const drawer = await screen.findByTestId('cluster-audit-drawer');
    await waitFor(() => within(drawer).getByRole('heading', { name: 'Acme Corp' }));
    return drawer;
  };

  it('decides the window when the address has none, also after its audit is closed', async () => {
    const api = stubLong();
    const { router } = renderClusters(`/clusters?${LINK}`);
    await audited();
    expect([pressed(), issuerOrder()]).toEqual([['30 days'], ['Acme Corp']]);
    fireEvent.click(screen.getByRole('button', { name: 'Close cluster audit' }));
    await waitFor(() => expect(screen.queryByTestId('cluster-audit-drawer')).toBeNull());
    await waitFor(() => expect(router.state.status).toBe('idle'));
    expect([pressed(), issuerOrder()]).toEqual([['30 days'], ['Acme Corp']]);
    expect(router.state.location.search).toEqual({ window: '30d' });
    // The default window was never asked for, and Back leaves the page.
    expect(new Set(api.listCalls().map((url) => url.searchParams.get('window')))).toEqual(new Set(['30d']));
    expect(router.history.length).toBe(2);
  });

  it.each(['7d', '14d'])('does not open over the %s window that the address names itself', async (window) => {
    const api = stubLong();
    renderClusters(`/clusters?window=${window}&${LINK}`);
    await waitFor(() => expect(screen.getByTestId('snapshot-pill').textContent).toContain('rel-a'));
    if (window === '14d') expect(issuerOrder()).toEqual(['Initech Inc']);
    else await screen.findByTestId('empty-no-clusters');
    expect(screen.queryByTestId('cluster-audit-drawer')).toBeNull();
    expect(api.detailCalls()).toEqual([]);
  });

  it('keeps the default window out of the address when it is opened from the table', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    const { router } = renderClusters();
    await selectCluster('Acme Corp');
    expect(router.state.location.search).toEqual({ cluster: ACME_ID });
  });

  it.each([
    ['', { cluster: ACME_30D.clusterId, window: '30d' }, '30 days', 'Acme Corp'],
    ['&window=14d', { window: '14d' }, '14 days', 'Initech Inc'],
  ] as const)('opens in the same way when its snapshot is gone and the latest is loaded (%s)', async (extra, search, window, issuer) => {
    const api = stubLong('rel-z');
    const { router } = renderClusters(`/clusters?${LINK}&releaseId=rel-z${extra}`);
    const card = await screen.findByTestId('snapshot-closed');
    const before = api.listCalls().length;
    fireEvent.click(within(card).getByRole('button', { name: 'Load latest data' }));
    if (extra === '') await audited();
    await waitFor(() => expect(issuerOrder()).toEqual([issuer]));
    await waitFor(() => expect(router.state.location.search).toEqual(search));
    expect(pressed()).toEqual([window]);
    expect(Boolean(screen.queryByTestId('cluster-audit-drawer'))).toBe(extra === '');
    // The rows read for the load are the ones on screen.
    expect(api.listCalls()).toHaveLength(before + 1);
  });
});

describe('/clusters edge states', () => {
  it('shows onboarding when no release has been published (503)', async () => {
    stubApi({ clusters: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderClusters();

    const card = await screen.findByTestId('empty-no-release');
    expect(card.textContent).toContain('No filings are available right now');
    expect(card.textContent).not.toContain('pnpm');
    expect(screen.queryByTestId('clusters-table')).toBeNull();
  });

  it('shows a clean empty card when the window has no clusters', async () => {
    stubApi({ clusters: () => json(list('rel-a', [])), current: current('rel-a') });
    renderClusters();

    const card = await screen.findByTestId('empty-no-clusters');
    expect(card.textContent).toContain('No officer purchase clusters in this window');
    expect(card.textContent).toContain('14 days');
    expect(screen.queryByTestId('clusters-table')).toBeNull();
  });

  it('lists active filters when nothing matches and restores rows on "Clear filters"', async () => {
    stubApi({ clusters: listFor('rel-a'), current: current('rel-a') });
    const { router } = renderClusters('/clusters?q=zzz&status=withheld&title=General%20Counsel&window=30d');

    const empty = await screen.findByTestId('empty-no-matches');
    expect(empty.textContent).toContain('No clusters match these filters');
    expect(empty.textContent).toContain('Search “zzz”');
    expect(empty.textContent).toContain('Status: Withheld');
    expect(empty.textContent).toContain('Officer title: General Counsel');
    expect((screen.getByRole('searchbox', { name: 'Search clusters' }) as HTMLInputElement).value).toBe('zzz');

    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findAllByTestId('cluster-row')).toHaveLength(3);
    expect(router.state.location.search.q).toBeUndefined();
    expect(router.state.location.search.status).toBeUndefined();
    expect(router.state.location.search.title).toBeUndefined();
    // The window is a view setting, not a filter: it survives the reset.
    expect(router.state.location.search.window).toBe('30d');
    expect((screen.getByRole('searchbox', { name: 'Search clusters' }) as HTMLInputElement).value).toBe('');
  });

  it('shows a refresh banner on 409 that keeps filters and the selected cluster, then loads the latest snapshot', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      currentReleaseId: 'rel-c',
      message: 'This snapshot is no longer available.',
    };
    const api = stubApi({
      clusters: (url) => {
        const releaseId = url.searchParams.get('releaseId');
        const q = url.searchParams.get('q');
        if (releaseId === 'rel-a' && q) return json(conflict, 409);
        if (releaseId === 'rel-c' || (releaseId === null && q)) return listFor('rel-c')(url);
        return listFor('rel-a')(url);
      },
      current: current('rel-c'),
    });
    const { router } = renderClusters('/clusters?status=verified');

    await selectCluster('Acme Corp');
    expect(api.detailCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');

    const searchBox = screen.getByRole('searchbox', { name: 'Search clusters' }) as HTMLInputElement;
    fireEvent.change(searchBox, { target: { value: 'acme' } });

    const banner = await screen.findByTestId('banner-release-expired');
    expect(banner.textContent).toContain('Your search and filters are kept.');
    expect(api.listCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    expect(searchBox.value).toBe('acme');
    expect(screen.queryByLabelText('Cluster summary')).toBeNull();
    expect(within(screen.getByTestId('cluster-audit-drawer')).getByRole('heading', { name: 'Acme Corp' })).toBeTruthy();
    expect(router.state.location.search).toMatchObject({ q: 'acme', status: 'verified', cluster: ACME_ID });

    fireEvent.click(within(banner).getByRole('button', { name: 'Load latest data' }));

    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    const latest = api.listCalls().at(-1)!;
    expect(latest.searchParams.get('releaseId')).toBe('rel-c');
    expect(latest.searchParams.get('q')).toBe('acme');
    expect(latest.searchParams.get('status')).toBe('verified');
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    await waitFor(() => expect(api.detailCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-c'));
    expect(within(screen.getByTestId('cluster-audit-drawer')).getByRole('heading', { name: 'Acme Corp' })).toBeTruthy();
    expect(router.state.location.search).toMatchObject({ q: 'acme', status: 'verified', cluster: ACME_ID });
  });

  it('loads the list and selection before leaving a closed snapshot, without a cluster that is gone', async () => {
    const evicted: ReleaseConflictResponse = { error: 'release_evicted', currentReleaseId: 'rel-c', message: 'This snapshot is no longer available.' };
    const pinned = (url: URL, answer: (url: URL) => Response) => url.searchParams.get('releaseId') === 'rel-a' ? json(evicted, 409) : answer(url);
    const api = stubApi({
      clusters: (url) => pinned(url, (at) => listFor('rel-c')(at) as Response),
      detail: (url) => pinned(url, detailFor),
      current: () => json(health('rel-c', { servedSequence: 2 })),
    });
    const { router } = renderClusters('/clusters?releaseId=rel-a&q=acme&cluster=gone');
    const card = await screen.findByTestId('snapshot-closed');
    const before = api.detailCalls().length;
    fireEvent.click(within(card).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(screen.getAllByTestId('cluster-row')).toHaveLength(1));
    await waitFor(() => expect(router.state.location.search).toEqual({ q: 'acme' }));
    expect(api.listCalls().filter((url) => url.searchParams.get('releaseId') === 'rel-c')).toHaveLength(1);
    expect(api.detailCalls().slice(before).map((url) => decodeURIComponent(url.pathname.split('/').at(-1)!))).toEqual(['gone']);
  });
});

it('separates filtered verified value from all issuers in the same window', async () => {
  const snapshot = list('rel-a', ALL);
  snapshot.data.clusters = [ACME];
  stubApi({ clusters: () => json(snapshot), current: current('rel-a') });
  renderClusters('/clusters?issuer=0000320193');
  const summary = await screen.findByLabelText('Cluster summary');
  expect(summary.querySelector('.breakdown__total')?.textContent).toBe('$250,000');
  expect(summary.textContent).toContain('14-day window');
  expect(summary.textContent).toContain('Totals for all issuers');
  expect(summary.textContent).toContain('$1,150,000');
  expect(summary.textContent).not.toContain('Other verified clusters');
});

it('keeps date-only Form 4 evidence local and distinguishes withheld value from zero', async () => {
  const data = { ...GLOBEX_DETAIL, trades: [trade({
    tradeId: 'dated', transDate: '2026-11-13', filingDate: '2026-11-14',
    timestampPrecision: 'filing_date', edgarAcceptanceTime: GLOBEX_DETAIL.cluster.asOfAcceptanceTime,
    edgarUrl: 'urn:activist-radar:sample:dated',
  })] };
  stubApi({ clusters: listFor('rel-a'), detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data }),
    current: () => json(health('rel-a', { sourceMode: 'sample_fixtures' })) });
  renderClusters('/clusters?status=withheld');
  const drawer = await selectCluster('Globex Holdings');
  expect(screen.getByLabelText('Cluster summary').querySelector('.breakdown__total')?.textContent).toBe('No verified value');
  expect(drawer.textContent).toContain('Filing date only Nov 14, 2026');
  expect(drawer.textContent).toContain(data.trades[0]!.accession);
  expect(drawer.querySelector('a[href]')).toBeNull();
});

it('shows fractions of a share, and values below a dollar, as reported', async () => {
  const totals = { totalShares: 1_000.4, totalUsd: 50_000.4 };
  const data: Form4ClusterDetail = {
    ...ACME_DETAIL,
    cluster: { ...ACME, ...totals },
    officers: [officer({ officerCik: '0001900001', officerName: 'Jane Roe', totalShares: 0.4, totalUsd: 0.4 })],
    trades: [
      trade({ tradeId: 'part', transDate: '2026-11-03', shares: 0.4, pricePerShare: 1, totalUsd: 0.4 }),
      trade({ tradeId: 'long', transDate: '2026-11-04', shares: 12.34567, pricePerShare: 50, totalUsd: 617.28 }),
      trade({ tradeId: 'whole', transDate: '2026-11-05' }),
    ],
  };
  const summary = list('rel-a', [{ ...ACME, ...totals }]);
  stubApi({ clusters: () => json(summary), detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data }), current: current('rel-a') });
  renderClusters();
  const drawer = await selectCluster('Acme Corp');
  const cells = (name: string) => within(drawer).getAllByTestId('trade-row').map((row) => row.querySelector(`[data-label="${name}"]`)!.textContent);
  expect(cells('Shares')).toEqual(['0.4', '12.3457', '1,000']);
  expect(cells('Value')).toEqual(['$0.40', '$617', '$50,000']);
  expect(drawer.textContent).toContain('Shares1,000.4');
  expect(screen.getByTestId('cluster-row').textContent).toContain('1,000.4');
  expect(screen.getByTestId('cluster-row').textContent).toContain('$50,000');
});
