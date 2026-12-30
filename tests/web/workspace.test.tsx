// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiEnvelope,
  OverviewData,
  OverviewItem,
  ReleaseConflictResponse,
} from '../../src/shared/contracts.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { health } from './helpers.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BUILT_AT = '2026-12-06T14:05:00.000Z';

const ACME: OverviewItem = {
  id: '0000921669-26-000123',
  issuerCik: '0000320193',
  ticker: 'ACME',
  issuerName: 'Acme Corp',
  pillar: '13d',
  headline: 'Elm Partners discloses a 6.1% stake and seeks two board seats',
  filedAt: '2026-11-30',
  status: 'verified',
  withheldReason: null,
  edgarUrl: 'https://www.sec.gov/Archives/edgar/data/320193/000092166926000123/',
};

const GLOBEX: OverviewItem = {
  id: '0001104659-26-000456',
  issuerCik: '0000051143',
  ticker: 'GLBX',
  issuerName: 'Globex Holdings',
  pillar: '13d',
  headline: 'Harbor Fund amends its Schedule 13D',
  filedAt: '2026-11-28',
  status: 'withheld',
  withheldReason: 'Ownership percentage withheld: the cover page and Item 5 report different values.',
  edgarUrl: 'https://www.sec.gov/Archives/edgar/data/51143/000110465926000456/',
};

