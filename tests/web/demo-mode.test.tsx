// @vitest-environment jsdom
/**
 * Static demo mode: the in-browser Hono app over the sample demo snapshot, the demo banner and
 * its guided tour chips. Offline: the sample release is built from committed fixtures in a temp dir.
 */
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoSnapshotPayloadSchema, type DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import { setApiFetch } from '../../src/web/api/client.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { createDemoFetch, initDemoMode, type DemoModeInfo } from '../../src/web/demo/bootstrap.ts';

/**
 * The sample snapshot is exported by the real `build:demo-data` CLI in a child Node process: under
 * jsdom, Vite rewrites the Postgres/PGlite client's `new URL(..., import.meta.url)` SQL paths. Node modules
 * load by non-literal specifier so this browser-typed (`tsconfig.web.json`) program never includes them.
 */
const nodeImport = <T,>(specifier: string): Promise<T> => import(/* @vite-ignore */ specifier) as Promise<T>;

interface NodeFs {
  mkdtemp(prefix: string): Promise<string>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
}
type ExecFile = (file: string, args: string[], callback: (error: Error | null) => void) => void;

let fs: NodeFs;
let outDir: string;
let json: string;
let payload: DemoSnapshotPayload;

beforeAll(async () => {
  fs = await nodeImport<NodeFs>('node:fs/promises');
  const { tmpdir } = await nodeImport<{ tmpdir(): string }>('node:os');
  const { execFile } = await nodeImport<{ execFile: ExecFile }>('node:child_process');
  outDir = await fs.mkdtemp(`${tmpdir()}/ar-demo-mode-`);
  const out = `${outDir}/demo-snapshot.json`;
  await new Promise<void>((resolve, reject) =>
    execFile('node_modules/.bin/tsx', ['src/cli/export-demo.ts', '--out', out], (error) =>
      error ? reject(error) : resolve(),
    ),
  );
  json = await fs.readFile(out, 'utf8');
  payload = DemoSnapshotPayloadSchema.parse(JSON.parse(json));
}, 120_000);

afterAll(async () => {
  if (outDir) await fs.rm(outDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  setApiFetch(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderApp(demoMode: DemoModeInfo | null) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: ['/'] }) });
  const appDefaults = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...appDefaults, retry: false } } });
  render(<App router={router} queryClient={queryClient} demoMode={demoMode} />);
  return { router };
}

async function bootDemo(): Promise<DemoModeInfo> {
  const fetchFn = vi.fn(async () => new Response(json, { headers: { 'content-type': 'application/json' } }));
  const info = await initDemoMode({ snapshotUrl: '/activist-radar/demo-snapshot.json', fetchFn });
  expect(fetchFn).toHaveBeenCalledWith('/activist-radar/demo-snapshot.json');
  return info;
}

describe('createDemoFetch', () => {
  it('serves relative, absolute GitHub Pages and unknown API URLs from the static snapshot', async () => {
    const demoFetch = createDemoFetch(payload);

    const health = await demoFetch('/api/health');
    expect(health.status).toBe(200);

    const overview = await demoFetch('https://diegod96.github.io/api/overview?q=KVUE');
    expect(overview.status).toBe(200);
    const body = (await overview.json()) as { data: { items: { ticker: string | null }[] } };
    expect(body.data.items.length).toBeGreaterThan(0);
    expect(body.data.items.every((item) => item.ticker === 'KVUE')).toBe(true);

    const viaRequest = await demoFetch(new Request('https://diegod96.github.io/api/campaigns'));
    expect(viaRequest.status).toBe(200);

    const unknown = await demoFetch('/api/unknown');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not_found' });

    const protoCampaign = await demoFetch('/api/campaigns/constructor');
    expect(protoCampaign.status).toBe(404);
    const protoCluster = await demoFetch('/api/clusters/toString');
    expect(protoCluster.status).toBe(404);
  });

  it('rejects a missing snapshot with a clear error', async () => {
    const fetchFn = vi.fn(async () => new Response('nope', { status: 404 }));
    await expect(initDemoMode({ snapshotUrl: '/demo-snapshot.json', fetchFn })).rejects.toThrow(
      'Could not load /demo-snapshot.json (HTTP 404).',
    );
  });
});

