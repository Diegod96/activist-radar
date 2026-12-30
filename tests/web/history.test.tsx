// @vitest-environment jsdom
/** Back and Forward, through the browser's own history, on every page and on both history types. */
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoSnapshotPayloadSchema, type DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import { setApiFetch } from '../../src/web/api/client.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { createDemoFetch } from '../../src/web/demo/bootstrap.ts';
import { createDemoHistory } from '../../src/web/demo/history.ts';

// Node modules load by non-literal specifier, as in demo-mode.test.tsx.
const nodeImport = <T,>(specifier: string): Promise<T> => import(/* @vite-ignore */ specifier) as Promise<T>;
interface NodeFs {
  mkdtemp(prefix: string): Promise<string>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
}
type ExecFile = (file: string, args: string[], callback: (error: Error | null) => void) => void;

let fs: NodeFs;
let outDir: string;
let payload: DemoSnapshotPayload;

beforeAll(async () => {
  fs = await nodeImport<NodeFs>('node:fs/promises');
  const { tmpdir } = await nodeImport<{ tmpdir(): string }>('node:os');
  const { execFile } = await nodeImport<{ execFile: ExecFile }>('node:child_process');
  outDir = await fs.mkdtemp(`${tmpdir()}/ar-history-`);
  const out = `${outDir}/demo-snapshot.json`;
  await new Promise<void>((resolve, reject) =>
    execFile('node_modules/.bin/tsx', ['src/cli/export-demo.ts', '--out', out], (error) => (error ? reject(error) : resolve())),
  );
  payload = DemoSnapshotPayloadSchema.parse(JSON.parse(await fs.readFile(out, 'utf8')));
}, 120_000);

afterAll(async () => {
  if (outDir) await fs.rm(outDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

const histories: { destroy(): void }[] = [];

afterEach(() => {
  cleanup();
  histories.splice(0).forEach((history) => history.destroy());
  setApiFetch(undefined);
  window.history.replaceState(null, '', '/');
});

type Intercept = (pathname: string) => Response | undefined;

function start(path: string, type: 'browser' | 'hash', intercept: { run: Intercept } = { run: () => undefined }) {
  const demoFetch = createDemoFetch(payload);
  setApiFetch(async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    return intercept.run(pathname) ?? demoFetch(input, init);
  });
  window.history.replaceState(null, '', type === 'hash' ? `/#${path}` : path);
  const router = createAppRouter(type === 'hash' ? { history: createDemoHistory() } : {});
  histories.push(router.history);
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...createAppQueryClient().getDefaultOptions().queries, retry: false } } });
  render(<App router={router} queryClient={queryClient} />);
  return { router };
}

const back = () => act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
const forward = () => act(async () => { window.history.forward(); await new Promise((resolve) => setTimeout(resolve, 50)); });
const box = () => screen.getByRole('searchbox') as HTMLInputElement;
const pressed = (name: string | RegExp) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

const PAGES = [
  {
    name: 'Overview', path: '/', row: 'evidence-row', key: 'status',
    filter: () => fireEvent.click(screen.getByRole('button', { name: 'Verified', pressed: false })),
    on: () => pressed('Verified') === 'true',
  },
  {
    name: 'Campaigns', path: '/campaigns', row: 'campaign-row', key: 'exhibitWarning',
    filter: () => fireEvent.click(screen.getByRole('button', { name: 'Clean exhibits' })),
    on: () => pressed('Clean exhibits') === 'true',
  },
  {
    name: 'Clusters', path: '/clusters', row: 'cluster-row', key: 'window',
    filter: () => fireEvent.click(screen.getByRole('button', { name: '30 days' })),
    on: () => pressed('30 days') === 'true',
  },
  {
    name: 'Overlap', path: '/overlap', row: 'overlap-row', key: 'commonStockOnly',
    filter: () => fireEvent.click(screen.getByRole('switch')),
    on: () => screen.getByRole('switch').getAttribute('aria-checked') === 'true',
  },
] as const;