function overview(releaseId: string, items: OverviewItem[]): ApiEnvelope<OverviewData> {
  return {
    releaseId,
    builtAt: BUILT_AT,
    data: {
      summary: {
        totalItems: items.length,
        verifiedCount: items.filter((item) => item.status === 'verified').length,
        withheldCount: items.filter((item) => item.status === 'withheld').length,
        pillars: {
          d13: items.filter((item) => item.pillar === '13d').length,
          form4: items.filter((item) => item.pillar === 'form4').length,
          f13: items.filter((item) => item.pillar === '13f').length,
        },
      },
      items,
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

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Stubs fetch for the workspace routes and records every request URL. */
function stubApi(handlers: { overview: Handler; current: Handler; retained?: Handler }) {
  const calls: URL[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    calls.push(url);
    const effectiveInit = input instanceof Request ? { ...init, signal: init?.signal ?? input.signal } : init;
    if (url.pathname === '/api/overview') return handlers.overview(url, effectiveInit);
    if (url.pathname === '/api/health') return handlers.current(url, effectiveInit);
    if (url.pathname.startsWith('/api/releases/by-id/') && handlers.retained) return handlers.retained(url, effectiveInit);
    return json({ error: 'not_found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, overviewCalls: () => calls.filter((url) => url.pathname === '/api/overview') };
}

function renderWorkspace(path: string) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const appDefaults = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...appDefaults, retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

beforeEach(() => {
  // jsdom has no layout; the router resets scroll on the initial navigation.
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Edge states
// ---------------------------------------------------------------------------

describe('analyst workspace edge states', () => {
  it('shows the retained snapshot source and filing dates on a pinned URL', async () => {
    stubApi({
      overview: () => json(overview('sample', [ACME])),
      current: () => json(health('current', { sourceMode: 'edgar_release' })),
      retained: () => json(health('sample', {
        sourceMode: 'sample_fixtures',
        filingCoverage: { schedule13d: { earliest: '2026-11-30', latest: '2026-11-30' }, form4: null, form13f: null },
      })),
    });
    renderWorkspace('/?releaseId=sample');
    const status = await screen.findByTestId('snapshot-pill');
    await within(status).findByText('Sample data');
    expect(status.textContent).toContain('Latest filings');
    expect(status.querySelector('time[datetime="2026-11-30"]')).not.toBeNull();
    expect(status.querySelector(`time[datetime="${BUILT_AT}"]`)).not.toBeNull();
    expect(within(status).queryByText('SEC EDGAR snapshot')).toBeNull();
    const summary = await screen.findByRole('region', { name: 'Snapshot summary' });
    const latest = summary.querySelector('time[datetime="2026-11-30"]');
    expect(latest).not.toBeNull();
    expect(latest?.closest('details')).toBeNull();
    expect(summary.querySelectorAll('time')).toHaveLength(1);
  });

  it('notices a new release within one status poll, even after a failed one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let latest = 'rel-a';
    let failing = false;
    const api = stubApi({
      overview: () => json(overview('rel-a', [ACME])),
      current: () => failing ? json({ error: 'internal_error' }, 500) : json(health(latest, { sourceMode: 'edgar_release' })),
      retained: () => json(health('rel-a', { sourceMode: 'sample_fixtures' })),
    });
    const retainedCalls = () => api.calls.filter((url) => url.pathname === '/api/releases/by-id/rel-a');
    renderWorkspace('/');
    const status = await screen.findByTestId('snapshot-pill');
    await within(status).findByText('SEC EDGAR snapshot');

    // A failed poll keeps the last known status, and the next good one still finds the new release.
    failing = true;
    const polls = () => api.calls.filter((url) => url.pathname === '/api/health').length;
    const before = polls();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(polls()).toBeGreaterThan(before);
    expect(within(status).getByText('SEC EDGAR snapshot')).toBeTruthy();
    expect(retainedCalls()).toHaveLength(0);
    failing = false;
    latest = 'rel-b';
    await vi.advanceTimersByTimeAsync(30_000);
    await within(status).findByText('Sample data');
    expect(retainedCalls().length).toBeGreaterThan(0);
    expect(api.calls.some((url) => url.pathname === '/api/releases/current')).toBe(false);
  });

  it('names the page, then the open panel, in the browser tab', async () => {
    stubApi({ overview: () => json(overview('rel-a', [ACME])), current: () => json(health('rel-a')) });
    renderWorkspace(`/?selected=${ACME.id}`);
    const dialog = await screen.findByRole('dialog', { name: / result$/ });
    expect(document.title).toMatch(/^Acme Corp .+ result, ActivistRadar$/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close filing detail' }));
    await waitFor(() => expect(document.title).toBe('Filing overview, ActivistRadar'));
  });

  it('says that an address leads nowhere, instead of naming the overview', async () => {
    stubApi({ overview: () => json(overview('rel-a', [ACME])), current: () => json(health('rel-a')) });
    renderWorkspace('/no-such-page');
    expect(await screen.findByRole('heading', { level: 1, name: 'Page not found' })).toBeTruthy();
    expect(document.title).toBe('Page not found, ActivistRadar');
    fireEvent.click(within(screen.getByRole('main')).getByRole('link', { name: 'Go to the overview' }));
    await screen.findByRole('heading', { level: 1, name: 'Filing overview' });
    expect(document.title).toBe('Filing overview, ActivistRadar');
  });

  it('labels the status when health fails or nothing is published', async () => {
    stubApi({ overview: () => json(NO_RELEASE, 503), current: () => json({ error: 'internal_error' }, 500) });
    renderWorkspace('/');
    await screen.findByText('Snapshot status unavailable');
    cleanup();
    stubApi({ overview: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderWorkspace('/');
    await screen.findByText('No filings are available right now');
    cleanup();
    stubApi({ overview: () => json(NO_RELEASE, 503), current: () => json({ error: 'internal_error' }, 503) });
    renderWorkspace('/');
    await screen.findAllByText('No filings are available right now');
  });

  it('keeps the labelled sample screen while Return to latest waits, then swaps it for EDGAR data at once', async () => {
    let resolveLatest!: (response: Response) => void;
    const latest = new Promise<Response>((resolve) => { resolveLatest = resolve; });
    const api = stubApi({
      overview: (url) => url.searchParams.get('releaseId') === 'edgar' ? latest : json(overview('sample', [ACME])),
      current: () => json(health('edgar', { sourceMode: 'edgar_release' })),
      retained: () => json(health('sample', { sourceMode: 'sample_fixtures' })),
    });
    renderWorkspace(`/?releaseId=sample&selected=${ACME.id}`);
    const status = await screen.findByTestId('snapshot-pill');
    await within(status).findByText('Sample data');
    expect((await screen.findByTestId('evidence-row')).textContent).toContain('Acme Corp');
    expect((await screen.findByTestId('evidence-drawer')).textContent).toContain('Acme Corp');

    const dialog = screen.getByRole('dialog', { name: / result$|^13F manager/ });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(api.overviewCalls().at(-1)!.searchParams.get('releaseId')).toBe('edgar'));
    expect(screen.getByTestId('evidence-row').textContent).toContain('Acme Corp');
    expect(screen.getByTestId('evidence-drawer').textContent).toContain('Acme Corp');
    expect(within(status).getByText('Sample data')).toBeTruthy();
    expect(within(status).queryByText('SEC EDGAR snapshot')).toBeNull();

    resolveLatest(json(overview('edgar', [GLOBEX])));
    await within(status).findByText('SEC EDGAR snapshot');
    expect((await screen.findByTestId('evidence-row')).textContent).toContain('Globex Holdings');
    expect(screen.queryByText('Acme Corp')).toBeNull();
  });

  it('updates a pinned filing in the open detail and keeps the selection and filters', async () => {
    const updated = { ...ACME, headline: 'Latest filing evidence' };
    stubApi({
      overview: (url) => url.searchParams.get('releaseId') === 'old' ? json(overview('old', [ACME])) : json(overview('new', [updated])),
      current: () => json(health('new')),
      retained: () => json(health('old')),
    });
    const { router } = renderWorkspace(`/?releaseId=old&selected=${ACME.id}&status=verified&q=Acme`);
    const dialog = await screen.findByRole('dialog', { name: / result$|^13F manager/ });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load latest data' }));
    await screen.findByText(updated.headline, { selector: 'dialog p' });
    const refreshed = screen.getByRole('dialog', { name: / result$|^13F manager/ });
    expect(refreshed.textContent).not.toContain(ACME.headline);
    expect(within(refreshed).queryByRole('button', { name: 'Load latest data' })).toBeNull();
    expect(router.state.location.search).toEqual({ selected: ACME.id, status: 'verified', q: 'Acme' });
  });

  it('shows onboarding when no release has been published (503)', async () => {
    stubApi({ overview: () => json(NO_RELEASE, 503), current: () => json(health(null)) });
    renderWorkspace('/');

    const card = await screen.findByTestId('empty-no-release');
    expect(card.textContent).toContain('No filings are available right now');
    expect(card.textContent).not.toContain('pnpm');
    await waitFor(() => expect(screen.getByTestId('snapshot-pill').textContent).toContain('No filings are available right now'));
    expect(screen.queryByTestId('evidence-row')).toBeNull();
  });

  it('shows a no-matches state and restores rows on "Clear filters"', async () => {
    const api = stubApi({
      overview: (url) => json(overview('rel-a', url.searchParams.get('q') ? [] : [ACME, GLOBEX])),
      current: () => json(health('rel-a')),
    });
    renderWorkspace('/?q=zzz&status=verified');

    const empty = await screen.findByTestId('empty-no-matches');
    expect(empty.textContent).toContain('No results match these filters');
    expect(empty.textContent).toContain('Search “zzz”');
    expect(empty.textContent).toContain('Status: Verified');
    expect((screen.getByRole('searchbox', { name: 'Search results' }) as HTMLInputElement).value).toBe('zzz');

    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));

    expect(await screen.findAllByTestId('evidence-row')).toHaveLength(2);
    expect(screen.queryByTestId('empty-no-matches')).toBeNull();
    expect((screen.getByRole('searchbox', { name: 'Search results' }) as HTMLInputElement).value).toBe('');
    const last = api.overviewCalls().at(-1)!;
    expect(last.searchParams.get('q')).toBeNull();
    expect(last.searchParams.get('status')).toBeNull();
  });

  it('labels withheld evidence explicitly with its reason and an SEC EDGAR link', async () => {
    stubApi({
      overview: () => json(overview('rel-a', [ACME, GLOBEX])),
      current: () => json(health('rel-a')),
    });
    renderWorkspace('/');

    const rows = await screen.findAllByTestId('evidence-row');
    const withheldRow = rows.find((row) => row.textContent?.includes('Globex Holdings'))!;
    expect(within(withheldRow).getByTestId('badge-withheld').textContent).toContain('Withheld');
    expect(withheldRow.textContent).toContain(GLOBEX.withheldReason!);
    const rowLink = within(withheldRow).getByRole('link', { name: /SEC EDGAR/ });
    expect(rowLink.getAttribute('href')).toBe(GLOBEX.edgarUrl);
    expect(rowLink.getAttribute('target')).toBe('_blank');
    expect(rowLink.getAttribute('rel')).toBe('noopener noreferrer');

    // Pressing Enter on the focused SEC EDGAR link must not be hijacked by the row handler.
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    rowLink.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();

    fireEvent.click(withheldRow);
    const drawer = await screen.findByTestId('evidence-drawer');
    expect(drawer.textContent).toContain('Globex Holdings');
    expect(drawer.textContent).toContain('GLBX');
    expect(drawer.textContent).toContain(GLOBEX.issuerCik);
    expect(drawer.textContent).toContain('Why this is withheld');
    expect(drawer.textContent).toContain(GLOBEX.withheldReason!);
    expect(within(drawer).getByTestId('badge-withheld').textContent).toContain('Withheld');
    expect(within(drawer).getByRole('link', { name: 'View on SEC EDGAR ↗' }).getAttribute('href')).toBe(GLOBEX.edgarUrl);

    expect(document.body.textContent).not.toContain('0*');
  });

  it('closes filing detail with Escape while keeping filters, selection context, and row focus', async () => {
    stubApi({
      overview: () => json(overview('rel-a', [ACME, GLOBEX])),
      current: () => json(health('rel-a')),
    });
    const { router } = renderWorkspace('/?q=acme');
    const row = (await screen.findAllByTestId('evidence-row')).find((item) => item.textContent?.includes('Acme Corp'))!;
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });

    const drawer = await screen.findByTestId('evidence-drawer');
    expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: 'Close filing detail' }));
    expect(router.state.location.search).toMatchObject({ q: 'acme', selected: ACME.id });
    fireEvent.keyDown(drawer, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByTestId('evidence-drawer')).toBeNull());
    expect(router.state.location.search).toMatchObject({ q: 'acme' });
    expect(router.state.location.search.selected).toBeUndefined();
    expect(document.activeElement).toBe(row);
  });

  it('shows a refresh banner on 409 that keeps search and selection, then loads the latest snapshot', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      currentReleaseId: 'rel-b',
      message: 'This snapshot is no longer available.',
    };
    const api = stubApi({
      overview: (url) => {
        const releaseId = url.searchParams.get('releaseId');
        const q = url.searchParams.get('q');
        if (releaseId === 'rel-a' && q) return json(conflict, 409);
        // Simulate rel-b also being pruned before the analyst clicks "Load latest snapshot":
        // only an unpinned request or rel-c succeeds.
        if (releaseId === 'rel-b') {
          return json({ ...conflict, currentReleaseId: 'rel-c' }, 409);
        }
        if (releaseId === null && q) return json(overview('rel-c', [ACME]));
        if (releaseId === 'rel-c') return json(overview('rel-c', q ? [ACME] : [ACME, GLOBEX]));
        return json(overview('rel-a', [ACME, GLOBEX]));
      },
      current: () => json(health('rel-c')),
    });
    const { router } = renderWorkspace('/');

    // Select a filing on the initially pinned snapshot (rel-a).
    const rows = await screen.findAllByTestId('evidence-row');
    fireEvent.click(rows.find((row) => row.textContent?.includes('Acme Corp'))!);
    expect((await screen.findByTestId('evidence-drawer')).textContent).toContain('Acme Corp');

    // Searching re-queries the pinned rel-a, which has since been evicted.
    const searchBox = screen.getByRole('searchbox', { name: 'Search results' });
    fireEvent.change(searchBox, { target: { value: 'acme' } });

    const banner = await screen.findByTestId('banner-release-expired');
    const evictedCall = api.overviewCalls().at(-1)!;
    expect(evictedCall.searchParams.get('releaseId')).toBe('rel-a');
    expect(evictedCall.searchParams.get('q')).toBe('acme');
    expect((searchBox as HTMLInputElement).value).toBe('acme');
    expect(screen.getByTestId('evidence-drawer').textContent).toContain('Acme Corp');
    expect(router.state.location.search).toMatchObject({ q: 'acme', selected: ACME.id });

    fireEvent.click(within(banner).getByRole('button', { name: 'Load latest data' }));

    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    const latestCall = api.overviewCalls().at(-1)!;
    expect(latestCall.searchParams.get('releaseId')).toBe('rel-c');
    expect(latestCall.searchParams.get('q')).toBe('acme');
    expect((searchBox as HTMLInputElement).value).toBe('acme');
    await waitFor(() => expect(screen.getAllByTestId('evidence-row')).toHaveLength(1));
    expect(screen.getByTestId('evidence-drawer').textContent).toContain('Acme Corp');
  });

  it('fetches the latest snapshot afresh when clicking Return to latest after a newer release publishes', async () => {
    let latestRelease = 'rel-a';
    const api = stubApi({
      overview: (url) => {
        const releaseId = url.searchParams.get('releaseId');
        if (releaseId === 'rel-a') return json(overview('rel-a', [ACME]));
        if (latestRelease === 'rel-b') return json(overview('rel-b', [ACME, GLOBEX]));
        return json(overview('rel-a', [ACME]));
      },
      current: () => json(health(latestRelease)),
    });
    const { router } = renderWorkspace('/');

    // Initial load caches the unpinned overview as rel-a and pins rel-a.
    expect(await screen.findAllByTestId('evidence-row')).toHaveLength(1);

    // Navigate to an explicit pinned URL for rel-a, then publish rel-b.
    await router.navigate({ to: '/', search: { releaseId: 'rel-a' } });
    latestRelease = 'rel-b';

    const pinned = await screen.findByTestId('pinned-release');
    fireEvent.click(within(pinned).getByRole('button', { name: 'Load latest data' }));

    // Must fetch the verified latest release instead of re-pinning cached rel-a.
    await waitFor(() => expect(screen.getAllByTestId('evidence-row')).toHaveLength(2));
    expect(api.overviewCalls().at(-1)!.searchParams.get('releaseId')).toBe('rel-b');
    expect(screen.queryByTestId('pinned-release')).toBeNull();
  });

  it('renders a completed conflict state instead of Loading filings on an expired deep link', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      currentReleaseId: 'rel-b',
      message: 'This snapshot is no longer available.',
    };
    stubApi({
      overview: (url) => {
        if (url.searchParams.get('releaseId') === 'rel-expired') return json(conflict, 409);
        return json(overview('rel-b', [ACME, GLOBEX]));
      },
      current: () => json(health('rel-b')),
    });

    renderWorkspace('/?releaseId=rel-expired');

    const expiredCard = await screen.findByTestId('banner-release-expired');
    expect(expiredCard.textContent).toContain('This version of the data is no longer available. Your search and filters are kept.');
    expect(screen.getAllByRole('button', { name: 'Load latest data' })).toHaveLength(1);
    expect(screen.queryByText('Loading results…')).toBeNull();

    fireEvent.click(within(expiredCard).getByRole('button', { name: 'Load latest data' }));
    expect(await screen.findAllByTestId('evidence-row')).toHaveLength(2);
    expect(screen.queryByTestId('banner-release-expired')).toBeNull();
  });

  it('disables Load latest snapshot while a recovery request is in flight so double-clicks do not abort it', async () => {
    const conflict: ReleaseConflictResponse = {
      error: 'release_evicted',
      currentReleaseId: 'rel-b',
      message: 'This snapshot is no longer available.',
    };
    let resolveLatest!: (response: Response) => void;
    let unpinnedCalls = 0;
    let aborted = false;
    stubApi({
      overview: (url, init) => {
        if (url.searchParams.get('releaseId') === 'rel-expired') return json(conflict, 409);
        unpinnedCalls++;
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
          resolveLatest = resolve;
        });
      },
      current: () => json(health('rel-b')),
    });

    renderWorkspace('/?releaseId=rel-expired');

    const banner = await screen.findByTestId('banner-release-expired');
    const bannerBtn = within(banner).getByRole('button', { name: 'Load latest data' }) as HTMLButtonElement;

    fireEvent.click(bannerBtn);
    await waitFor(() => expect(unpinnedCalls).toBe(1));
    expect(bannerBtn.disabled).toBe(true);

    // Second click while in flight must be ignored and must not abort the active request.
    fireEvent.click(bannerBtn);
    expect(aborted).toBe(false);
    expect(unpinnedCalls).toBe(1);

    resolveLatest(json(overview('rel-b', [ACME, GLOBEX])));
    await waitFor(() => expect(screen.queryByTestId('banner-release-expired')).toBeNull());
    expect(await screen.findAllByTestId('evidence-row')).toHaveLength(2);
    expect(aborted).toBe(false);
  });
});