describe('demo banner & guided tour', () => {
  it('keeps a tour link available across a pointer blur with no focus destination', async () => {
    const { router } = renderApp(await bootDemo());
    const tour = await screen.findByText('Guided tour');
    const disclosure = tour.closest('details')!;
    fireEvent.click(tour);
    const link = within(disclosure).getByTestId('tour-chip-overlap');
    fireEvent.pointerDown(link);
    fireEvent.blur(tour, { relatedTarget: null });
    expect(disclosure.open).toBe(true);
    fireEvent.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe('/overlap'));
    expect(disclosure.open).toBe(false);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('keeps snapshot text selectable and dismisses on outside pointer or focus', async () => {
    renderApp(await bootDemo());
    const summary = (await screen.findByText('Sample data')).closest('summary')!;
    const disclosure = summary.closest('details')!;
    const outside = screen.getByRole('searchbox');
    fireEvent.click(summary);
    fireEvent.pointerDown(within(disclosure).getByText(payload.releaseId));
    fireEvent.blur(summary, { relatedTarget: null });
    expect(disclosure.open).toBe(true);
    // A selection drag ending outside sends its click to the nearest common ancestor.
    fireEvent.pointerUp(document.body);
    fireEvent.click(document.body, { detail: 1 });
    expect(disclosure.open).toBe(true);
    fireEvent.pointerDown(outside);
    expect(disclosure.open).toBe(false);
    fireEvent.click(summary);
    fireEvent.click(outside, { detail: 0 });
    expect(disclosure.open).toBe(false);
    fireEvent.click(summary);
    summary.focus();
    outside.focus();
    expect(disclosure.open).toBe(false);
  });

  it('dismisses a disclosure on Escape or focus elsewhere after clicking non-focusable text', async () => {
    renderApp(await bootDemo());
    const summary = (await screen.findByText('Sample data')).closest('summary')!;
    const disclosure = summary.closest('details')!;
    const tour = screen.getByText('Guided tour');
    const clickSnapshotText = () => {
      summary.focus();
      fireEvent.click(summary);
      fireEvent.pointerDown(within(disclosure).getByText(payload.releaseId));
      summary.blur();
      expect(document.activeElement).toBe(document.body);
      expect(disclosure.open).toBe(true);
    };
    clickSnapshotText();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(disclosure.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    clickSnapshotText();
    tour.focus();
    expect(disclosure.open).toBe(false);
    fireEvent.click(tour);
    expect(tour.closest('details')!.open).toBe(true);
  });

  it('shows the read-only banner with three tour chips', async () => {
    const demoMode = await bootDemo();
    expect(demoMode).toMatchObject({ sourceMode: 'sample_fixtures', releaseId: payload.releaseId });
    renderApp(demoMode);

    const banner = await screen.findByTestId('demo-banner');
    expect(banner.textContent).toContain('Includes simulated filings and thesis summaries');
    const tour = within(banner).getByText('Guided tour');
    expect(tour.closest('details')!.open).toBe(false);
    fireEvent.click(tour);
    expect(tour.closest('details')!.open).toBe(true);
    expect(banner.textContent).toContain('Read-only demo');
    expect(within(banner).getByRole('link', { name: 'Run locally for live EDGAR ingest' }).getAttribute('target')).toBe(
      '_blank',
    );
    for (const id of ['tour-chip-overlap', 'tour-chip-campaign', 'tour-chip-cluster']) {
      within(banner).getByTestId(id);
    }
    // The snapshot pill is served by the in-browser app too.
    const status = await screen.findByText('Sample data');
    const panel = status.closest('[role="status"]')!;
    fireEvent.click(status);
    expect(status.closest('details')!.open).toBe(true);
    expect(panel.textContent).toContain('Includes simulated filings and thesis summaries');
    expect(panel.textContent).toContain('Latest filings');
    expect(panel.querySelector(`time[datetime="${payload.builtAt}"]`)).not.toBeNull();
    expect(panel.querySelector('time[datetime="2026-11-23"]')).not.toBeNull();
    fireEvent.keyDown(status, { key: 'Escape' });
    expect(status.closest('details')!.open).toBe(false);
    expect(document.activeElement).toBe(status.closest('summary'));
    // One fixed snapshot: nothing newer to offer or look for.
    expect(screen.queryByTestId('snapshot-prompt')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check for a new snapshot', hidden: true })).toBeNull();
  });

  it('opens the 13F overlap edge audit drawer', async () => {
    const { router } = renderApp(await bootDemo());
    fireEvent.click(await screen.findByText('Guided tour'));
    fireEvent.click(await screen.findByTestId('tour-chip-overlap'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/overlap'));
    expect(router.state.location.search).toMatchObject({ quarter: '2026Q3', edge: payload.tour.overlap!.edgeId });
    const drawer = await screen.findByTestId('edge-audit-drawer');
    await waitFor(() => within(drawer).getByTestId('edge-overlap-pct'));
    expect(drawer.textContent).toContain('Starboard');
    expect(drawer.textContent).toContain('Elliott');
    expect(drawer.textContent).toContain('84.93%');
    expect(drawer.textContent).toContain('KVUE');
  });

  it('opens the KVUE / Starboard 13D campaign with its verified thesis', async () => {
    const { router } = renderApp(await bootDemo());
    fireEvent.click(await screen.findByText('Guided tour'));
    fireEvent.click(await screen.findByTestId('tour-chip-campaign'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/campaigns'));
    expect(router.state.location.search).toEqual({ campaign: payload.tour.campaign!.campaignKey });
    const detail = await screen.findByTestId('campaign-detail');
    expect(detail.textContent).toContain('KVUE');
    expect(detail.textContent).toContain('Starboard');
    const thesis = await within(detail).findByTestId('campaign-thesis');
    expect(thesis.textContent).toContain('Verified');
    expect(within(thesis).getAllByTestId('catalyst-card').length).toBeGreaterThan(0);
    expect(within(thesis).getAllByTestId('catalyst-citation').length).toBeGreaterThan(0);
  });

  it('opens the KVUE Form 4 officer cluster audit drawer', async () => {
    const { router } = renderApp(await bootDemo());
    fireEvent.click(await screen.findByText('Guided tour'));
    fireEvent.click(await screen.findByTestId('tour-chip-cluster'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/clusters'));
    expect(router.state.location.search).toEqual({ window: '14d', cluster: payload.tour.cluster!.clusterId });
    const drawer = await screen.findByTestId('cluster-audit-drawer');
    await waitFor(() => expect(drawer.textContent).toContain('HARTWELL'));
    expect(drawer.textContent).toContain('KVUE');
    expect(drawer.textContent).toContain('OKONKWO');
  });

  it('returns from an issuer to the filtered filing on the same release, then resets nonempty results', async () => {
    const { router } = renderApp(await bootDemo());
    const filing = payload.overview.items.find((item) => item.ticker === 'KVUE' && item.pillar === 'form4')!;
    const search = { q: 'KVUE', pillar: 'form4', status: 'verified' } as const;
    await router.navigate({ to: '/', search });
    await waitFor(() => expect(screen.getAllByTestId('evidence-row')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('evidence-row'));
    const dialog = await screen.findByRole('dialog', { name: / result$|^13F manager/ });
    fireEvent.click(within(dialog).getByRole('link', { name: 'See KVUE in all filings' }));

    const pivot = await screen.findByTestId('ticker-pivot-bar');
    expect(router.state.location.pathname).toBe('/clusters');
    expect(router.state.location.search).toMatchObject({ issuer: filing.issuerCik, releaseId: payload.releaseId });
    fireEvent.click(within(pivot).getByTestId('pivot-link-13d'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/campaigns'));
    fireEvent.click(await screen.findByRole('link', { name: /Return to Overview/ }));

    const restored = await screen.findByRole('dialog', { name: / result$|^13F manager/ });
    expect(restored.textContent).toContain(filing.headline);
    expect(router.state.location.search).toMatchObject({ ...search, selected: filing.id, releaseId: payload.releaseId });
    const row = screen.getByTestId('evidence-row');
    const focus = vi.spyOn(row, 'focus');
    fireEvent.click(within(restored).getByRole('button', { name: 'Close filing detail' }));
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(focus.mock.calls.at(-1)?.[0]?.preventScroll).not.toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(screen.getAllByTestId('evidence-row')).toHaveLength(payload.overview.items.length));
    expect(router.state.location.search).toEqual({ releaseId: payload.releaseId });
  });

  it('keeps a pinned release when navigating from a snapshot total and excludes unrelated filters', async () => {
    const { router } = renderApp(await bootDemo());
    await router.navigate({ to: '/', search: { q: 'JointCo', status: 'withheld', releaseId: payload.releaseId } });
    const summary = await screen.findByRole('region', { name: 'Snapshot summary' });
    const results = within(summary).getByRole('link', { name: /13F results/ });
    expect(results.querySelector('strong')?.textContent).toBe('4');
    await waitFor(() => expect(summary.querySelectorAll('time')).toHaveLength(3));
    fireEvent.click(within(summary).getByRole('link', { name: /13D campaigns/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/campaigns'));
    expect(router.state.location.search).toEqual({ releaseId: payload.releaseId });
    expect(await screen.findAllByTestId('campaign-row')).toHaveLength(payload.campaigns.campaigns.length);
  });

  it('renders no banner outside demo mode', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ message: 'none' }), { status: 503 })),
    );
    renderApp(null);
    await screen.findByTestId('snapshot-pill');
    expect(screen.queryByTestId('demo-banner')).toBeNull();
  });
});

/** The real routes with every list and drawer, so no view can be left out. */
describe.each([false, true])('a server that stops serving (StrictMode: %s)', (reactStrictMode) => {
  beforeEach(() => configure({ reactStrictMode }));
  afterEach(() => configure({ reactStrictMode: false }));

  const VIEWS: [string, () => string][] = [
    ['overview', () => `/?selected=${encodeURIComponent(payload.overview.items[0]!.id)}`],
    ['campaigns', () => `/campaigns?campaign=${encodeURIComponent(payload.tour.campaign!.campaignKey)}`],
    ['issuer pivot', () => `/campaigns?issuer=%22${payload.campaigns.campaigns[0]!.issuerCik}%22&campaign=${encodeURIComponent(payload.campaigns.campaigns[0]!.campaignKey)}`],
    ['clusters', () => `/clusters?window=${payload.tour.cluster!.window}&cluster=${encodeURIComponent(payload.tour.cluster!.clusterId)}`],
    ['overlap pair', () => `/overlap?quarter=${payload.tour.overlap!.quarter}&edge=${encodeURIComponent(payload.tour.overlap!.edgeId)}`],
    ['overlap manager', () => {
      const [manager, quarter] = Object.keys(payload.managerHoldings)[0]!.split('|');
      return `/overlap?quarter=${quarter}&manager=%22${manager}%22`;
    }],
  ];
  const RESULTS = 'tbody tr, dialog, [data-testid="ticker-pivot-bar"]';
  const results = () => ({ rows: document.querySelectorAll('tbody tr').length > 0, drawer: document.querySelector('dialog') !== null });
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  function openView(path: string, intercept: (pathname: string) => Response | undefined | Promise<Response | undefined>) {
    const demoFetch = createDemoFetch(payload);
    const server = { intercept };
    setApiFetch(async (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
      return await server.intercept(pathname) ?? demoFetch(input, init);
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { ...createAppQueryClient().getDefaultOptions().queries, retry: false } } });
    // Every node that was ever added counts, also one that was gone again before anything could look.
    const mounted: Node[] = [];
    const record = (records: MutationRecord[]) => mounted.push(...records.flatMap(({ addedNodes }) => [...addedNodes])
      .filter((node) => node instanceof Element && (node.matches(RESULTS) || node.querySelector(RESULTS))));
    const observer = new MutationObserver(record);
    observer.observe(document.body, { subtree: true, childList: true });
    render(<App router={createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) })} queryClient={queryClient} />);
    return {
      server,
      mounted: () => { record(observer.takeRecords()); return mounted; },
      cached: () => queryClient.getQueryCache().getAll().filter(({ queryKey }) => queryKey[0] !== 'release'),
    };
  }
  const focusWindow = () => act(async () => { window.dispatchEvent(new Event('focus')); });

  it.each(VIEWS)('never mounts a late answer when the first status is a 503 (%s)', async (_name, path) => {
    const release: (() => void)[] = [];
    const tab = openView(path(), (pathname) => (pathname === '/api/health'
      ? answer({ error: 'service_unavailable' }, 503)
      : new Promise<undefined>((resolve) => { release.push(() => resolve(undefined)); })));
    await screen.findAllByText('No filings are available right now');
    await waitFor(() => expect(release.length).toBeGreaterThan(0));
    // The page without any answer in it doesn't count.
    tab.mounted().length = 0;
    // Requests that an answer sets off are held in turn, so keep going until there are none.
    while (release.length > 0) await act(async () => { release.splice(0).forEach((resolve) => resolve()); await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(tab.mounted()).toEqual([]);
    expect(tab.cached()).toEqual([]);

    tab.server.intercept = () => undefined;
    await focusWindow();
    await waitFor(() => expect(results()).toEqual({ rows: true, drawer: true }));
  });

  it.each(VIEWS.flatMap(([name, path]) => [[name, 'rollback', path], [name, 'denial', path]] as const))('removes %s from the screen and the cache at the next check after a %s', async (_name, reason, path) => {
    const current = (id: string, servedSequence: number) => answer({ ok: true, releaseId: id, builtAt: payload.builtAt, sourceMode: 'edgar_release', filingCoverage: null, servedSequence });
    const tab = openView(path(), (pathname) => (pathname === '/api/health' ? current(payload.releaseId, 1) : undefined));
    await waitFor(() => expect(results()).toEqual({ rows: true, drawer: true }));
    await screen.findByText('SEC EDGAR snapshot');
    tab.server.intercept = (pathname) => {
      if (reason === 'denial') return answer({ error: 'no_release_published', message: '' }, 503);
      if (pathname === '/api/health') return current('rel-earlier', 2);
      return pathname.startsWith('/api/releases/') ? answer({ error: 'release_not_found' }, 404) : undefined;
    };
    await focusWindow();
    expect((await screen.findByTestId('snapshot-closed')).getAttribute('role')).toBe('alert');
    expect(results()).toEqual({ rows: false, drawer: false });
    await waitFor(() => expect(tab.cached()).toEqual([]));
  });
});