describe.each(['browser', 'hash'] as const)('Back and Forward with %s history', (type) => {
  it.each(PAGES)('closes a panel, undoes a filter and keeps the search box true on $name', async ({ path, row, key, filter, on }) => {
    const { router } = start(path, type);
    const search = () => router.state.location.search as Record<string, unknown>;

    fireEvent.click((await screen.findAllByTestId(row))[0]!);
    await screen.findByRole('dialog');
    await back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.pathname).toBe(path);
    await forward();
    await screen.findByRole('dialog');
    await back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    filter();
    await waitFor(() => expect(on()).toBe(true));
    await back();
    await waitFor(() => expect(on()).toBe(false));
    expect(search()[key]).toBeUndefined();
    await forward();
    await waitFor(() => expect(on()).toBe(true));

    // Typing replaces, so one Back undoes the filter and the word together.
    const length = window.history.length;
    fireEvent.change(box(), { target: { value: 'k' } });
    await waitFor(() => expect(search().q).toBe('k'));
    fireEvent.change(box(), { target: { value: 'kv' } });
    await waitFor(() => expect(search().q).toBe('kv'));
    expect(window.history.length).toBe(length);
    await back();
    await waitFor(() => expect(box().value).toBe(''));
    expect(search().q).toBeUndefined();
    expect(on()).toBe(false);
    await forward();
    await waitFor(() => expect(box().value).toBe('kv'));

    // A write that is still waiting must not undo a Back.
    fireEvent.change(box(), { target: { value: 'kvue' } });
    await back();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(search()).toEqual({});
    expect(box().value).toBe('');
  });
});

describe('table order and the graph in the address', () => {
  const sorted = () => screen.getAllByRole('columnheader').find((header) => header.getAttribute('aria-sort') !== 'none' && header.hasAttribute('aria-sort'))!.textContent;

  it('keeps a sort order through a reload and undoes it with Back', async () => {
    const { router } = start('/clusters', 'browser');
    await screen.findAllByTestId('cluster-row');
    const before = sorted();
    expect(before).not.toContain('Issuer');
    fireEvent.click(screen.getByRole('button', { name: /^Issuer/ }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ sort: 'issuerName' }));
    const address = window.location.pathname + window.location.search;
    cleanup();
    start(address, 'browser');
    await screen.findAllByTestId('cluster-row');
    expect(sorted()).toContain('Issuer');
    await back();
    await waitFor(() => expect(sorted()).toBe(before));
    expect(window.location.pathname + window.location.search).toBe('/clusters');
  });

  it('falls back to the page order for an unknown column, and remembers a hidden graph', async () => {
    const { router } = start('/overlap?sort=nonsense&dir=up&hideGraph=true', 'browser');
    await screen.findAllByTestId('overlap-row');
    expect(sorted()).toContain('Overlap');
    expect(screen.getByRole('button', { name: 'Show graph' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show graph' }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await back();
    await screen.findByRole('button', { name: 'Show graph' });
  });
});

describe('a release that may no longer be shown', () => {
  it.each(['rollback', 'denial'] as const)('stays closed through Back and Forward after a %s', async (reason) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const current = (releaseId: string, servedSequence: number) =>
      json({ ok: true, releaseId, builtAt: payload.builtAt, sourceMode: 'edgar_release', filingCoverage: null, servedSequence });
    const server = { run: ((pathname) => (pathname === '/api/health' ? current(payload.releaseId, 1) : undefined)) as Intercept };
    start('/clusters', 'browser', server);
    fireEvent.click((await screen.findAllByTestId('cluster-row'))[0]!);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('heading', { level: 2 });
    await screen.findByText('SEC EDGAR snapshot');

    server.run = (pathname) => {
      if (reason === 'denial') return json({ error: 'no_release_published', message: '' }, 503);
      if (pathname === '/api/health') return current('rel-earlier', 2);
      return pathname.startsWith('/api/releases/') ? json({ error: 'release_not_found' }, 404) : undefined;
    };
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await screen.findByTestId('snapshot-closed');
    for (const step of [back, forward]) {
      await step();
      expect(screen.getByTestId('snapshot-closed')).toBeTruthy();
      expect(document.querySelectorAll('tbody tr')).toHaveLength(0);
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });
});