describe('long overview lists', () => {
  const FILINGS: OverviewItem[] = Array.from({ length: 250 }, (_, i) => ({
    ...ACME,
    id: `filing-${i}`,
    issuerName: `Issuer ${i}`,
    pillar: i % 2 ? 'form4' : '13d',
    status: i % 5 ? 'verified' : 'withheld',
  }));

  /** Filters and limits like the API: the summary always covers the whole release. */
  function stubLongList(intercept: (url: URL) => Response | Promise<unknown> | undefined = () => undefined) {
    return stubApi({
      overview: async (url) => {
        const intercepted = await intercept(url);
        if (intercepted instanceof Response) return intercepted;
        const param = (name: string) => url.searchParams.get(name);
        const matches = FILINGS.filter((item) =>
          item.issuerName.toLowerCase().includes(param('q')?.toLowerCase() ?? '')
          && (!param('pillar') || item.pillar === param('pillar'))
          && (!param('status') || item.status === param('status')));
        const envelope = overview('rel-a', FILINGS);
        const limit = param('limit');
        return json({ ...envelope, data: { ...envelope.data, items: matches.slice(0, limit ? Number(limit) : undefined) } });
      },
      current: () => json(health('rel-a')),
    });
  }
  const rows = () => screen.queryAllByTestId('evidence-row');
  /** Holds a response back until the test opens it. */
  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open: () => open() };
  }

  it('shows the first 100 filings with full totals, then all of them on request', async () => {
    const api = stubLongList();
    renderWorkspace('/');
    await screen.findByText('First 100 of 250 results shown');
    expect(rows()).toHaveLength(100);
    screen.getByText('. In all, 200 verified and 50 withheld');
    expect(api.overviewCalls().every((url) => url.searchParams.get('limit') === '101')).toBe(true);

    const button = screen.getByRole('button', { name: 'Show all results' });
    button.focus();
    fireEvent.click(button);
    await screen.findByText('250 results, 200 verified, 50 withheld');
    expect(rows()).toHaveLength(250);
    expect(document.activeElement).toBe(rows()[100]);
    expect(screen.queryByRole('button', { name: 'Show all results' })).toBeNull();
    expect(api.overviewCalls().at(-1)!.searchParams.get('limit')).toBeNull();
  });

  it.each([
    ['/?pillar=form4', 'First 100 of 125 results shown'],
    ['/?status=verified', 'First 100 of 200 results shown'],
    ['/?q=issuer', 'First 100 matching results shown'],
    ['/?pillar=13d&status=verified', '100 results shown'],
    ['/?q=Issuer%20249', '1 result shown'],
  ])('says how many filings match %s', async (path, text) => {
    stubLongList();
    renderWorkspace(path);
    await screen.findByText(text);
    expect(Boolean(screen.queryByRole('button', { name: 'Show all results' }))).toBe(text.startsWith('First'));
  });

  it('leaves focus alone when the user moves on before the full list lands', async () => {
    const full = gate();
    stubLongList((url) => (url.searchParams.has('limit') ? undefined : full.opened));
    renderWorkspace('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Show all results' }));
    await screen.findByRole('button', { name: 'Loading all results…' });
    const box = screen.getByRole('searchbox', { name: 'Search results' });
    box.focus();
    full.open();
    await screen.findByText('250 results, 200 verified, 50 withheld');
    expect(document.activeElement).toBe(box);
  });

  it('keeps the count of the rows on screen while a filter loads', async () => {
    const filtered = gate();
    stubLongList((url) => (url.searchParams.has('pillar') ? filtered.opened : undefined));
    const { router } = renderWorkspace('/');
    await screen.findByText('First 100 of 250 results shown');
    fireEvent.click(screen.getByRole('button', { name: 'Form 4' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ pillar: 'form4' }));
    screen.getByText('First 100 of 250 results shown');
    filtered.open();
    await screen.findByText('First 100 of 125 results shown');
  });

  it('does not move focus after "Show all" when the user clicks elsewhere', async () => {
    const full = gate();
    stubLongList((url) => (url.searchParams.has('limit') ? undefined : full.opened));
    renderWorkspace('/?pillar=form4');
    const showAll = await screen.findByRole('button', { name: 'Show all results' });
    showAll.focus();
    fireEvent.click(showAll);
    await screen.findByRole('button', { name: 'Loading all results…' });
    showAll.blur();
    full.open();
    await screen.findByText('125 results shown');
    expect(document.activeElement).toBe(document.body);
  });

  it('goes back to the first 100 when the filters change after "Show all"', async () => {
    const api = stubLongList();
    renderWorkspace('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Show all results' }));
    await screen.findByText('250 results, 200 verified, 50 withheld');
    fireEvent.click(screen.getByRole('button', { name: 'Form 4' }));
    await screen.findByText('First 100 of 125 results shown');
    expect(rows()).toHaveLength(100);
    expect(api.overviewCalls().at(-1)!.searchParams.get('limit')).toBe('101');
    fireEvent.click(within(screen.getByRole('group', { name: 'Filing type' })).getByRole('button', { name: 'All' }));
    await screen.findByText('First 100 of 250 results shown');
    expect(rows()).toHaveLength(100);
  });

  it('does not load every filing when the linked one is on the first page of a new filter', async () => {
    const api = stubLongList();
    const { router } = renderWorkspace('/');
    await screen.findByText('First 100 of 250 results shown');
    // Past the first 100 overall, within the first 100 Form 4 filings.
    await router.navigate({ to: '/', search: { pillar: 'form4', selected: 'filing-151' } });
    expect((await screen.findByTestId('evidence-drawer')).textContent).toContain('Issuer 151');
    expect(api.overviewCalls().every((url) => url.searchParams.get('limit') === '101')).toBe(true);
  });

  it('drops the button when the snapshot is replaced while all results load', async () => {
    stubLongList((url) => (url.searchParams.has('limit') ? undefined : json({
      error: 'release_evicted', currentReleaseId: 'rel-b', message: 'This snapshot is no longer available.',
    }, 409)));
    renderWorkspace('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Show all results' }));
    await screen.findByTestId('banner-release-expired');
    screen.getByText('First 100 of 250 results shown');
    expect(rows()).toHaveLength(100);
    expect(screen.queryByRole('button', { name: /all results/ })).toBeNull();
  });

  it('opens a linked filing that sits past the first 100', async () => {
    stubLongList();
    renderWorkspace('/?selected=filing-240');
    expect((await screen.findByTestId('evidence-drawer')).textContent).toContain('Issuer 240');
    expect(rows()).toHaveLength(250);
  });
});

