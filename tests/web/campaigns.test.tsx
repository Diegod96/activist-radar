// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { diffWords } from 'diff';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiEnvelope,
  CampaignDetail,
  CampaignExtraction,
  CampaignFiling,
  CampaignParagraph,
  CampaignsListData,
  CampaignSummary,
  FilingExhibit,
  ReleaseConflictResponse,
  ReportingPerson,
} from '../../src/shared/contracts.ts';
import { PENDING_CAMPAIGN_EXTRACTION } from '../../src/shared/contracts.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { formatFormLabel } from '../../src/web/format.ts';
import { health } from './helpers.ts';

vi.mock('diff', async (importActual) => {
  const actual = await importActual<typeof import('diff')>();
  return { ...actual, diffWords: vi.fn(actual.diffWords) };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BUILT_AT = '2026-12-06T14:05:00.000Z';
const SHA = 'a'.repeat(64);
const EDGAR = 'https://www.sec.gov/Archives/edgar/data';

const ACME_KEY = '0000320193:elm';
const GLOBEX_KEY = '0000051143:harbor';

function person(overrides: Partial<ReportingPerson>): ReportingPerson {
  return {
    name: 'Elm Partners LP',
    cik: '0001000001',
    aggregateAmountBeneficiallyOwned: 1_250_000,
    percentOfClass: 6.1,
    soleVotingPower: 0,
    sharedVotingPower: 1_250_000,
    soleDispositivePower: 0,
    sharedDispositivePower: 1_250_000,
    typeOfReportingPerson: ['PN'],
    ...overrides,
  };
}

function exhibit(overrides: Partial<FilingExhibit> & Pick<FilingExhibit, 'accession' | 'sequence' | 'docType'>): FilingExhibit {
  return {
    filename: `ex${overrides.sequence}.pdf`,
    description: null,
    edgarUrl: `${EDGAR}/320193/${overrides.accession.replaceAll('-', '')}/ex${overrides.sequence}.pdf`,
    kind: 'pdf',
    parseQuality: 'local_clean',
    parseState: 'clean',
    totalPages: 4,
    unresolvedScannedPages: [],
    complexFallbackPages: [],
    blockCount: 12,
    errorMessage: null,
    ...overrides,
  };
}

function filing(overrides: Partial<CampaignFiling> & Pick<CampaignFiling, 'accession' | 'amendmentNo'>): CampaignFiling {
  const initial = overrides.amendmentNo === 0;
  return {
    formType: initial ? 'SCHEDULE 13D' : 'SCHEDULE 13D/A',
    filingDate: '2026-01-05',
    edgarAcceptanceTime: '2026-01-05T16:30:00.000Z',
    previouslyFiledFlag: false,
    item4Text: '',
    classificationBranch: initial ? 'initial' : 'additive_supplement',
    classificationReason: '',
    resolvedTargetParagraphId: null,
    uncertaintyStateAfter: 'certain',
    extractionScopeAfter: 'full_current_state',
    reportingPersons: [],
    exhibits: [],
    edgarUrl: `${EDGAR}/320193/${overrides.accession.replaceAll('-', '')}/`,
    ...overrides,
  };
}

const ACME_ITEM4 = [
  'The Reporting Persons acquired the Shares for investment purposes.\nThey may engage with management.',
  'The Reporting Persons acquired the Shares for investment purposes.\nThey intend to nominate two directors.',
  'The Reporting Persons acquired the Shares because they believe the Shares are undervalued.\nThey intend to nominate two directors at the annual meeting.',
];

const ACME_FILINGS: CampaignFiling[] = [
  filing({
    accession: '0000921669-26-000100',
    amendmentNo: 0,
    filingDate: '2026-06-01',
    edgarAcceptanceTime: '2026-06-01T20:00:00.000Z',
    item4Text: ACME_ITEM4[0]!,
    reportingPersons: [person({ aggregateAmountBeneficiallyOwned: 1_000_000, percentOfClass: 5.2 })],
    exhibits: [exhibit({ accession: '0000921669-26-000100', sequence: '1', docType: 'EX-99.1', description: 'Joint filing agreement', kind: 'html', filename: 'ex99-1.htm' })],
  }),
  filing({
    accession: '0000921669-26-000200',
    amendmentNo: 1,
    filingDate: '2026-09-15',
    edgarAcceptanceTime: '2026-09-15T20:00:00.000Z',
    item4Text: ACME_ITEM4[1]!,
    classificationBranch: 'partial_restatement',
    reportingPersons: [person({ aggregateAmountBeneficiallyOwned: 1_100_000, percentOfClass: 5.7 })],
  }),
  filing({
    accession: '0000921669-26-000300',
    amendmentNo: 2,
    filingDate: '2026-11-30',
    edgarAcceptanceTime: '2026-11-30T21:02:00.000Z',
    item4Text: ACME_ITEM4[2]!,
    classificationBranch: 'partial_restatement',
    classificationReason: 'Amends the first paragraph of Item 4 and adds new text.',
    reportingPersons: [
      person({ name: 'Elm Partners LP', aggregateAmountBeneficiallyOwned: 1_250_000, percentOfClass: 6.1 }),
      person({
        name: 'Elm Partners GP LLC',
        cik: '0001000002',
        aggregateAmountBeneficiallyOwned: 1_250_000,
        percentOfClass: 6.1,
        typeOfReportingPerson: ['OO'],
      }),
      person({ name: 'Jane Elm', cik: null, aggregateAmountBeneficiallyOwned: 1_300_000, percentOfClass: 6.35, typeOfReportingPerson: ['IN'] }),
    ],
    exhibits: [
      exhibit({ accession: '0000921669-26-000300', sequence: '2', docType: 'EX-99.2', description: 'Letter to the board', parseQuality: 'unresolved_scanned_page', parseState: 'degraded_cloud_failed', unresolvedScannedPages: [2] }),
      exhibit({ accession: '0000921669-26-000300', sequence: '3', docType: 'EX-99', description: 'Investor presentation', parseQuality: 'local_complex_layout_fallback', complexFallbackPages: [3] }),
    ],
  }),
];

const ACME: CampaignSummary = {
  campaignKey: ACME_KEY,
  issuerCik: '0000320193',
  ticker: 'ACME',
  issuerName: 'Acme Corp',
  leadReportingGroupKey: 'elm',
  leadActivistName: 'Elm Partners',
  latestFormType: 'SCHEDULE 13D/A',
  latestAmendmentNo: 2,
  latestFilingDate: '2026-11-30',
  latestAcceptanceTime: '2026-11-30T21:02:00.000Z',
  filingCount: 3,
  exhibitCount: 3,
  has13gSwitch: false,
  preXmlLegacyBase: false,
  uncertaintyState: 'certain',
  extractionScope: 'full_current_state',
  exhibitWarnings: ['unresolved_scanned_page', 'local_complex_layout_fallback'],
  latestEdgarUrl: `${EDGAR}/320193/000092166926000300/`,
  extractionStatus: 'pending_extraction',
  catalystCount: 0,
};

const GLOBEX: CampaignSummary = {
  campaignKey: GLOBEX_KEY,
  issuerCik: '0000051143',
  ticker: 'GLBX',
  issuerName: 'Globex Holdings',
  leadReportingGroupKey: 'harbor',
  leadActivistName: 'Harbor Fund',
  latestFormType: 'SCHEDULE 13D/A',
  latestAmendmentNo: 2,
  latestFilingDate: '2026-11-28',
  latestAcceptanceTime: '2026-11-28T21:00:00.000Z',
  filingCount: 3,
  exhibitCount: 1,
  has13gSwitch: true,
  preXmlLegacyBase: true,
  uncertaintyState: 'uncertain_amendment_target',
  extractionScope: 'incremental_amendment_only',
  exhibitWarnings: ['unresolved_image_only_exhibit'],
  latestEdgarUrl: `${EDGAR}/51143/000110465926000456/`,
  extractionStatus: 'pending_extraction',
  catalystCount: 0,
};

const G0 = '0001104659-24-000010';
const G1 = '0001104659-26-000200';
const G2 = '0001104659-26-000456';

function paragraph(id: string, accession: string, text: string, state: CampaignParagraph['state'], extra: Partial<CampaignParagraph> = {}): CampaignParagraph {
  return {
    id,
    campaignKey: GLOBEX_KEY,
    filingAccession: accession,
    exhibitSeq: '0',
    pageNum: 0,
    blockIndex: 0,
    sourceKind: 'item4',
    text,
    textSha256: SHA,
    state,
    supersededByAccession: null,
    parseQuality: 'local_clean',
    edgarUrl: `${EDGAR}/51143/${accession.replaceAll('-', '')}/`,
    ...extra,
  };
}

const P = paragraph('cit-P', G2, 'Paragraph P: Harbor Fund proposes a strategic review.', 'verified_incremental', { blockIndex: 0 });
const Q = paragraph('cit-Q', G0, 'Paragraph Q: Harbor Fund holds the Shares for investment.', 'uncertain_current_state', { blockIndex: 0 });
const R = paragraph('cit-R', G0, 'Paragraph R: Harbor Fund may talk to management.', 'uncertain_current_state', {
  blockIndex: 1,
  sourceKind: 'exhibit_pdf',
  exhibitSeq: '2',
  pageNum: 3,
  parseQuality: 'local_complex_layout_fallback',
});
const S = paragraph('cit-S', G0, 'Paragraph S: Harbor Fund has no plans.', 'superseded', { blockIndex: 2, supersededByAccession: G1 });

const GLOBEX_DETAIL: CampaignDetail = {
  campaign: GLOBEX,
  resolvedExhibitsDigest: 'digest-globex',
  filings: [
    filing({ accession: G0, amendmentNo: 0, filingDate: '2024-03-01', edgarAcceptanceTime: '2024-03-01T20:00:00.000Z', item4Text: 'Harbor Fund holds the Shares for investment.', edgarUrl: `${EDGAR}/51143/000110465924000010/` }),
    filing({
      accession: G1,
      amendmentNo: 1,
      filingDate: '2026-05-01',
      edgarAcceptanceTime: '2026-05-01T20:00:00.000Z',
      item4Text: 'Item 4 is amended by replacing the second paragraph.',
      classificationBranch: 'indeterminate',
      uncertaintyStateAfter: 'uncertain_amendment_target',
      extractionScopeAfter: 'incremental_amendment_only',
      edgarUrl: `${EDGAR}/51143/000110465926000200/`,
    }),
    filing({
      accession: G2,
      amendmentNo: 2,
      filingDate: '2026-11-28',
      edgarAcceptanceTime: '2026-11-28T21:00:00.000Z',
      item4Text: 'Harbor Fund proposes a strategic review.',
      classificationBranch: 'additive_supplement',
      uncertaintyStateAfter: 'uncertain_amendment_target',
      extractionScopeAfter: 'incremental_amendment_only',
      edgarUrl: `${EDGAR}/51143/000110465926000456/`,
      exhibits: [
        exhibit({ accession: G2, sequence: '1', docType: 'EX-99.1', description: 'Scanned letter', parseQuality: 'unresolved_image_only_exhibit', parseState: 'degraded_cloud_failed', totalPages: 2, edgarUrl: `${EDGAR}/51143/000110465926000456/ex99-1.pdf` }),
      ],
    }),
  ],
  currentActiveEvidence: [P],
  historyParagraphs: [P, S, R, Q],
  transitions: [],
  extraction: { ...PENDING_CAMPAIGN_EXTRACTION, catalysts: [] },
};

const ACME_DETAIL: CampaignDetail = {
  campaign: ACME,
  resolvedExhibitsDigest: 'digest-acme',
  filings: ACME_FILINGS,
  currentActiveEvidence: [],
  historyParagraphs: [],
  transitions: [],
  extraction: { ...PENDING_CAMPAIGN_EXTRACTION, catalysts: [] },
};

function list(releaseId: string, campaigns: CampaignSummary[]): ApiEnvelope<CampaignsListData> {
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      summary: {
        totalCampaigns: campaigns.length,
        certainCount: campaigns.filter((c) => c.uncertaintyState === 'certain').length,
        uncertainCount: campaigns.filter((c) => c.uncertaintyState === 'uncertain_amendment_target').length,
        preXmlLegacyCount: campaigns.filter((c) => c.preXmlLegacyBase).length,
        withExhibitWarningsCount: campaigns.filter((c) => c.exhibitWarnings.length > 0).length,
        switchFrom13gCount: campaigns.filter((c) => c.has13gSwitch).length,
      },
      campaigns,
    },
  };
}

