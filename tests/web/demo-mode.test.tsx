// @vitest-environment jsdom
/**
 * GitHub Pages demo mode: the in-browser Hono app over the sample demo snapshot, the demo banner and
 * its guided tour chips. Offline: the sample release is built from committed fixtures in a temp dir.
 */
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoSnapshotPayloadSchema, type DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import { setApiFetch } from '../../src/web/api/client.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { createDemoFetch, initDemoMode, type DemoModeInfo } from '../../src/web/demo/bootstrap.ts';

/**
 * The sample snapshot is exported by the real `build:demo-data` CLI in a child Node process: under
 * jsdom, Vite rewrites the DuckDB builder's `new URL(..., import.meta.url)` SQL paths. Node modules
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
  it('shows the read-only banner with three tour chips', async () => {
    const demoMode = await bootDemo();
    expect(demoMode).toMatchObject({ sourceMode: 'sample_fixtures', releaseId: payload.releaseId });
    renderApp(demoMode);

    const banner = await screen.findByTestId('demo-banner');
    expect(banner.textContent).toContain('Interactive Demo');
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
    expect(panel.textContent).toContain('Includes simulated filings and thesis summaries');
    expect(panel.textContent).toContain('Latest filings');
    expect(panel.querySelector(`time[datetime="${payload.builtAt}"]`)).not.toBeNull();
    expect(panel.querySelector('time[datetime="2026-11-23"]')).not.toBeNull();
  });

  it('opens the 13F overlap edge audit drawer', async () => {
    const { router } = renderApp(await bootDemo());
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
    fireEvent.click(await screen.findByTestId('tour-chip-cluster'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/clusters'));
    expect(router.state.location.search).toEqual({ window: '14d', cluster: payload.tour.cluster!.clusterId });
    const drawer = await screen.findByTestId('cluster-audit-drawer');
    await waitFor(() => expect(drawer.textContent).toContain('HARTWELL'));
    expect(drawer.textContent).toContain('KVUE');
    expect(drawer.textContent).toContain('OKONKWO');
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