it('explains a stale selection and clears it without dropping the filter', async () => {
  stubApi({ overview: () => json(overview('rel-a', [ACME])), current: () => json(health('rel-a')) });
  const { router } = renderWorkspace('/?selected=missing&pillar=13d');
  await screen.findByText('Result unavailable in this view');
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  await waitFor(() => expect(router.state.location.search.selected).toBeUndefined());
  expect(router.state.location.search.pillar).toBe('13d');
});

it('opens the pinned pair audit without attributing a manager CIK or URL to an unmapped issuer', async () => {
  const pair: OverviewItem = { ...ACME, id: '13f:edge:2026Q3:0000320193:0000051143', pillar: '13f', ticker: null };
  stubApi({ overview: () => json(overview('rel-a', [pair])), current: () => json(health('rel-a', { sourceMode: 'edgar_release' })) });
  renderWorkspace('/?selected=' + pair.id);
  const drawer = await screen.findByTestId('evidence-drawer');
  expect(drawer.textContent).toContain('Issuer CIK unavailable');
  expect(within(drawer).getByText('13F evidence date')).toBeTruthy();
  expect(screen.getByText(/acceptance date when known, otherwise the filing date/)).toBeTruthy();
  expect(drawer.textContent).not.toContain(pair.issuerCik);
  expect(drawer.querySelector('a[href^="https:"]')).toBeNull();
  const audit = within(drawer).getByRole('link', { name: /pair audit/i });
  await waitFor(() => expect(audit.getAttribute('href')).toContain('releaseId=rel-a'));
  expect(audit.getAttribute('href')).toContain('quarter=2026Q3');
});