/** Server-side filtering, mirrored for the stub. */
function filtered(url: URL): CampaignSummary[] {
  const q = url.searchParams.get('q')?.toLowerCase();
  const uncertainty = url.searchParams.get('uncertaintyState');
  const warning = url.searchParams.get('hasExhibitWarning');
  const thesis = url.searchParams.get('extractionStatus');
  return [ACME, GLOBEX].filter(
    (c) =>
      (!q || `${c.issuerName} ${c.ticker} ${c.issuerCik} ${c.leadActivistName}`.toLowerCase().includes(q)) &&
      (!uncertainty || c.uncertaintyState === uncertainty) &&
      (!warning || (c.exhibitWarnings.length > 0) === (warning === 'true')) &&
      (!thesis || c.extractionStatus === thesis),
  );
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
  const key = decodeURIComponent(url.pathname.slice('/api/campaigns/'.length));
  const releaseId = url.searchParams.get('releaseId') ?? 'rel-a';
  const data = key === ACME_KEY ? ACME_DETAIL : key === GLOBEX_KEY ? GLOBEX_DETAIL : null;
  if (!data) return json({ error: 'campaign_not_found', campaignKey: key, message: 'Not found.' }, 404);
  return json({ releaseId, builtAt: BUILT_AT, data });
}

function stubApi(handlers: { campaigns: Handler; detail?: Handler; current: Handler }) {
  const calls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
      calls.push(url);
      if (url.pathname === '/api/campaigns') return handlers.campaigns(url);
      if (url.pathname.startsWith('/api/campaigns/')) return (handlers.detail ?? detailFor)(url);
      if (url.pathname === '/api/health') return handlers.current(url);
      return json({ error: 'not_found' }, 404);
    }),
  );
  return {
    listCalls: () => calls.filter((url) => url.pathname === '/api/campaigns'),
    detailCalls: () => calls.filter((url) => url.pathname.startsWith('/api/campaigns/')),
  };
}

const current = (releaseId: string) => () => json(health(releaseId));