it('marks sample evidence at the source without navigating to a constructed URL', async () => {
  stubApi({ overview: () => json(overview('rel-a', [ACME])), current: () => json(health('rel-a', { sourceMode: 'sample_fixtures' })) });
  renderWorkspace('/?selected=' + ACME.id);
  const drawer = await screen.findByTestId('evidence-drawer');
  await within(drawer).findByText('Sample evidence');
  expect(drawer.querySelector('a[href^="https:"]')).toBeNull();
});

it('withholds destinations until the source is known', async () => {
  stubApi({ overview: () => json(overview('rel-a', [GLOBEX])), current: () => json(health('rel-a', { sourceMode: 'unknown' })) });
  renderWorkspace('/?selected=' + GLOBEX.id);
  const drawer = await screen.findByTestId('evidence-drawer');
  await screen.findByText('Snapshot source unknown', { selector: 'strong' });
  expect(within(drawer).getByText('Source unconfirmed')).toBeTruthy();
  expect(document.querySelector('a[href*="sec.gov"]')).toBeNull();
});

it('shows a withheld manager identity without inventing an issuer or a ticker', async () => {
  const manager: OverviewItem = { ...GLOBEX, pillar: '13f', id: '13f:manager:0000051143:2026Q2', ticker: null };
  stubApi({ overview: () => json(overview('rel-a', [manager])), current: () => json(health('rel-a')) });
  renderWorkspace('/?selected=' + manager.id);
  const drawer = await screen.findByTestId('evidence-drawer');
  expect(drawer.textContent).toContain('Manager CIK 0000051143');
  expect(drawer.textContent).not.toContain('Ticker');
  expect(within(drawer).queryByText(/Explore/)).toBeNull();
  expect(within(drawer).getByRole('link', { name: /manager audit/i }).getAttribute('href')).toContain('quarter=2026Q2');
});