function renderCampaigns(path = '/campaigns') {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const appDefaults = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...appDefaults, retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

async function selectCampaign(issuer: string) {
  const rows = await screen.findAllByTestId('campaign-row');
  fireEvent.click(rows.find((row) => row.textContent?.includes(issuer))!);
  // The panel remounts per campaign, so look it up again once the new heading is in.
  await waitFor(() => within(screen.getByTestId('campaign-detail')).getByRole('heading', { name: issuer }));
  return screen.getByTestId('campaign-detail');
}

async function openTab(detail: HTMLElement, name: RegExp) {
  await act(async () => { fireEvent.click(within(detail).getByRole('tab', { name })); });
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

describe('/campaigns edge states', () => {
  it('shows onboarding when no release has been published (503)', async () => {
    stubApi({ campaigns: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderCampaigns();

    const card = await screen.findByTestId('empty-no-release');
    expect(card.textContent).toContain('No filings are available right now');
    expect(screen.queryByTestId('campaign-row')).toBeNull();
  });

  it('shows a clean empty card when the snapshot has no 13D campaigns', async () => {
    stubApi({ campaigns: () => json(list('rel-a', [])), current: current('rel-a') });
    renderCampaigns();

    const card = await screen.findByTestId('empty-no-campaigns');
    expect(card.textContent).toContain('No Schedule 13D campaigns in this snapshot');
  });
});

it.each([
  ['SCHEDULE 13D', 0, '13D'],
  ['SCHEDULE 13D/A', 2, '13D/A #2'],
  ['SCHEDULE 13D/A', 0, '13D/A'],
  ['SCHEDULE 13D', 1, '13D/A #1'],
] as const)('labels %s with amendment number %i as %s', (formType, amendmentNo, label) => {
  expect(formatFormLabel(formType, amendmentNo)).toBe(label);
});

describe('/campaigns list', () => {
  it('renders the KPI strip and campaign rows with scope, legacy, switch and exhibit badges', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();

    const rows = await screen.findAllByTestId('campaign-row');
    expect(rows).toHaveLength(2);

    const summary = screen.getByText(/All issuers:/);
    expect(summary.closest('details')?.open).toBe(false);
    fireEvent.click(summary);
    const kpis = screen.getByLabelText('Campaign summary');
    expect(kpis.textContent).toContain('Total campaigns2');
    expect(kpis.textContent).toContain('Item 4 complete1');
    expect(kpis.textContent).toContain('Incremental / uncertain1');
    expect(kpis.textContent).toContain('Pre-XML legacy1');
    expect(kpis.textContent).toContain('13G → 13D switches1');
    expect(kpis.textContent).toContain('Exhibit warnings2');

    const acme = rows.find((row) => row.textContent?.includes('Acme Corp'))!;
    expect(acme.textContent).toContain('13D/A #2');
    expect(acme.textContent).toContain('Elm Partners');
    expect(acme.textContent).toContain('Item 4 complete');
    expect(within(acme).queryByTestId('badge-13g-switch')).toBeNull();
    expect(acme.querySelector('[data-exhibit-quality="unresolved_scanned_page"]')?.textContent).toBe(
      'Scanned page: view PDF on SEC EDGAR',
    );
    expect(acme.querySelector('[data-exhibit-quality="local_complex_layout_fallback"]')?.textContent).toBe(
      'Complex layout (local text)',
    );
    const link = within(acme).getByRole('link', { name: 'SEC EDGAR ↗' });
    expect(link.getAttribute('href')).toBe(ACME.latestEdgarUrl);
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');

    const globex = rows.find((row) => row.textContent?.includes('Globex Holdings'))!;
    expect(within(globex).getByTestId('badge-pre-xml-legacy').textContent).toBe('Original filing not available as data');
    expect(within(globex).getByTestId('badge-13g-switch').textContent).toBe('13G → 13D');
    expect(globex.textContent).toContain('Incremental only');
  });

  it('filters by search, evidence scope and exhibit warnings, then resets from the no-matches state', async () => {
    const api = stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    const { router } = renderCampaigns();
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(2);

    fireEvent.click(within(screen.getByRole('group', { name: 'Evidence scope' })).getByRole('button', { name: 'Incremental only' }));
    await waitFor(() => expect(screen.getAllByTestId('campaign-row')).toHaveLength(1));
    expect(screen.getByTestId('campaign-row').textContent).toContain('Globex Holdings');
    expect(api.listCalls().at(-1)!.searchParams.get('uncertaintyState')).toBe('uncertain_amendment_target');
    expect(api.listCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');

    fireEvent.click(within(screen.getByRole('group', { name: 'Exhibit warnings' })).getByRole('button', { name: 'Clean exhibits' }));
    const empty = await screen.findByTestId('empty-no-matches');
    expect(api.listCalls().at(-1)!.searchParams.get('hasExhibitWarning')).toBe('false');
    expect(empty.textContent).toContain('No campaigns match these filters');
    expect(empty.textContent).toContain('Evidence scope: Incremental only');
    expect(empty.textContent).toContain('Exhibits: Clean exhibits');
    expect(router.state.location.search).toMatchObject({ uncertainty: 'uncertain_amendment_target', exhibitWarning: 'false' });

    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(2);
    // The unfiltered list is served from cache; the filters must be gone from the URL.
    expect(router.state.location.search.uncertainty).toBeUndefined();
    expect(router.state.location.search.exhibitWarning).toBeUndefined();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search campaigns' }), { target: { value: 'harbor' } });
    await waitFor(() => expect(screen.getAllByTestId('campaign-row')).toHaveLength(1));
    expect(api.listCalls().at(-1)!.searchParams.get('q')).toBe('harbor');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search campaigns' }), { target: { value: 'zzz' } });
    const none = await screen.findByTestId('empty-no-matches');
    expect(none.textContent).toContain('Search “zzz”');
    fireEvent.click(within(none).getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(2);
    expect((screen.getByRole('searchbox', { name: 'Search campaigns' }) as HTMLInputElement).value).toBe('');
  });
});

describe('/campaigns detail', () => {
  it('loads detail with the pinned release and shows the timeline with per-person ownership rows', async () => {
    const api = stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    const { router } = renderCampaigns();

    const detail = await selectCampaign('Acme Corp');
    const call = api.detailCalls().at(-1)!;
    expect(decodeURIComponent(call.pathname)).toBe(`/api/campaigns/${ACME_KEY}`);
    expect(call.searchParams.get('releaseId')).toBe('rel-a');
    expect(router.state.location.search).toMatchObject({ campaign: ACME_KEY });
    expect(within(detail).getByRole('link', { name: 'View latest filing on SEC EDGAR ↗' }).getAttribute('href')).toBe(
      ACME.latestEdgarUrl,
    );
    expect(within(detail).queryByTestId('uncertainty-callout')).toBeNull();

    await openTab(detail, /Filings & ownership/);
    const items = within(detail).getAllByTestId('timeline-filing');
    expect(items.map((item) => item.querySelector('.timeline__form')?.textContent)).toEqual(['13D', '13D/A #1', '13D/A #2']);
    const latest = items[2]!;
    expect(latest.textContent).toContain('Partial amendment');
    expect(latest.textContent).toContain('Amends the first paragraph of Item 4 and adds new text.');
    const people = within(latest).getAllByTestId('reporting-person-row');
    expect(people).toHaveLength(3);
    expect(people[0]!.textContent).toContain('Elm Partners LP');
    expect(people[0]!.textContent).toContain('1,250,000');
    expect(people[0]!.textContent).toContain('6.1%');
    expect(people[2]!.textContent).toContain('Jane Elm');
    expect(people[2]!.textContent).toContain('1,300,000');
    expect(people[2]!.textContent).toContain('6.35%');
    expect(latest.textContent).toContain('Reported per filing entity; joint holdings may overlap and are not summed.');
    // Joint holdings are never added up.
    expect(latest.textContent).not.toContain('3,800,000');
    expect(latest.textContent).not.toMatch(/total/i);
  });

  it('keeps the order of the release when a filing has only its date, and shows no made-up time', async () => {
    const [first, second, third] = ACME_FILINGS as [CampaignFiling, CampaignFiling, CampaignFiling];
    // Filed on the day of its original. Midnight UTC is what the parser fills in.
    const undated = { ...second, filingDate: first.filingDate, edgarAcceptanceTime: `${first.filingDate}T00:00:00Z` };
    stubApi({
      campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a'),
      detail: () => json({ data: { ...ACME_DETAIL, filings: [first, undated, third] }, releaseId: 'rel-a' }),
    });
    renderCampaigns();
    const detail = await selectCampaign('Acme Corp');
    await openTab(detail, /Filings & ownership/);
    const items = within(detail).getAllByTestId('timeline-filing');
    expect(items.map((item) => item.querySelector('.timeline__form')?.textContent)).toEqual(['13D', '13D/A #1', '13D/A #2']);
    expect(items.map((item) => item.textContent!.includes('Time not known'))).toEqual([false, true, false]);
  });

  it('renders a deterministic Item 4 diff with word and line modes', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();
    const detail = await selectCampaign('Acme Corp');

    const diff = within(detail).getByTestId('item4-diff');
    expect((within(diff).getByLabelText('From') as HTMLSelectElement).value).toBe('1');
    expect((within(diff).getByLabelText('To') as HTMLSelectElement).value).toBe('2');
    expect(diff.textContent).toContain('Partial amendment');

    const body = within(diff).getByTestId('diff-body');
    expect([...body.querySelectorAll('ins.diff-added')].map((el) => el.textContent)).toEqual([
      'because they believe the Shares are undervalued',
      'at the annual meeting',
    ]);
    expect([...body.querySelectorAll('del.diff-removed')].map((el) => el.textContent)).toEqual(['for investment purposes']);
    expect(within(diff).getByTestId('diff-summary').textContent).toBe('+11 words added−3 words removed');
    // Typing in the search box draws the page again, but the filings compared are the same.
    const compared = vi.mocked(diffWords).mock.calls.length;
    fireEvent.change(document.querySelector('input[type="search"]')!, { target: { value: 'a' } });
    expect(vi.mocked(diffWords).mock.calls.length).toBe(compared);
    fireEvent.change(document.querySelector('input[type="search"]')!, { target: { value: '' } });

    await act(async () => { fireEvent.click(within(diff).getByRole('button', { name: 'By line' })); });
    expect([...body.querySelectorAll('del.diff-removed')].map((el) => el.textContent)).toEqual([ACME_ITEM4[1]]);
    expect([...body.querySelectorAll('ins.diff-added')].map((el) => el.textContent)).toEqual([ACME_ITEM4[2]]);
    expect(within(diff).getByTestId('diff-summary').textContent).toBe('+2 lines added−2 lines removed');

    await act(async () => { fireEvent.click(within(diff).getByRole('button', { name: 'By word' })); });
    await act(async () => { fireEvent.change(within(diff).getByLabelText('From'), { target: { value: '0' } }); });
    expect([...body.querySelectorAll('del.diff-removed')].map((el) => el.textContent)).toEqual([
      'for investment purposes',
      'may engage with management',
    ]);
    expect(within(diff).getByTestId('diff-summary').textContent).toBe('+16 words added−7 words removed');

    await act(async () => { fireEvent.change(within(diff).getByLabelText('To'), { target: { value: '0' } }); });
    expect(within(diff).getByTestId('diff-summary').textContent).toBe('Choose two different filings to compare.');

    for (const link of within(diff).getAllByRole('link')) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('opens by keyboard, reports an absent disclosure and restores the row on Escape', async () => {
    stubApi({
      campaigns: () => json(list('rel-a', [ACME])),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...ACME_DETAIL, filings: [] } }),
      current: current('rel-a'),
    });
    renderCampaigns();
    const row = await screen.findByTestId('campaign-row');
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });
    const diff = await screen.findByTestId('item4-diff');
    expect(diff.textContent).toContain('No Item 4 purpose disclosure');
    expect(within(diff).queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement === row).toBe(true));
  });

  it('keeps a nonadjacent line comparison through keyboard tab changes and filing inspection', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();
    const detail = await selectCampaign('Acme Corp');
    await act(async () => { fireEvent.change(within(detail).getByLabelText('From'), { target: { value: '0' } }); });
    await act(async () => { fireEvent.click(within(detail).getByRole('button', { name: 'By line' })); });
    const changes = within(detail).getByRole('tab', { name: /Item 4 changes/ });
    changes.focus();
    await act(async () => { fireEvent.keyDown(changes, { key: 'ArrowRight' }); });
    expect(document.activeElement).toBe(within(detail).getByRole('tab', { name: /Evidence/ }));
    await openTab(detail, /Filings & ownership/);
    await openTab(detail, /Item 4 changes/);
    expect((within(detail).getByLabelText('From') as HTMLSelectElement).value).toBe('0');
    expect((within(detail).getByLabelText('To') as HTMLSelectElement).value).toBe('2');
    expect(within(detail).getByRole('button', { name: 'By line' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('resets the diff picks when another campaign is selected', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();
    let detail = await selectCampaign('Acme Corp');
    await act(async () => { fireEvent.change(within(detail).getByLabelText('From'), { target: { value: '0' } }); });

    fireEvent.click(within(detail).getByRole('button', { name: 'Close campaign detail' }));
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    detail = await selectCampaign('Globex Holdings');
    expect((within(detail).getByLabelText('From') as HTMLSelectElement).value).toBe('1');
    expect((within(detail).getByLabelText('To') as HTMLSelectElement).value).toBe('2');
    expect(within(detail).getByTestId('item4-diff').textContent).toContain('Additive supplement');
  });

  it('names the filing, but blames no replaced paragraph, when only the order of two originals is unproven', async () => {
    const campaign: CampaignSummary = { ...ACME, uncertaintyState: 'uncertain_amendment_target', filingCount: 2 };
    const original = { ...ACME_FILINGS[0]!, uncertaintyStateAfter: 'uncertain_amendment_target' as const };
    stubApi({
      campaigns: () => json(list('rel-a', [campaign])), current: current('rel-a'),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: { ...ACME_DETAIL, campaign, filings: [original, { ...original, accession: '0000921669-26-000101' }] } }),
    });
    renderCampaigns();
    const callout = within(await selectCampaign('Acme Corp')).getByTestId('uncertainty-callout');
    expect(callout.textContent).toContain('13D, filed Jun 1, 2026, leaves it unclear which disclosure text still applies');
    expect(callout.textContent).not.toMatch(/amendment|replaced/);
  });

  it('scopes current evidence to verified incremental additions on an uncertain campaign', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();
    const detail = await selectCampaign('Globex Holdings');

    expect(within(detail).getByTestId('badge-pre-xml-legacy').textContent).toBe('Original filing not available as data');
    expect(within(detail).getByTestId('badge-13g-switch').textContent).toBe('13G → 13D switch');
    const callout = within(detail).getByTestId('uncertainty-callout');
    expect(callout.textContent).toContain('verified incremental additions');
    expect(callout.textContent).toContain('13D/A #1');
    expect(callout.textContent).toContain('unclear which disclosure text still applies');
    expect(callout.textContent).toContain('before December 2024');
    expect(callout.textContent).toContain('full restatement');

    await openTab(detail, /Evidence/);
    const section = within(detail).getByTestId('evidence-scope-section');
    const currentPanel = within(section).getByTestId('current-evidence');
    expect(currentPanel.textContent).toContain('Current active evidence (1)');
    expect(currentPanel.textContent).toContain(
      'Showing verified incremental additions only. Unverified prior base paragraphs are separated into Permanent history.',
    );
    const currentParas = within(currentPanel).getAllByTestId('evidence-paragraph');
    expect(currentParas.map((el) => el.getAttribute('data-state'))).toEqual(['verified_incremental']);
    expect(currentParas[0]!.textContent).toContain(P.text);
    expect(currentParas[0]!.textContent).toContain('cit-P');
    expect(currentParas[0]!.textContent).toContain(G2);
    expect(currentPanel.textContent).not.toContain(Q.text);
    expect(currentPanel.textContent).not.toContain(R.text);

    const history = within(section).getByTestId('permanent-history');
    expect(history.textContent).toContain('Permanent history (4)');
    const rows = within(history).getAllByTestId('evidence-paragraph');
    // Chronological: the initial filing's Item 4 (Q, S), its exhibit (R), then the A2 addition (P).
    expect(rows.map((row) => within(row).getByTestId('paragraph-state').textContent)).toEqual([
      'Unverified prior state',
      `Superseded by ${G1}`,
      'Unverified prior state',
      'Verified incremental',
    ]);
    expect(rows[0]!.textContent).toContain(Q.text);
    expect(rows[1]!.textContent).toContain(S.text);
    expect(rows[2]!.textContent).toContain(R.text);
    expect(rows[2]!.textContent).toContain('page 3');
    expect(rows[2]!.querySelector('[data-exhibit-quality="local_complex_layout_fallback"]')?.textContent).toBe(
      'Complex layout (local text)',
    );
  });

  it('lists every exhibit with explicit quality badges, exact pages and outbound SEC EDGAR links', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();

    let detail = await selectCampaign('Acme Corp');
    await openTab(detail, /Exhibits \(3\)/);
    let exhibits = within(detail).getByTestId('campaign-exhibits');
    const rows = within(exhibits).getAllByTestId('exhibit-row');
    expect(rows.map((row) => row.querySelector('.exhibit-doctype')?.textContent)).toEqual(['EX-99.1', 'EX-99.2', 'EX-99']);

    expect(rows[0]!.querySelector('[data-exhibit-quality="local_clean"]')?.textContent).toBe('Parsed cleanly');
    const scanned = rows[1]!;
    expect(scanned.textContent).toContain('Letter to the board');
    expect(scanned.querySelector('[data-exhibit-quality="unresolved_scanned_page"]')?.textContent).toBe(
      'Scanned page: view PDF on SEC EDGAR',
    );
    expect(scanned.textContent).toContain('Page 2');
    const complex = rows[2]!;
    expect(complex.querySelector('[data-exhibit-quality="local_complex_layout_fallback"]')?.textContent).toBe(
      'Complex layout (local text)',
    );
    expect(complex.textContent).toContain('Page 3');

    for (const row of rows) {
      const link = within(row).getByRole('link', { name: 'View exhibit on SEC EDGAR ↗' });
      expect(link.getAttribute('href')).toMatch(/^https:\/\/www\.sec\.gov\//);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }

    fireEvent.click(within(detail).getByRole('button', { name: 'Close campaign detail' }));
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    detail = await selectCampaign('Globex Holdings');
    await openTab(detail, /Exhibits \(1\)/);
    exhibits = within(detail).getByTestId('campaign-exhibits');
    expect(exhibits.querySelector('[data-exhibit-quality="unresolved_image_only_exhibit"]')?.textContent).toBe(
      'Image-only exhibit: view on SEC EDGAR',
    );
  });
});

describe('/campaigns snapshot pinning', () => {
  it('shows a refresh banner on 409 that keeps search and the selected campaign, then loads the latest snapshot', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      currentReleaseId: 'rel-c',
      message: 'This snapshot is no longer available.',
    };
    let evict!: () => void;
    const pending = new Promise<Response>((resolve) => { evict = () => resolve(json(conflict, 409)); });
    const api = stubApi({
      campaigns: (url) => {
        const releaseId = url.searchParams.get('releaseId');
        const q = url.searchParams.get('q');
        if (releaseId === 'rel-a' && q) return pending;
        if (releaseId === null && q) return json(list('rel-c', filtered(url)));
        if (releaseId === 'rel-c') return json(list('rel-c', filtered(url)));
        return json(list('rel-a', filtered(url)));
      },
      current: current('rel-c'),
    });
    const { router } = renderCampaigns();

    const searchBox = await screen.findByRole('searchbox', { name: 'Search campaigns' }) as HTMLInputElement;
    await screen.findAllByTestId('campaign-row');
    // Type first, then open the detail before the pending search resolves.
    fireEvent.change(searchBox, { target: { value: 'acme' } });
    await selectCampaign('Acme Corp');
    expect(api.detailCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');

    evict();
    const banner = await screen.findByTestId('banner-release-expired');
    expect(api.listCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-a');
    expect(searchBox.value).toBe('acme');
    expect(within(screen.getByTestId('campaign-detail')).getByRole('heading', { name: 'Acme Corp' })).toBeTruthy();
    expect(router.state.location.search).toMatchObject({ q: 'acme', campaign: ACME_KEY });

    fireEvent.keyDown(screen.getByTestId('campaign-detail'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    fireEvent.click(within(banner).getByRole('button', { name: 'Load latest data' }));

    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    const latest = api.listCalls().at(-1)!;
    expect(latest.searchParams.get('releaseId')).toBe('rel-c');
    expect(latest.searchParams.get('q')).toBe('acme');
    await waitFor(() => expect(screen.getAllByTestId('campaign-row')).toHaveLength(1));
    await selectCampaign('Acme Corp');
    await waitFor(() => expect(api.detailCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-c'));
    expect(within(screen.getByTestId('campaign-detail')).getByRole('heading', { name: 'Acme Corp' })).toBeTruthy();
    expect(searchBox.value).toBe('acme');
  });

  it('does not blame an additive pre-XML legacy supplement for replacing a paragraph (S6)', async () => {
    const preXmlAdditive: CampaignDetail = {
      ...GLOBEX_DETAIL,
      campaign: {
        ...GLOBEX_DETAIL.campaign,
        campaignKey: '0001864843:0001510281',
        issuerCik: '0001864843',
        ticker: 'ECAT',
        issuerName: 'Legacy Trust',
        leadActivistName: 'Saba Capital',
        preXmlLegacyBase: true,
        uncertaintyState: 'uncertain_amendment_target',
      },
      filings: [
        {
          ...GLOBEX_DETAIL.filings[2]!,
          accession: '0001062993-25-000001',
          amendmentNo: 5,
          filingDate: '2025-04-02',
          edgarAcceptanceTime: '2025-04-02T17:00:00Z',
          classificationBranch: 'additive_supplement',
          uncertaintyStateAfter: 'uncertain_amendment_target',
        },
        {
          ...GLOBEX_DETAIL.filings[2]!,
          accession: '0001062993-25-000002',
          amendmentNo: 6,
          filingDate: '2025-04-02',
          edgarAcceptanceTime: '2025-04-02T14:00:00-04:00',
          classificationBranch: 'additive_supplement',
          uncertaintyStateAfter: 'uncertain_amendment_target',
        },
      ],
    };
    stubApi({
      campaigns: () => json(list('rel-a', [preXmlAdditive.campaign])),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: preXmlAdditive }),
      current: current('rel-a'),
    });
    renderCampaigns();
    const detail = await selectCampaign('Legacy Trust');
    const callout = within(detail).getByTestId('uncertainty-callout');
    expect(callout.textContent).toContain('before December 2024');
    expect(callout.textContent).not.toContain('unclear which disclosure text');

    // The pickers keep the order of the release.
    const baseSelect = within(detail).getByLabelText('From') as HTMLSelectElement;
    expect(baseSelect.options[0]!.text).toContain('13D/A #5');
    expect(baseSelect.options[1]!.text).toContain('13D/A #6');
  });
});

// ---------------------------------------------------------------------------
// Extracted thesis display
// ---------------------------------------------------------------------------

const ITEM4_CITE = `${G2}:item4:0`;
const EXHIBIT_CITE = `${G2}-EX99.1-p3-b0`;
const MISSING_CITE = `${G2}-EX99.2-p2-b4`;

const THESIS_ITEM4 = paragraph(ITEM4_CITE, G2, 'Harbor Fund intends to seek two seats on the Board at the 2027 annual meeting.', 'verified_incremental');
const THESIS_EXHIBIT = paragraph(EXHIBIT_CITE, G2, 'Harbor Fund urges the Board to explore a sale of the Company.', 'verified_incremental', {
  sourceKind: 'exhibit_pdf',
  exhibitSeq: 'EX99.1',
  pageNum: 3,
  edgarUrl: `${EDGAR}/51143/000110465926000456/ex99-1.pdf`,
});

const VERIFIED_EXTRACTION: CampaignExtraction = {
  status: 'citations_valid',
  cacheKey: 'f'.repeat(64),
  aiProfile: 'default-profile',
  provider: 'provider-x',
  modelId: 'model-x-2026',
  extractedAt: '2026-12-05T18:30:00.000Z',
  withheldReason: null,
  catalysts: [
    {
      catalystType: 'board_representation',
      actionStance: 'demanding',
      summary: 'Harbor Fund seeks two board seats at the next annual meeting.',
      paragraphIds: [ITEM4_CITE],
    },
    {
      catalystType: 'm_and_a_opposition',
      actionStance: 'proposing',
      summary: 'Harbor Fund urges the Board to explore a sale of the Company.',
      paragraphIds: [EXHIBIT_CITE, MISSING_CITE],
    },
  ],
};

const JARGON = [
  'citations_valid',
  'pending_extraction',
  'withheld_extraction_failed',
  'withheld_input_too_large',
  'skipped_empty_scope',
  'board_representation',
  'm_and_a_opposition',
  'demanding',
  'cacheKey',
  'f'.repeat(64),
  'LangGraph',
  'StateGraph',
  'sidecar',
  'verifierErrors',
  'Zod',
  'SHA-256',
  'model-x-2026',
  'provider-x',
  'default-profile',
];

function expectNoJargon(element: HTMLElement) {
  const text = element.textContent ?? '';
  for (const term of JARGON) expect(text).not.toContain(term);
}

function thesisCampaign(extraction: CampaignExtraction, overrides: Partial<CampaignSummary> = {}): CampaignDetail {
  const campaign: CampaignSummary = {
    ...GLOBEX,
    campaignKey: '0000099999:harbor',
    issuerCik: '0000099999',
    ticker: 'INTC',
    issuerName: 'Initech Inc',
    extractionStatus: extraction.status,
    catalystCount: extraction.catalysts.length,
    ...overrides,
  };
  return {
    ...GLOBEX_DETAIL,
    campaign,
    currentActiveEvidence: [P, THESIS_ITEM4, THESIS_EXHIBIT],
    historyParagraphs: [Q, S, R, P, THESIS_ITEM4, THESIS_EXHIBIT],
    extraction,
  };
}

async function renderThesis(detailData: CampaignDetail) {
  stubApi({
    campaigns: () => json(list('rel-a', [detailData.campaign])),
    detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data: detailData }),
    current: current('rel-a'),
  });
  renderCampaigns();
  const row = (await screen.findAllByTestId('campaign-row'))[0]!;
  const detail = await selectCampaign(detailData.campaign.issuerName);
  return { row, detail, thesis: within(detail).getByTestId('campaign-thesis') };
}

describe('/campaigns extracted thesis', () => {
  it('loads the list, thesis preview and selection before leaving a closed snapshot, without a campaign that is gone', async () => {
    const data = thesisCampaign(VERIFIED_EXTRACTION);
    const evicted: ReleaseConflictResponse = { error: 'release_evicted', currentReleaseId: 'rel-c', message: 'This snapshot is no longer available.' };
    const pinned = (url: URL, answer: (url: URL) => Response) => url.searchParams.get('releaseId') === 'rel-a' ? json(evicted, 409) : answer(url);
    const api = stubApi({
      campaigns: (url) => pinned(url, () => json(list('rel-c', [data.campaign]))),
      detail: (url) => pinned(url, (at) => at.pathname.endsWith('gone') ? detailFor(at) : json({ releaseId: 'rel-c', builtAt: BUILT_AT, data })),
      current: () => json(health('rel-c', { servedSequence: 2 })),
    });
    const { router } = renderCampaigns('/campaigns?releaseId=rel-a&q=acme&campaign=gone');
    const card = await screen.findByTestId('snapshot-closed');
    const before = api.detailCalls().length;
    fireEvent.click(within(card).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(screen.getAllByTestId('campaign-row')).toHaveLength(1));
    expect(screen.getByRole('region', { name: 'Thesis preview' }).textContent).toContain('Initech Inc');
    await waitFor(() => expect(router.state.location.search).toEqual({ q: 'acme' }));
    expect(api.listCalls().filter((url) => url.searchParams.get('releaseId') === 'rel-c')).toHaveLength(1);
    expect(api.detailCalls().slice(before).map((url) => decodeURIComponent(url.pathname.split('/').at(-1)!))).toEqual(['gone', data.campaign.campaignKey]);
  });

  it.each([
    ['drops a citation and comparison', true],
    ['keeps a citation and comparison', false],
  ])('%s when the latest snapshot still has the campaign (removed: %s)', async (_name, removed) => {
    const before = thesisCampaign(VERIFIED_EXTRACTION);
    const without = ({ id }: { id: string }) => id !== EXHIBIT_CITE;
    const after: CampaignDetail = removed ? {
      ...before,
      filings: before.filings.filter(({ accession }) => accession !== G0),
      currentActiveEvidence: before.currentActiveEvidence.filter(without),
      historyParagraphs: before.historyParagraphs.filter(without),
    } : before;
    let latest = 'rel-a';
    const at = (url: URL) => url.searchParams.get('releaseId') ?? latest;
    stubApi({
      campaigns: (url) => json(list(at(url), [before.campaign])),
      detail: (url) => json({ releaseId: at(url), builtAt: BUILT_AT, data: at(url) === 'rel-c' ? after : before }),
      current: () => json(health(latest, { servedSequence: latest === 'rel-a' ? 1 : 2 })),
    });
    const kept = { campaign: before.campaign.campaignKey, tab: 'evidence', mode: 'lines' };
    const selected = { citation: EXHIBIT_CITE, base: G0, compare: G2 };
    const { router } = renderCampaigns(`/campaigns?${new URLSearchParams({ ...kept, ...selected })}`);
    await screen.findByText('Return to citation');
    latest = 'rel-c';
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    // This API stub has no details for rel-a, so the view closes. The URL keeps the selections until the load.
    const card = await screen.findByTestId('snapshot-closed');
    expect(router.state.location.search).toMatchObject(selected);
    fireEvent.click(within(card).getByRole('button', { name: 'Load latest data' }));
    await screen.findByRole('tab', { name: /Evidence/, selected: true });
    await waitFor(() => expect(router.state.location.search).toEqual(removed ? kept : { ...kept, ...selected }));
    const drawer = within(screen.getByTestId('campaign-detail'));
    expect(drawer.queryByText('Return to citation') === null).toBe(removed);
    await openTab(screen.getByTestId('campaign-detail'), /Item 4 changes/);
    expect((drawer.getByLabelText('From') as HTMLSelectElement).value).toBe('0');
    expect((drawer.getByLabelText('To') as HTMLSelectElement).value).toBe(removed ? '1' : '2');
  });

  it('asks again for a preview that was still open when the same snapshot was loaded again', async () => {
    const [first, second] = [{}, { campaignKey: '0000088888:harbor', issuerName: 'Hooli Inc' }].map((overrides) => thesisCampaign(VERIFIED_EXTRACTION, overrides));
    let servedSequence = 1;
    let deny: (() => void) | undefined;
    const answer = (data: CampaignDetail) => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data });
    const api = stubApi({
      campaigns: () => json(list('rel-a', [first!.campaign, second!.campaign])),
      detail: (url) => {
        if (!decodeURIComponent(url.pathname).endsWith(second!.campaign.campaignKey)) return answer(first!);
        if (deny) return answer(second!);
        return new Promise<Response>((resolve) => {
          deny = () => resolve(json({ error: 'release_evicted', currentReleaseId: 'rel-b', message: '' }, 409));
        });
      },
      current: () => json(health('rel-a', { servedSequence })),
    });
    renderCampaigns();
    fireEvent.click((await screen.findAllByTestId('campaign-row'))[1]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Close campaign detail' }));
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Thesis preview' })).toBeNull();
    servedSequence = 3;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    fireEvent.click(await screen.findByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(screen.queryByTestId('snapshot-prompt')).toBeNull());
    await act(async () => deny!());
    expect((await screen.findByRole('region', { name: 'Thesis preview' })).textContent).toContain('Hooli Inc');
    expect(screen.queryByTestId('snapshot-closed')).toBeNull();
    expect(api.detailCalls().filter((url) => decodeURIComponent(url.pathname).endsWith(second!.campaign.campaignKey))).toHaveLength(2);
  });

  it('round-trips a citation and nonadjacent line comparison through links, reload and close', async () => {
    const data = thesisCampaign(VERIFIED_EXTRACTION);
    stubApi({
      campaigns: () => json(list('rel-a', [data.campaign])),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data }),
      current: current('rel-a'),
    });
    const { router } = renderCampaigns();
    const detail = await selectCampaign(data.campaign.issuerName);
    await act(async () => { fireEvent.change(within(detail).getByLabelText('From'), { target: { value: '0' } }); });
    await act(async () => { fireEvent.click(within(detail).getByRole('button', { name: 'By line' })); });
    await act(async () => { fireEvent.click(within(detail).getByRole('button', { name: /Show cited text: Exhibit/ })); });
    expect(router.state.location.search).toMatchObject({
      campaign: data.campaign.campaignKey, tab: 'evidence', citation: EXHIBIT_CITE, base: G0, compare: G2, mode: 'lines',
    });
    const evidenceLink = router.state.location.href;
    await openTab(detail, /Filings & ownership/);
    const filingsLink = router.state.location.href;
    cleanup();

    const reloaded = renderCampaigns(filingsLink);
    const drawer = await screen.findByTestId('campaign-detail');
    await within(drawer).findByRole('tab', { name: /Filings & ownership/, selected: true });
    await openTab(drawer, /Item 4 changes/);
    expect((within(drawer).getByLabelText('From') as HTMLSelectElement).value).toBe('0');
    expect((within(drawer).getByLabelText('To') as HTMLSelectElement).value).toBe('2');
    expect(within(drawer).getByRole('button', { name: 'By line', pressed: true })).toBeTruthy();
    await openTab(drawer, /Evidence/);
    expect(within(drawer).getByText('Return to citation')).toBeTruthy();
    expect(document.activeElement?.id).not.toBe(`evidence-para-${EXHIBIT_CITE}`);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close campaign detail' }));
    await waitFor(() => expect(reloaded.router.state.location.href).toBe('/campaigns'));
    cleanup();

    renderCampaigns(evidenceLink);
    await waitFor(() => expect(document.activeElement?.id).toBe(`evidence-para-${EXHIBIT_CITE}`));
    fireEvent.click(screen.getByText('Return to citation'));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Show cited text: Exhibit/ }));
  });

  it('keeps Return to Overview separate from Back and drops drawer state on section links', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    const origin = encodeURIComponent('/?q=acme&status=verified&selected=filing-a');
    const { router } = renderCampaigns(`/campaigns?issuer=0000320193&returnTo=${origin}&releaseId=rel-a`);
    const detail = await selectCampaign('Acme Corp');
    await openTab(detail, /Exhibits/);
    // Opening the panel added one step; the tab chosen inside it did not.
    expect(router.history.length).toBe(2);
    expect(screen.getByRole('link', { name: '13F overlap' }).getAttribute('href')).toBe('/overlap?releaseId=rel-a');
    fireEvent.click(within(detail).getByRole('button', { name: 'Close campaign detail' }));
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    fireEvent.click(screen.getByRole('link', { name: /Return to Overview/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(router.state.location.search).toEqual({ q: 'acme', status: 'verified', selected: 'filing-a', releaseId: 'rel-a' });
    await act(async () => { router.history.back(); });
    await screen.findAllByTestId('campaign-row');
    expect(router.state.location.pathname).toBe('/campaigns');
    expect(router.state.location.search).toEqual({ issuer: '0000320193', returnTo: decodeURIComponent(origin), releaseId: 'rel-a' });
  });

  it('ignores an invalid tab, mode, uncited paragraph and incomplete or foreign pair', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns(`/campaigns?campaign=${GLOBEX_KEY}&tab=bogus&mode=bogus&base=${G0}&compare=stale&citation=${P.id}`);
    const diff = await screen.findByTestId('item4-diff');
    expect((within(diff).getByLabelText('From') as HTMLSelectElement).value).toBe('1');
    expect((within(diff).getByLabelText('To') as HTMLSelectElement).value).toBe('2');
    expect(within(diff).getByRole('button', { name: 'By word', pressed: true })).toBeTruthy();
    await openTab(screen.getByTestId('campaign-detail'), /Evidence/);
    expect(screen.queryByText('Return to citation')).toBeNull();
    expect(document.querySelector('.paragraph--highlighted')).toBeNull();
  });

  it('renders verified catalysts with readable labels, source citations and SEC EDGAR links', async () => {
    const { row, detail, thesis } = await renderThesis(thesisCampaign(VERIFIED_EXTRACTION));

    const cell = within(row).getByTestId('campaign-thesis-cell');
    expect(within(cell).getByTestId('badge-thesis').textContent).toBe('Verified citations');
    expect(cell.textContent).toContain('2 catalysts');
    expect(within(screen.getByRole('table')).getByRole('columnheader', { name: 'Thesis' })).toBeTruthy();

    // The thesis sits above the tabs; the Item 4 diff stays the default view.
    expect(within(detail).getByTestId('item4-diff')).toBeTruthy();
    expect(within(detail).getByRole('tab', { name: 'Item 4 changes' }).getAttribute('aria-selected')).toBe('true');

    expect(within(thesis).getByRole('heading', { name: 'Thesis & catalysts' })).toBeTruthy();
    expect(within(thesis).getByTestId('badge-thesis').textContent).toBe('Verified citations');
    expect(thesis.textContent).toContain('Citations were checked against readable text only.');
    expect(thesis.textContent).toContain('Extracted ');
    expect(thesis.textContent).toContain('2 catalysts, extracted ');
    expect(within(thesis).getByTestId('thesis-incremental-note').textContent).toBe(
      'Extracted strictly from verified incremental amendment text; unverified prior baseline paragraphs were excluded.',
    );

    const cards = within(thesis).getAllByTestId('catalyst-card');
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByTestId('catalyst-type').textContent).toBe('Board representation');
    expect(within(cards[0]!).getByTestId('catalyst-stance').textContent).toBe('Demanding');
    expect(cards[0]!.textContent).toContain('Harbor Fund seeks two board seats at the next annual meeting.');
    expect(within(cards[1]!).getByTestId('catalyst-type').textContent).toBe('M&A opposition');
    expect(within(cards[1]!).getByTestId('catalyst-stance').textContent).toBe('Proposing');

    const first = within(cards[0]!).getAllByTestId('catalyst-citation');
    expect(first.map((chip) => chip.querySelector('button')?.textContent)).toEqual(['Item 4, paragraph 1']);
    expect(within(first[0]!).getByRole('link', { name: 'SEC EDGAR ↗' }).getAttribute('href')).toBe(THESIS_ITEM4.edgarUrl);

    const second = within(cards[1]!).getAllByTestId('catalyst-citation');
    expect(second.map((chip) => chip.textContent)).toEqual(['Exhibit 99.1, page 3, paragraph 1SEC EDGAR ↗', 'Exhibit 99.2, page 2, paragraph 5, text unavailable']);
    const exhibitLink = within(second[0]!).getByRole('link', { name: 'SEC EDGAR ↗' });
    expect(exhibitLink.getAttribute('href')).toBe(THESIS_EXHIBIT.edgarUrl);
    expect(exhibitLink.getAttribute('target')).toBe('_blank');
    expect(exhibitLink.getAttribute('rel')).toBe('noopener noreferrer');
    // A citation outside the loaded evidence keeps its label but offers nothing to inspect.
    expect(second[1]!.querySelector('button')).toBeNull();
    expect(second[1]!.querySelector('a')).toBeNull();

    expectNoJargon(thesis);
    expectNoJargon(row);

    await act(async () => { fireEvent.click(within(second[0]!).getByRole('button', { name: 'Show cited text: Exhibit 99.1, page 3, paragraph 1' })); });
    expect(within(detail).getByRole('tab', { name: /Evidence/ }).getAttribute('aria-selected')).toBe('true');
    const anchor = document.getElementById(`evidence-para-${EXHIBIT_CITE}`)!;
    expect(within(detail).getByTestId('current-evidence').contains(anchor)).toBe(true);
    expect(anchor.classList.contains('paragraph--highlighted')).toBe(true);
    expect(anchor.textContent).toContain(THESIS_EXHIBIT.text);
    const highlighted = within(detail)
      .getAllByTestId('evidence-paragraph')
      .filter((el) => el.classList.contains('paragraph--highlighted'));
    // Highlighted in current evidence and in permanent history, never on another paragraph.
    expect(highlighted).toHaveLength(2);
    expect(highlighted.every((el) => el.textContent?.includes(THESIS_EXHIBIT.text))).toBe(true);
  });

  it('keeps sample citations local and offers a single filing without a comparison', async () => {
    const data = thesisCampaign(VERIFIED_EXTRACTION, { filingCount: 1 });
    data.filings = data.filings.slice(-1);
    stubApi({
      campaigns: () => json(list('rel-a', [data.campaign])),
      detail: () => json({ releaseId: 'rel-a', builtAt: BUILT_AT, data }),
      current: () => json(health('rel-a', { sourceMode: 'sample_fixtures' })),
    });
    renderCampaigns();
    const preview = await screen.findByRole('button', { name: /View campaign/ });
    preview.focus();
    fireEvent.click(preview);
    const detail = await screen.findByTestId('campaign-detail');
    const diff = await within(detail).findByTestId('item4-diff');
    expect(diff.textContent).toContain('no amendments to compare');
    expect(diff.textContent).toContain('Sample evidence');
    expect(detail.textContent).toContain('Verified sample citations');
    expect(detail.querySelector('a[href*="sec.gov"]')).toBeNull();
    await act(async () => { fireEvent.click(within(detail).getByRole('button', { name: /Show cited text: Exhibit/ })); });
    const target = document.getElementById(`evidence-para-${EXHIBIT_CITE}`)!;
    expect(target.querySelector('a, button')?.textContent).toBe('Return to citation');
    fireEvent.keyDown(target, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement === preview).toBe(true));
  });

  it('repeats an instant jump, names the exact quote and returns to the invoking chip and row', async () => {
    const data = thesisCampaign(VERIFIED_EXTRACTION);
    data.extraction = { ...VERIFIED_EXTRACTION, catalysts: VERIFIED_EXTRACTION.catalysts.map((catalyst) => ({
      ...catalyst, paragraphIds: [EXHIBIT_CITE],
    })) };
    const { row, detail, thesis } = await renderThesis(data);
    const chips = within(thesis).getAllByRole('button', { name: /Show cited text: Exhibit/ });
    await openTab(detail, /Evidence/);
    const target = document.getElementById(`evidence-para-${EXHIBIT_CITE}`)!;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    for (const chip of [chips[0]!, chips[0]!, chips[1]!]) {
      chip.focus();
      await act(async () => { fireEvent.click(chip); });
      expect(document.activeElement === target).toBe(true);
      expect(target.getAttribute('tabindex')).toBe('-1');
      expect(target.getAttribute('aria-label')).toContain('Current');
      expect(document.getElementById(target.getAttribute('aria-describedby')!)?.textContent).toBe(THESIS_EXHIBIT.text);
      expect(target.querySelector('a, button')?.getAttribute('href')).toBe(THESIS_EXHIBIT.edgarUrl);
      fireEvent.click(within(target).getByRole('button', { name: 'Return to citation' }));
      expect(document.activeElement === chip).toBe(true);
    }
    expect(scroll).toHaveBeenCalledTimes(3);
    expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' });
    fireEvent.keyDown(chips[1]!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('campaign-detail')).toBeNull());
    expect(document.activeElement === row).toBe(true);
  });

  it('jumps into permanent history when the citation is absent from current evidence', async () => {
    const data = thesisCampaign(VERIFIED_EXTRACTION);
    data.currentActiveEvidence = [P];
    const { detail, thesis } = await renderThesis(data);
    await act(async () => { fireEvent.click(within(thesis).getByRole('button', { name: /Show cited text: Exhibit/ })); });
    const destination = document.activeElement!;
    expect(within(detail).getByTestId('permanent-history').contains(destination)).toBe(true);
    expect(destination.id).toBe(`evidence-para-${EXHIBIT_CITE}`);
    expect(destination.getAttribute('aria-label')).toContain('Permanent history');
    const evidence = within(detail).getByRole('tab', { name: /Evidence/ });
    await act(async () => { fireEvent.keyDown(evidence, { key: 'ArrowLeft' }); });
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' }); });
    expect(document.activeElement === evidence).toBe(true);
  });

  it('states plainly when a verified thesis has no catalysts', async () => {
    const { row, thesis } = await renderThesis(
      thesisCampaign({ ...VERIFIED_EXTRACTION, catalysts: [] }, { extractionScope: 'full_current_state' }),
    );
    expect(within(row).getByTestId('campaign-thesis-cell').textContent).toBe('Verified citationsNo catalysts stated');
    expect(within(thesis).getByTestId('badge-thesis').textContent).toBe('Verified citations');
    expect(thesis.textContent).toContain('No specific activist catalysts or proposals were stated in the verified filing text.');
    expect(within(thesis).queryAllByTestId('catalyst-card')).toHaveLength(0);
    expect(within(thesis).queryByTestId('thesis-incremental-note')).toBeNull();
    expectNoJargon(thesis);
  });

  it('shows a pending review state before extraction has run', async () => {
    stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    renderCampaigns();
    const rows = await screen.findAllByTestId('campaign-row');
    for (const row of rows) {
      expect(within(row).getByTestId('campaign-thesis-cell').textContent).toBe('Pending review');
    }
    const detail = await selectCampaign('Acme Corp');
    const thesis = within(detail).getByTestId('campaign-thesis');
    expect(within(thesis).getByTestId('badge-thesis').textContent).toBe('Pending review');
    expect(thesis.textContent).toContain(
      'Automated catalyst extraction has not been run for this campaign yet. Review Item 4 changes and filing evidence below.',
    );
    expectNoJargon(thesis);
  });

  it.each([
    {
      status: 'withheld_extraction_failed' as const,
      withheldReason: null,
      expected: 'could not be matched to the filing text with confidence',
    },
    {
      status: 'withheld_input_too_large' as const,
      withheldReason: 'The filing text in scope exceeds the length that can be summarized reliably.',
      expected: 'The filing text in scope exceeds the length that can be summarized reliably.',
    },
  ])('withholds the thesis with a plain-English reason ($status)', async ({ status, withheldReason, expected }) => {
    const { row, thesis } = await renderThesis(
      thesisCampaign({ ...VERIFIED_EXTRACTION, status, withheldReason, catalysts: [] }),
    );
    expect(within(row).getByTestId('campaign-thesis-cell').textContent).toBe('Withheld');
    expect(within(thesis).getByTestId('badge-thesis').textContent).toBe('Withheld');
    expect(thesis.textContent).toContain(expected);
    expect(within(thesis).queryAllByTestId('catalyst-card')).toHaveLength(0);
    expectNoJargon(thesis);
  });

  it('explains when no verified text was in scope', async () => {
    const { thesis } = await renderThesis(
      thesisCampaign({ ...VERIFIED_EXTRACTION, status: 'skipped_empty_scope', catalysts: [] }),
    );
    expect(within(thesis).getByTestId('badge-thesis').textContent).toBe('No text in scope');
    expect(thesis.textContent).toContain('No verified Item 4 or exhibit text was available to summarize for this campaign.');
    expectNoJargon(thesis);
  });

  it('filters campaigns by thesis status and lists the filter in the no-matches state', async () => {
    const api = stubApi({ campaigns: (url) => json(list('rel-a', filtered(url))), current: current('rel-a') });
    const { router } = renderCampaigns();
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(2);

    fireEvent.change(screen.getByRole('combobox', { name: 'Thesis' }), { target: { value: 'citations_valid' } });
    const empty = await screen.findByTestId('empty-no-matches');
    expect(api.listCalls().at(-1)!.searchParams.get('extractionStatus')).toBe('citations_valid');
    expect(router.state.location.search).toMatchObject({ thesis: 'citations_valid' });
    expect(empty.textContent).toContain('Thesis: Verified');
    expectNoJargon(empty);

    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(2);
    expect(router.state.location.search.thesis).toBeUndefined();
  });
});
