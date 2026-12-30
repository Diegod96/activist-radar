// @vitest-environment jsdom
/** Moving a tab to a newer snapshot: when it is offered, how the screen changes, and when views close. */
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OverviewItem } from '../../src/shared/contracts.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { reloadSavedPage, type SnapshotHintSource } from '../../src/web/snapshot.tsx';
import { health } from './helpers.ts';

const renders = vi.hoisted(() => ({ view: 0 }));
vi.mock('../../src/web/filters.tsx', async (importActual) => {
  const actual = await importActual<typeof import('../../src/web/filters.tsx')>();
  // The view creates this element anew each time it renders.
  return { ...actual, ResultsMeta: (props: Parameters<typeof actual.ResultsMeta>[0]) => (renders.view += 1, actual.ResultsMeta(props)) };
});

const BUILT_AT = '2026-12-06T14:05:00.000Z';
const NO_RELEASE = { error: 'no_release_published', message: 'No release has been published yet.' };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** What the lookup by ID answers. */
const release = (releaseId: string, servedSequence: number | null) => {
  const { ok, ...info } = health(releaseId, { servedSequence });
  return info;
};

/** Every release has one filing in common and one of its own. The issuer names say which release a row came from. */
function overview(releaseId: string, q: string | null) {
  const item = (id: string): OverviewItem => ({
    id, issuerCik: '0000320193', ticker: null, issuerName: `Issuer in ${releaseId}`, pillar: '13d', headline: `Filing ${id}`,
    filedAt: '2026-11-30', status: 'verified', withheldReason: null, edgarUrl: null,
  });
  const items = [item('shared'), item(`only-${releaseId}`)].filter(({ headline }) => headline.includes(q ?? ''));
  return {
    releaseId, builtAt: BUILT_AT,
    data: { summary: { totalItems: 2, verifiedCount: 2, withheldCount: 0, pillars: { d13: 2, form4: 0, f13: 0 } }, items },
  };
}

/** A server that serves a current release and its predecessor, like the protected guest routes. */
function fakeServer(first: string, sequence: number | null = 0) {
  const server = {
    current: first as string | null,
    sequence,
    readable: [first],
    /** The status also answers for the snapshot on screen. A server without this leaves it to the lookup by ID. */
    tellsBoth: true,
    calls: [] as URL[],
    signals: new Map<URL, AbortSignal | null | undefined>(),
    /** Replaces an answer, or holds it back when it returns a promise. */
    intercept: (_url: URL): Response | Promise<Response> | undefined => undefined,
    publish(id: string) {
      server.readable = [id, server.current ?? id];
      server.current = id;
      if (server.sequence !== null) server.sequence += 1;
    },
    answer(url: URL): Response {
      const pin = url.searchParams.get('releaseId');
      const { current, sequence: servedSequence } = server;
      if (url.pathname === '/api/health') {
        const shown = url.searchParams.get('shown');
        const about = server.tellsBoth && shown && shown !== current
          ? { shown: current && server.readable.includes(shown) ? release(shown, servedSequence) : null } : {};
        return json({ ...health(current, { servedSequence }), ...about });
      }
      if (url.pathname.startsWith('/api/releases/by-id/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
        return current && server.readable.includes(id) ? json(release(id, servedSequence)) : json({ error: 'release_not_found' }, 404);
      }
      if (url.pathname !== '/api/overview') return json({ error: 'not_found' }, 404);
      if (!current) return json(NO_RELEASE, 503);
      if (pin && !server.readable.includes(pin)) {
        return json({ error: 'release_evicted', currentReleaseId: current, message: 'This snapshot is no longer available.' }, 409);
      }
      return json(overview(pin ?? current, url.searchParams.get('q')));
    },
    count: (path: string) => server.calls.filter((url) => url.pathname === path).length,
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    server.calls.push(url);
    server.signals.set(url, init?.signal);
    return server.intercept(url) ?? server.answer(url);
  }));
  return server;
}

function hintSource() {
  const listeners = new Set<Parameters<SnapshotHintSource['subscribe']>[0]>();
  return {
    source: { subscribe: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); } } as SnapshotHintSource,
    connect: (connected: boolean) => act(async () => listeners.forEach((listener) => listener.onConnected(connected))),
    hint: (...sequences: number[]) => act(async () => sequences.forEach((sequence) => listeners.forEach((listener) => listener.onHint(sequence)))),
  };
}

function open(path = '/', hints?: SnapshotHintSource) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const queries = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...queries, retry: false } } });
  const { container, unmount } = render(<App router={router} queryClient={queryClient} hints={hints} />);
  const view = within(container);
  return {
    router, queryClient, unmount, container, view,
    /** Releases named by the rows, one entry per release. */
    releases: () => [...new Set(view.queryAllByTestId('evidence-row').map((row) => /Issuer in (rel-[a-z0-9])/.exec(row.textContent!)![1]))],
    shows: (release: string) => waitFor(() => {
      expect(view.queryAllByTestId('evidence-row')[0]?.textContent).toContain(`Issuer in ${release}`);
      // The badge describes the same release as the rows.
      expect(view.getByTestId('snapshot-pill').textContent).toContain(release);
    }),
    prompt: () => view.queryByTestId('snapshot-prompt'),
    offered: (release: string) => waitFor(() => expect(view.getByTestId('snapshot-prompt').getAttribute('data-latest')).toBe(release)),
    servedAgain: (release: string) => waitFor(() =>
      expect(view.getByTestId('snapshot-prompt').getAttribute('data-latest')).toBe(release)),
    load: () => fireEvent.click(view.getByRole('button', { name: 'Load latest data' })),
    dismiss: () => fireEvent.click(view.getByRole('button', { name: 'Dismiss' })),
  };
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const focusWindow = () => act(async () => { window.dispatchEvent(new Event('focus')); });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('offering the latest snapshot', () => {
  it('never switches by itself, then swaps on request, keeping filters and dropping a filing that is gone', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?status=verified&q=Filing&selected=only-rel-a');
    await tab.shows('rel-a');
    server.publish('rel-b');
    await tick(31_000);
    await tab.offered('rel-b');
    expect(tab.releases()).toEqual(['rel-a']);
    let notice = false;
    const observer = new MutationObserver(() => { notice ||= document.body.textContent!.includes('Result unavailable in this view'); });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });

    // However long the URL takes, the new release must not show with the old selection.
    const navigate = tab.router.navigate.bind(tab.router);
    vi.spyOn(tab.router, 'navigate').mockImplementation(async (options) => {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      await navigate(options);
    });
    // An open drawer makes the page inert, so it has the prompt too.
    fireEvent.click(within(screen.getByTestId('evidence-drawer').closest('dialog')!).getByRole('button', { name: 'Load latest data' }));
    await tab.shows('rel-b');
    expect(tab.releases()).toEqual(['rel-b']);
    expect(tab.prompt()).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('evidence-drawer')).toBeNull());
    expect(tab.router.state.location.search).toEqual({ status: 'verified', q: 'Filing' });
    // The old selection leaves in the same step, and focus stays on the page.
    observer.disconnect();
    expect(notice).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('returns focus to the drawer when its prompt is dismissed', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?selected=shared');
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    const drawer = within(screen.getByRole('dialog'));
    const dismiss = drawer.getByRole('button', { name: 'Dismiss' });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(document.activeElement).toBe(drawer.getByRole('button', { name: 'Close filing detail' }));
  });

  it('keys the prompt by sequence, so a familiar release can be offered again', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    tab.dismiss();
    expect(tab.prompt()).toBeNull();
    await focusWindow();
    await tick(31_000);
    expect(tab.prompt()).toBeNull();

    server.publish('rel-a'); // 2: a rollback to the snapshot already on screen
    await focusWindow();
    await tab.servedAgain('rel-a');
    tab.dismiss();

    server.publish('rel-b'); // 3: the same release that was dismissed at 1
    await focusWindow();
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');

    server.publish('rel-a'); // 4
    await focusWindow();
    await tab.offered('rel-a');
    tab.load();
    await tab.shows('rel-a');
  });

  it.each(['dismiss', 'load'] as const)('offers the release on screen once when it is served again, though the tab missed the change (%s)', async (action) => {
    const server = fakeServer('rel-a');
    const path = '/?q=Filing&selected=only-rel-a';
    const tab = open(path);
    await tab.shows('rel-a');
    await tick(100);
    server.publish('rel-b');
    server.publish('rel-a'); // 2, and nothing was checked in between
    await focusWindow();
    await tab.servedAgain('rel-a');
    expect(tab.view.getAllByTestId('snapshot-prompt')).toHaveLength(1);

    const shown = new Set<string>();
    const observer = new MutationObserver(() => shown.add(JSON.stringify([tab.releases(), Boolean(screen.queryByTestId('evidence-drawer'))])));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    const before = server.calls.length;
    if (action === 'dismiss') tab.dismiss();
    else tab.load();
    await waitFor(() => expect(tab.prompt()).toBeNull());
    if (action === 'load') {
      const data = server.calls.slice(before).filter((url) => url.pathname === '/api/overview');
      expect(data.map((url) => url.searchParams.get('releaseId'))).toEqual(['rel-a']);
    }
    await focusWindow();
    await tick(31_000);
    observer.disconnect();
    expect(tab.prompt()).toBeNull();
    expect([...shown]).toEqual([JSON.stringify([['rel-a'], true])]);
    expect(tab.router.state.location.search).toEqual({ q: 'Filing', selected: 'only-rel-a' });

    server.publish('rel-b');
    server.publish('rel-a'); // 4
    await focusWindow();
    await tab.servedAgain('rel-a');
  });

  it('replaces a pending prompt when the current release changes again', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    server.publish('rel-a');
    await focusWindow();
    await tab.servedAgain('rel-a');
    expect(tab.view.getAllByTestId('snapshot-prompt')).toHaveLength(1);
    expect(tab.releases()).toEqual(['rel-a']);
  });

  it.each(['pending', 'dismissed'] as const)('offers an older linked snapshot when it is served again, though its lookup by ID never worked (%s prompt)', async (state) => {
    const server = fakeServer('rel-a');
    server.publish('rel-b'); // 1
    server.intercept = (url) => (url.pathname.startsWith('/api/releases/by-id/') ? json({ error: 'internal_error' }, 500) : undefined);
    const tab = open('/?releaseId=rel-a');
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
    await tab.offered('rel-b');
    if (state === 'dismissed') tab.dismiss();
    server.publish('rel-a'); // 2
    await focusWindow();
    await tab.servedAgain('rel-a');
    expect(tab.view.getAllByTestId('snapshot-prompt')).toHaveLength(1);
    expect(tab.releases()).toEqual(['rel-a']);
  });

  it('offers the latest snapshot on a link to an older one', async () => {
    const server = fakeServer('rel-a');
    server.publish('rel-b');
    const tab = open('/?releaseId=rel-a');
    await tab.shows('rel-a');
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');
    expect(tab.router.state.location.search.releaseId).toBeUndefined();
  });

  it('compares by release when the server has no sequence', async () => {
    const server = fakeServer('rel-a', null);
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    tab.dismiss();
    await focusWindow();
    expect(tab.prompt()).toBeNull();
    server.publish('rel-c');
    server.readable.push('rel-a');
    await focusWindow();
    await tab.offered('rel-c');
  });

  it('ignores a status older than one already verified', async () => {
    const server = fakeServer('rel-b', 5);
    const tab = open();
    await tab.shows('rel-b');
    for (const stale of [{ id: 'rel-a', servedSequence: 4 }, { id: 'rel-a', servedSequence: 5 }, { id: 'rel-a', servedSequence: null }]) {
      server.intercept = (url) => (url.pathname === '/api/health' ? json(health(stale.id, stale)) : undefined);
      await focusWindow();
      await tick(100);
      expect(tab.prompt()).toBeNull();
      await tab.shows('rel-b');
    }
  });

  it('asks again instead of offering an older release when the page loaded during a publish', async () => {
    const server = fakeServer('rel-a');
    let release!: () => void;
    // The status is answered from before the publish and the rows from after it.
    const early = server.answer(new URL('http://localhost/api/health'));
    server.intercept = (url) => {
      if (url.pathname !== '/api/health') return undefined;
      server.intercept = () => undefined;
      return new Promise((resolve) => { release = () => resolve(early); });
    };
    server.publish('rel-b');
    const tab = open();
    await waitFor(() => expect(tab.releases()).toEqual(['rel-b']));
    const offers: string[] = [];
    const observer = new MutationObserver(() => { if (tab.prompt()) offers.push(tab.prompt()!.textContent!); });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await act(async () => release());
    await tab.shows('rel-b');
    await tick(100);
    observer.disconnect();
    expect(offers).toEqual([]);
    expect(server.count('/api/health')).toBe(2);
  });
});

describe('checking for a new snapshot', () => {
  it('shares one check between focus, reconnect and the button', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    const before = server.count('/api/health');
    let answer!: () => void;
    server.intercept = (url) => (url.pathname === '/api/health' ? new Promise((resolve) => { answer = () => resolve(server.answer(url)); }) : undefined);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });
    fireEvent.click(tab.view.getByRole('button', { name: 'Check for a new snapshot', hidden: true }));
    expect(server.count('/api/health')).toBe(before + 1);
    server.intercept = () => undefined;
    server.publish('rel-b');
    await act(async () => answer());
    await tab.offered('rel-b');

    for (const event of ['visibilitychange', 'online']) {
      const count = server.count('/api/health');
      if (event === 'online') window.dispatchEvent(new Event('offline'));
      await act(async () => { window.dispatchEvent(new Event(event)); });
      await waitFor(() => expect(server.count('/api/health')).toBe(count + 1));
    }
  });

  it('polls every 30 seconds alone, and every 5 minutes while hints are connected', async () => {
    const TEN_MINUTES = 600_000;
    const measure = async (connected: boolean) => {
      const server = fakeServer('rel-a');
      const hints = hintSource();
      const tab = open('/', hints.source);
      await tab.shows('rel-a');
      if (connected) await hints.connect(true);
      await tick(100);
      const before = server.calls.length;
      await tick(TEN_MINUTES + 1000);
      tab.unmount();
      return server.calls.length - before;
    };
    expect(await measure(false)).toBe(20);
    expect(await measure(true)).toBe(2);
  });

  it('leaves the rows alone when a check finds nothing new, fails or recovers', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    await tick(100);
    // The answer takes a moment, so the status shows that a check is running.
    server.intercept = (url) => new Promise((resolve) => { setTimeout(() => resolve(server.answer(url)), 200); });
    const [before, checks] = [renders.view, server.count('/api/health')];
    expect(before).toBeGreaterThan(0);
    await tick(61_000);
    expect(server.count('/api/health')).toBe(checks + 2);
    expect(renders.view).toBe(before);
    server.intercept = (url) => (url.pathname === '/api/health' ? json({ error: 'internal_error' }, 500) : undefined);
    await tick(31_000);
    expect(renders.view).toBe(before);
    server.intercept = () => undefined;
    await tick(31_000);
    expect(renders.view).toBe(before);
    server.publish('rel-b');
    await tick(31_000);
    await tab.offered('rel-b');
  });

  it.each(['/', '/campaigns', '/clusters', '/overlap'])('asks only for the status while nothing is published (%s)', async (path) => {
    const server = fakeServer('rel-a');
    server.current = null;
    server.intercept = (url) => (url.pathname === '/api/health' || server.current ? undefined : json(NO_RELEASE, 503));
    const tab = open(path);
    await tab.view.findByTestId('empty-no-release');
    await tick(100);
    const before = server.calls.length;
    await tick(301_000);
    expect(server.calls.slice(before).map((url) => url.pathname)).toEqual(Array(10).fill('/api/health'));
    if (path !== '/') return;
    server.publish('rel-a');
    await tick(31_000);
    await tab.shows('rel-a');
  });

  it('treats hints as a reason to check, whatever they say', async () => {
    const server = fakeServer('rel-a');
    const hints = hintSource();
    const tab = open('/', hints.source);
    await tab.shows('rel-a');
    await hints.connect(true);
    await tick(100);
    const before = server.count('/api/health');
    // Old, repeated and malformed hints need no check. A false one is checked and changes nothing.
    await hints.hint(0, -1, Number.NaN);
    expect(server.count('/api/health')).toBe(before);
    await hints.hint(999_999);
    await tick(100);
    expect(server.count('/api/health')).toBe(before + 1);
    expect(tab.prompt()).toBeNull();

    // A burst that arrives out of order. The false hint before it must not hide it.
    server.publish('rel-b');
    server.publish('rel-c');
    server.readable.push('rel-a');
    const burst = server.count('/api/health');
    await hints.hint(2, 1, 2, 2, 1);
    await tab.offered('rel-c');
    expect(server.count('/api/health')).toBe(burst + 1);
    expect(tab.view.getAllByTestId('snapshot-prompt')).toHaveLength(1);
    expect(tab.releases()).toEqual(['rel-a']);
    await hints.hint(1, 2);
    expect(server.count('/api/health')).toBe(burst + 1);
  });

  it('checks malformed hints never, and false ones no more often than it polls', async () => {
    const server = fakeServer('rel-a');
    const hints = hintSource();
    const tab = open('/', hints.source);
    await tab.shows('rel-a');
    await hints.connect(true);
    await tick(100);
    const start = server.count('/api/health');
    await hints.hint(...[Number.POSITIVE_INFINITY, 0.5, 2 ** 31, Number.MAX_SAFE_INTEGER, '7', [7], null, true] as number[]);
    await tick(100);
    expect(server.count('/api/health')).toBe(start);

    const replay = async (sequence: (second: number) => number) => {
      const before = server.count('/api/health');
      for (let second = 0; second < 300; second += 1) {
        await hints.hint(sequence(second));
        await tick(1000);
      }
      return server.count('/api/health') - before;
    };
    // Five minutes hold ten 30-second windows, and one scheduled check.
    expect(await replay(() => 999)).toBeLessThanOrEqual(12);
    expect(await replay((second) => 1000 + second)).toBeLessThanOrEqual(22);

    // A real publish with a lower sequence still gets through, at the latest when the window ends.
    server.publish('rel-b');
    await hints.hint(1);
    await tick(31_000);
    await tab.offered('rel-b');
  });

  it('checks once more when a hint arrives during a check that was answered too early', async () => {
    const server = fakeServer('rel-a');
    const hints = hintSource();
    const tab = open('/', hints.source);
    await tab.shows('rel-a');
    const early = server.answer(new URL('http://localhost/api/health'));
    let answer!: () => void;
    server.intercept = (url) => {
      if (url.pathname !== '/api/health') return undefined;
      server.intercept = () => undefined;
      return new Promise((resolve) => { answer = () => resolve(early); });
    };
    await focusWindow();
    server.publish('rel-b');
    await hints.hint(1);
    await act(async () => answer());
    await tab.offered('rel-b');
  });

  it('finds a lost hint at the next 5-minute check, and a rollback that happened while disconnected', async () => {
    const server = fakeServer('rel-a');
    const hints = hintSource();
    const tab = open('/', hints.source);
    await tab.shows('rel-a');
    await hints.connect(true);
    server.publish('rel-b');
    await tick(120_000);
    expect(tab.prompt()).toBeNull();
    await tick(181_000);
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');

    await hints.connect(false);
    await tick(100);
    server.publish('rel-a');
    await tick(31_000);
    await tab.offered('rel-a');
    server.publish('rel-b');
    await hints.connect(true);
    await tab.servedAgain('rel-b');
    expect(tab.releases()).toEqual(['rel-b']);
  });

  it('keeps two tabs independent', async () => {
    const server = fakeServer('rel-a');
    const [first, second] = [open(), open()];
    await first.shows('rel-a');
    await second.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await first.offered('rel-b');
    await second.offered('rel-b');
    first.load();
    await first.shows('rel-b');
    expect(first.prompt()).toBeNull();
    expect(second.releases()).toEqual(['rel-a']);
    second.dismiss();
    server.publish('rel-c');
    server.readable.push('rel-a');
    await focusWindow();
    await first.offered('rel-c');
    await second.offered('rel-c');
  });
});

describe('loading the latest snapshot', () => {
  const pinnedTo = (id: string) => (url: URL) => url.pathname === '/api/overview' && url.searchParams.get('releaseId') === id;

  async function promptFor(release: string) {
    const server = fakeServer('rel-a');
    const tab = open('/?q=Filing');
    await tab.shows('rel-a');
    server.publish(release);
    await focusWindow();
    await tab.offered(release);
    return { server, tab };
  }

  it('keeps the old screen and the prompt after a failure, and loads on retry', async () => {
    const { server, tab } = await promptFor('rel-b');
    server.intercept = (url) => (pinnedTo('rel-b')(url) ? json({ error: 'internal_error' }, 500) : undefined);
    tab.load();
    await tab.view.findByText('The latest data could not be loaded. Try again.');
    await tab.shows('rel-a');
    // An answer from another release counts as a failure.
    server.intercept = (url) => (pinnedTo('rel-b')(url) ? json(overview('rel-a', null)) : undefined);
    tab.load();
    await waitFor(() => expect(tab.view.queryByText('Loading latest…')).toBeNull());
    await tab.view.findByText('The latest data could not be loaded. Try again.');
    await tab.shows('rel-a');
    server.intercept = () => undefined;
    tab.load();
    await tab.shows('rel-b');
    expect(tab.prompt()).toBeNull();
  });

  it('skips a release that was replaced while it loaded', async () => {
    const { server, tab } = await promptFor('rel-b');
    const seen = new Set<string>();
    const observer = new MutationObserver(() => tab.releases().forEach((id) => seen.add(id!)));
    observer.observe(tab.container, { subtree: true, childList: true, characterData: true });
    server.intercept = (url) => {
      if (!pinnedTo('rel-b')(url)) return undefined;
      const answer = server.answer(url);
      server.publish('rel-c');
      return answer;
    };
    tab.load();
    await tab.shows('rel-c');
    observer.disconnect();
    expect(seen.has('rel-b')).toBe(false);
    expect(tab.releases()).toEqual(['rel-c']);
  });

  it.each([
    ['dismiss', 200], ['dismiss', 503], ['dismiss', 409], ['navigate', 200], ['navigate', 503], ['navigate', 409],
  ] as const)('cancels a load when the user moves on, and ignores its late answer (%s, %i)', async (action, status) => {
    const { server, tab } = await promptFor('rel-b');
    let answer!: () => void;
    let staged!: URL;
    server.intercept = (url) => (pinnedTo('rel-b')(url)
      ? new Promise((resolve) => {
        staged = url;
        answer = () => resolve(status === 200 ? server.answer(url)
          : json(status === 503 ? NO_RELEASE : { error: 'release_evicted', currentReleaseId: 'rel-c', message: '' }, status));
      })
      : undefined);
    tab.load();
    await waitFor(() => expect(answer).toBeDefined());
    if (action === 'dismiss') tab.dismiss();
    else {
      server.readable.push('rel-0');
      await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-0' } }));
    }
    server.intercept = () => undefined;
    // This server answers although the request was cancelled.
    expect(server.signals.get(staged)!.aborted).toBe(true);
    await act(async () => answer());
    await tick(100);
    expect(tab.view.queryByTestId('snapshot-closed')).toBeNull();
    await tab.shows(action === 'dismiss' ? 'rel-a' : 'rel-0');
    expect(tab.view.queryByText('Loading latest…')).toBeNull();
  });

  it('closes the screen when the load itself learns that nothing may be read', async () => {
    const { server, tab } = await promptFor('rel-b');
    server.intercept = (url) => {
      if (!pinnedTo('rel-b')(url)) return undefined;
      server.current = null;
      return json(NO_RELEASE, 503);
    };
    tab.load();
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
  });

  it('closes a snapshot that is denied while it is loaded again', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?selected=shared');
    await tab.shows('rel-a');
    server.publish('rel-b');
    server.publish('rel-a');
    await focusWindow();
    await tab.servedAgain('rel-a');
    server.intercept = (url) => {
      if (url.pathname !== '/api/overview') return undefined;
      // Nothing after the denial can confirm it.
      server.intercept = () => json({ error: 'internal_error' }, 500);
      return json({ error: 'release_evicted', currentReleaseId: 'rel-b', message: '' }, 409);
    };
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Load latest data' }));
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
  });

  it.each([
    ['409', () => json({ error: 'release_evicted', currentReleaseId: 'rel-b', message: '' }, 409)],
    ['503', () => json(NO_RELEASE, 503)],
  ])('ignores a %s to a request from before the same snapshot was loaded again', async (_status, denial) => {
    const server = fakeServer('rel-a');
    const tab = open('/?selected=shared');
    await tab.shows('rel-a');
    await tick(16_000);
    // The rows are stale by now, so opening the view again asks for them once more. That answer is held.
    let answer!: () => void;
    server.intercept = (url) => {
      if (url.pathname !== '/api/overview') return undefined;
      server.intercept = () => undefined;
      return new Promise((resolve) => { answer = () => resolve(denial()); });
    };
    await act(async () => { void tab.queryClient.refetchQueries({ queryKey: ['overview'], type: 'active' }); });
    expect(answer).toBeDefined();
    server.publish('rel-b');
    server.publish('rel-a'); // 2
    await focusWindow();
    await tab.servedAgain('rel-a');
    const before = server.count('/api/overview');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(tab.prompt()).toBeNull());
    const closed: boolean[] = [];
    const observer = new MutationObserver(() => closed.push(tab.view.queryByTestId('snapshot-closed') !== null));
    observer.observe(document.body, { subtree: true, childList: true });
    await act(async () => answer());
    await tick(1_000);
    observer.disconnect();
    expect(closed).not.toContain(true);
    expect(tab.releases()).toEqual(['rel-a']);
    expect(screen.getByTestId('evidence-drawer')).toBeTruthy();
    expect(server.count('/api/overview')).toBe(before + 1);

    // A denial from after the load still closes it.
    server.intercept = (url) => (url.pathname === '/api/overview' ? denial() : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'only' } }));
    await tab.view.findByTestId('snapshot-closed');
  });

  it('loads a snapshot that was denied earlier without closing it again', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b');
    server.readable = ['rel-b'];
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    tab.load();
    await tab.shows('rel-b');
    server.publish('rel-a');
    await focusWindow();
    await tab.offered('rel-a');
    const seen: string[] = [];
    const observer = new MutationObserver(() => { if (tab.view.queryByTestId('snapshot-closed')) seen.push('closed'); });
    observer.observe(document.body, { subtree: true, childList: true });
    const before = server.count('/api/overview');
    tab.load();
    await tab.shows('rel-a');
    await tick(100);
    observer.disconnect();
    expect(seen).toEqual([]);
    expect(server.count('/api/overview')).toBe(before + 1);
  });

  it('drops a load when another navigation wins over its URL', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?q=Filing&selected=only-rel-a');
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    const navigate = vi.spyOn(tab.router, 'navigate').mockImplementation(async () => {});
    tab.load();
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    navigate.mockRestore();
    await act(() => tab.router.navigate({ to: '/', search: { q: 'shared' } }));
    await tick(100);
    await tab.shows('rel-a');
    expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(1);
    // It stays dropped when the user comes to the URL it was for.
    await act(() => tab.router.navigate({ to: '/', search: { q: 'Filing' } }));
    await tick(100);
    await tab.shows('rel-a');
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');
  });

  it('starts over for the current filter when it changes, with one request open at a time', async () => {
    const { server, tab } = await promptFor('rel-b');
    let answer!: () => void;
    const staged: URL[] = [];
    server.intercept = (url) => {
      if (!pinnedTo('rel-b')(url)) return undefined;
      staged.push(url);
      return new Promise((resolve) => { answer = () => resolve(server.answer(url)); });
    };
    const live = () => staged.filter((url) => !server.signals.get(url)!.aborted).map((url) => url.searchParams.get('q'));
    tab.load();
    await waitFor(() => expect(live()).toEqual(['Filing']));
    for (const q of ['F', 'Fi', 'i', 'only']) {
      await act(() => tab.router.navigate({ to: '/', search: { q } }));
      await waitFor(() => expect(live()).toEqual([q]));
      await tab.shows('rel-a');
      expect(tab.view.getByText('Loading latest…')).toBeTruthy();
    }
    expect(staged).toHaveLength(5);
    await waitFor(() => expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(1));
    await act(async () => answer());
    await tab.shows('rel-b');
    expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(1);
    expect(tab.router.state.location.search).toEqual({ q: 'only' });
    expect(staged).toHaveLength(5);
  });

  it('gives up on a request that takes too long, and can be retried', async () => {
    const { server, tab } = await promptFor('rel-b');
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === 30_000 ? deadline.signal : timeout(ms)));
    let staged: URL | undefined;
    server.intercept = (url) => {
      if (!pinnedTo('rel-b')(url)) return undefined;
      staged = url;
      return new Promise((_, reject) => { server.signals.get(url)!.addEventListener('abort', () => reject(new DOMException('', 'TimeoutError'))); });
    };
    tab.load();
    await waitFor(() => expect(staged).toBeDefined());
    await act(async () => deadline.abort());
    await tab.view.findByText('The latest data could not be loaded. Try again.');
    await tab.shows('rel-a');
    vi.mocked(AbortSignal.timeout).mockRestore();
    server.intercept = () => undefined;
    tab.load();
    await tab.shows('rel-b');
  });

  describe('with more filings than the first page', () => {
    /** 150 filings before the two each release has, so both are past the first 100. */
    function longList(server: ReturnType<typeof fakeServer>) {
      server.intercept = (url) => {
        const id = url.searchParams.get('releaseId') ?? server.current!;
        if (url.pathname !== '/api/overview' || !server.readable.includes(id)) return undefined;
        const body = overview(id, null);
        const items = [...Array.from({ length: 150 }, (_, i) => ({ ...body.data.items[0]!, id: `${id}-${i}` })), ...body.data.items];
        const limit = Number(url.searchParams.get('limit') ?? Infinity);
        return json({ ...body, data: { ...body.data, items: items.slice(0, limit) } });
      };
    }
    const staged = (server: ReturnType<typeof fakeServer>, id: string) =>
      server.calls.filter(pinnedTo(id)).map((url) => url.searchParams.get('limit'));

    it.each([
      ['shared', true], ['only-rel-a', false],
    ])('settles the open filing before the swap (%s)', async (selected, kept) => {
      const server = fakeServer('rel-a');
      longList(server);
      const tab = open(`/?selected=${selected}`);
      await screen.findByTestId('evidence-drawer');
      server.publish('rel-b');
      await focusWindow();
      await tab.offered('rel-b');
      const screens = new Set<string>();
      const observer = new MutationObserver(() => screens.add(JSON.stringify([
        tab.releases(), screen.queryByTestId('evidence-drawer')?.textContent!.match(/Issuer in (rel-.)/)![1] ?? null, tab.view.queryAllByTestId('evidence-row').length,
      ])));
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      tab.load();
      await tab.shows('rel-b');
      await tick(100);
      observer.disconnect();
      expect([...screens]).toEqual([
        JSON.stringify([['rel-a'], 'rel-a', 152]),
        JSON.stringify([['rel-b'], kept ? 'rel-b' : null, kept ? 152 : 100]),
      ]);
      expect(tab.router.state.location.search).toEqual(kept ? { selected } : {});
      // The first page, then every row to look for the filing. Nothing is read again after the swap.
      expect(staged(server, 'rel-b')).toEqual(['101', null]);
    });

    it.each([[undefined, 100], ['shared', 152]])('starts at the first page again when the same snapshot is loaded again (open filing: %s)', async (selected, rows) => {
      const server = fakeServer('rel-a');
      longList(server);
      const tab = open();
      await tab.shows('rel-a');
      fireEvent.click(tab.view.getByRole('button', { name: 'Show all results' }));
      await waitFor(() => expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(152));
      if (selected) fireEvent.click(tab.view.getAllByTestId('evidence-row').at(-2)!);
      server.publish('rel-b');
      server.publish('rel-a');
      await focusWindow();
      await tab.servedAgain('rel-a');
      tab.load();
      await waitFor(() => expect(tab.prompt()).toBeNull());
      await waitFor(() => expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(rows));
      expect(tab.router.state.location.search.selected).toBe(selected);
      expect(Boolean(screen.queryByTestId('evidence-drawer'))).toBe(Boolean(selected));
    });

    it('reads only the first page when no filing is open', async () => {
      const server = fakeServer('rel-a');
      longList(server);
      const tab = open();
      await tab.shows('rel-a');
      fireEvent.click(tab.view.getByRole('button', { name: 'Show all results' }));
      await waitFor(() => expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(152));
      server.publish('rel-b');
      await focusWindow();
      await tab.offered('rel-b');
      tab.load();
      await tab.shows('rel-b');
      expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(100);
      expect(staged(server, 'rel-b')).toEqual(['101']);
    });
  });
});

describe('closing a snapshot that may not be read', () => {
  const cachedRows = (tab: ReturnType<typeof open>) =>
    tab.queryClient.getQueryCache().getAll().filter((query) => query.queryKey[0] === 'overview' && (query.state.data as { kind?: string } | undefined)?.kind === 'ok');

  it('closes rows and drawer when the server stops serving, and reopens the same snapshot', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?selected=shared');
    await screen.findByTestId('evidence-drawer');
    server.current = null;
    await focusWindow();
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(tab.view.getByTestId('snapshot-pill').textContent).toBe('No filings are available right now');
    expect(cachedRows(tab)).toEqual([]);

    server.current = 'rel-a';
    server.sequence = 3;
    fireEvent.click(tab.view.getByRole('button', { name: 'Check again' }));
    await tab.shows('rel-a');
    await screen.findByTestId('evidence-drawer');
  });

  it('closes on a 503 from a data request without waiting for a check, and does not loop', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    const status = server.count('/api/health');
    server.intercept = (url) => (url.pathname === '/api/overview' ? json(NO_RELEASE, 503) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'only' } }));
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
    expect(server.count('/api/health')).toBe(status);
    const start = server.calls.length;
    await tick(61_000);
    // Each of the two checks reopens the view, which asks once. React's StrictMode also cancels an extra request each time.
    const asked = server.calls.slice(start).filter((url) => url.pathname === '/api/overview' && !server.signals.get(url)!.aborted);
    expect(asked).toHaveLength(2);
    server.intercept = () => undefined;
    await tick(31_000);
    await tab.shows('rel-a');
  });

  it('no longer says that nothing is published once another snapshot is', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    server.intercept = (url) => (url.pathname === '/api/overview' ? json(NO_RELEASE, 503) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'only' } }));
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    server.intercept = () => undefined;
    server.publish('rel-b');
    server.publish('rel-c');
    await focusWindow();
    await tab.view.findByText('This version of the data is no longer available', { selector: '#snapshot-closed' });
    tab.load();
    await tab.shows('rel-c');
  });

  it.each([true, false])('offers the latest after a 503 once another snapshot is published, also if nothing answers for the one on screen (still readable: %s)', async (readable) => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open();
    await tab.shows('rel-a');
    server.intercept = (url) => (url.pathname === '/api/overview' ? json(NO_RELEASE, 503) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'only' } }));
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    server.publish('rel-b');
    if (!readable) server.publish('rel-c');
    const asked = (url: URL) => url.pathname.startsWith('/api/releases/by-id/');
    server.intercept = (url) => (asked(url) ? json({ error: 'internal_error' }, 500) : undefined);
    await focusWindow();
    await tab.view.findByText('This version of the data is no longer available', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
    if (readable) {
      // The next lookup that works opens it.
      server.intercept = () => undefined;
      await focusWindow();
      await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
      return;
    }
    tab.load();
    await tab.shows('rel-c');
  });

  it.each([null, 3])('closes the previous snapshot on a 503 too, until a later check (sequence: %s)', async (sequence) => {
    const server = fakeServer('rel-a', sequence);
    server.publish('rel-b');
    const tab = open('/?releaseId=rel-a');
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
    server.intercept = (url) => (url.pathname === '/api/overview' ? json(NO_RELEASE, 503) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a', q: 'Filing' } }));
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
    server.intercept = () => undefined;
    await focusWindow();
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
  });

  it('opens a snapshot closed by a passing 503 when the reader comes back to it', async () => {
    const server = fakeServer('rel-a');
    server.publish('rel-b');
    const tab = open('/?releaseId=rel-a');
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
    await act(async () => tab.router.history.push('/?releaseId=rel-b'));
    await tab.shows('rel-b');
    server.intercept = (url) => (url.pathname === '/api/overview' ? json(NO_RELEASE, 503) : undefined);
    await act(async () => { await tab.queryClient.refetchQueries({ predicate: ({ queryKey }) => queryKey[0] === 'overview', type: 'active' }); });
    await tab.view.findByTestId('snapshot-closed');
    server.intercept = () => undefined;
    await act(async () => tab.router.history.back());
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
    await act(async () => tab.router.history.forward());
    await tick(1_000);
    expect(tab.releases()).toEqual(['rel-b']);
  });

  it('closes a snapshot evicted during a request, then loads the latest with the filters', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?releaseId=rel-a');
    await tab.shows('rel-a');
    server.publish('rel-b');
    server.publish('rel-c');
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a', q: 'only' } }));
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(cachedRows(tab)).toEqual([]);
    expect(tab.prompt()).toBeNull();
    const before = server.calls.length;
    tab.load();
    await tab.shows('rel-c');
    expect(server.calls.slice(before).some((url) => url.searchParams.get('releaseId') === 'rel-a')).toBe(false);
    expect(tab.router.state.location.search).toEqual({ q: 'only' });
  });

  describe('while typed text is still waiting', () => {
    const box = (tab: ReturnType<typeof open>) => tab.view.getByRole('searchbox') as HTMLInputElement;
    /** Withdraws the snapshot on screen right after the last key. */
    async function closeWhileTyping(path: string) {
      const server = fakeServer('rel-a');
      const tab = open(path);
      await tab.shows('rel-a');
      await act(() => tab.router.navigate({ to: '/', search: { q: 'Filing', status: 'verified' } }));
      await waitFor(() => expect(box(tab).value).toBe('Filing'));
      server.publish('rel-b');
      server.readable = ['rel-b'];
      fireEvent.change(box(tab), { target: { value: 'only' } });
      await focusWindow();
      await tab.view.findByTestId('snapshot-closed');
      return tab;
    }

    it('keeps the text for the latest snapshot', async () => {
      const tab = await closeWhileTyping('/');
      tab.load();
      await tab.shows('rel-b');
      await tick(1_000);
      expect(box(tab).value).toBe('only');
      expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(1);
      expect(tab.router.state.location.search).toEqual({ q: 'only', status: 'verified' });
    });

    it('drops the text when the user opens another page', async () => {
      fakeServer('rel-a');
      const tab = open('/?q=Filing');
      await tab.shows('rel-a');
      fireEvent.change(box(tab), { target: { value: 'only' } });
      fireEvent.click(tab.view.getByRole('link', { name: '13D campaigns' }));
      await tick(1_000);
      expect(tab.router.state.location).toMatchObject({ pathname: '/campaigns', search: { q: 'Filing' } });
    });

    it('drops the text when the user goes back', async () => {
      const tab = await closeWhileTyping('/?q=shared');
      await act(async () => tab.router.history.back());
      await tick(1_000);
      expect(tab.router.state.location.search).toEqual({ q: 'shared' });
      tab.load();
      await tab.shows('rel-b');
      expect(box(tab).value).toBe('shared');
    });
  });

  it('checks the latest view before it leaves the closed card', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?releaseId=rel-a&q=Filing&selected=only-rel-a');
    await screen.findByTestId('evidence-drawer');
    server.publish('rel-b');
    server.publish('rel-c');
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    const rows: number[] = [];
    const observer = new MutationObserver(() => rows.push(tab.view.queryAllByTestId('evidence-row').length));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    server.intercept = (url) => (url.pathname === '/api/overview' ? json({ error: 'internal_error' }, 500) : undefined);
    tab.load();
    await tab.view.findByText('The latest data could not be loaded. Try again.');
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    expect(tab.router.state.location.search).toEqual({ releaseId: 'rel-a', q: 'Filing', selected: 'only-rel-a' });
    expect(Math.max(...rows)).toBe(0);

    server.intercept = () => undefined;
    const before = server.count('/api/overview');
    tab.load();
    await tab.shows('rel-c');
    await tick(100);
    observer.disconnect();
    // The card gives way to complete results, without the filing rel-c does not have.
    expect([...new Set(rows)]).toEqual([0, 2]);
    expect(server.count('/api/overview')).toBe(before + 1);
    expect(tab.router.state.location.search).toEqual({ q: 'Filing' });
  });

  it.each([
    ['its own status', true], ['a data request', true], ['a data request, before any status', false],
  ])('closes a denied snapshot while the current status never answers (%s)', async (source, retained) => {
    const server = fakeServer('rel-a');
    const down = (paths: string[]) => (url: URL) => (paths.some((path) => url.pathname.startsWith(path)) ? json({ error: 'internal_error' }, 500) : undefined);
    server.intercept = down(retained ? ['/api/health'] : ['/api/health', '/api/releases/']);
    const tab = open('/?releaseId=rel-a&selected=shared');
    await screen.findByTestId('evidence-drawer');
    await tick(100);
    server.publish('rel-b');
    server.readable = ['rel-b'];
    if (source === 'its own status') await focusWindow();
    else {
      server.intercept = down(['/api/health', '/api/releases/']);
      await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a', q: 'only' } }));
    }
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(cachedRows(tab)).toEqual([]);
    await tick(31_000);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    server.intercept = () => undefined;
    tab.load();
    await tab.shows('rel-b');
  });

  it('closes a denied snapshot while the first current status is still open', async () => {
    const server = fakeServer('rel-a');
    server.publish('rel-b');
    let deny!: () => void;
    let status!: () => void;
    server.intercept = (url) => {
      if (url.pathname === '/api/health') return new Promise((resolve) => { status = () => resolve(server.answer(url)); });
      if (url.pathname.startsWith('/api/releases/')) return new Promise((resolve) => { deny = () => resolve(server.answer(url)); });
      return undefined;
    };
    const tab = open('/?releaseId=rel-a&selected=shared');
    await screen.findByTestId('evidence-drawer');
    expect(tab.releases()).toEqual(['rel-a']);
    server.readable = ['rel-b'];
    await act(async () => deny());
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(cachedRows(tab)).toEqual([]);

    server.intercept = () => undefined;
    await act(async () => status());
    await tick(100);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    tab.load();
    await tab.shows('rel-b');
  });

  it('keeps the later of two denials, whichever came in last', async () => {
    const server = fakeServer('rel-a');
    server.publish('rel-b');
    let deny!: () => void;
    let status!: () => void;
    server.intercept = (url) => {
      if (url.pathname === '/api/health') return new Promise((resolve) => { status = () => resolve(server.answer(url)); });
      if (url.pathname.startsWith('/api/releases/')) return new Promise((resolve) => { deny = () => resolve(server.answer(url)); });
      return undefined;
    };
    const tab = open('/?releaseId=rel-a');
    await tick(100);
    server.readable = ['rel-b'];
    await act(async () => status());
    await tab.view.findByTestId('snapshot-closed');
    // This question is from before the tab knew any sequence.
    await act(async () => deny());
    server.intercept = () => undefined;
    server.readable = ['rel-b', 'rel-a'];
    await focusWindow();
    await tick(100);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    server.sequence! += 1;
    await focusWindow();
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
  });

  it.each([true, false])('asks about the snapshot itself once the current status starts failing (hints connected: %s)', async (connected) => {
    const server = fakeServer('rel-a', 5);
    const hints = hintSource();
    const tab = open('/?selected=shared', hints.source);
    await screen.findByTestId('evidence-drawer');
    await hints.connect(connected);
    await tick(100);
    expect(server.calls.some((url) => url.pathname.startsWith('/api/releases/'))).toBe(false);
    const failing = (url: URL) => (url.pathname === '/api/health' ? json({ error: 'internal_error' }, 500) : undefined);
    server.intercept = failing;
    await focusWindow();
    await tick(100);
    expect(server.calls.some((url) => url.pathname.startsWith('/api/releases/'))).toBe(true);
    await tab.shows('rel-a');

    server.publish('rel-b'); // 6
    server.readable = ['rel-b'];
    await tick(31_000);
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();

    // A status from before the denial does not open it again. A later one does.
    server.intercept = (url) => (url.pathname === '/api/health' ? json(health('rel-a', { servedSequence: 5 })) : undefined);
    await focusWindow();
    await tick(100);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    server.intercept = () => undefined;
    server.publish('rel-a'); // 7
    await focusWindow();
    await tab.shows('rel-a');
  });

  it('opens again after a load when the snapshot was reported missing by mistake', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    server.intercept = (url) => (url.pathname === '/api/health' ? json({ error: 'internal_error' }, 500)
      : url.pathname.startsWith('/api/releases/') ? json({ error: 'release_not_found' }, 404) : undefined);
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    server.intercept = () => undefined;
    tab.load();
    await tab.shows('rel-a');
  });

  it('opens a denied snapshot again that was published later, while the reader was elsewhere', async () => {
    const server = fakeServer('rel-a');
    server.publish('rel-b');
    const tab = open('/?releaseId=rel-a');
    await tab.shows('rel-a');
    server.readable = ['rel-b'];
    await focusWindow();
    await tab.view.findByText('This version of the data is no longer available');
    // Not at the same sequence, whatever the server says about it now.
    server.readable = ['rel-b', 'rel-a'];
    await focusWindow();
    await tick(10);
    expect(tab.view.queryByText('This version of the data is no longer available')).not.toBeNull();
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-b' } }));
    await tab.shows('rel-b');
    server.publish('rel-a');
    await focusWindow();
    await tab.offered('rel-a');
    await act(async () => tab.router.history.back());
    await tab.shows('rel-a');
    expect(tab.view.queryByTestId('snapshot-closed')).toBeNull();
  });

  it('never labels a snapshot with details of another one', async () => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    server.publish('rel-b');
    server.intercept = (url) => (url.pathname.startsWith('/api/releases/') ? json(health('rel-z', { servedSequence: 1 })) : undefined);
    const tab = open('/?releaseId=rel-a');
    await waitFor(() => expect(tab.view.getByTestId('snapshot-pill').textContent).toBe('Snapshot status unavailable'));
    expect(tab.releases()).toEqual([]);
    server.intercept = () => undefined;
    await focusWindow();
    await tab.shows('rel-a');
  });

  it.each([
    ['a control in the drawer', 'closed card'],
    ['the check button', 'closed card'],
    ['the navigation', 'same control'],
    ['nothing', 'same control'],
  ])('moves focus to the closed card only when the focused control goes away (%s)', async (name, expected) => {
    const server = fakeServer('rel-a');
    const tab = open(name === 'a control in the drawer' ? '/?selected=shared' : '/');
    await tab.shows('rel-a');
    const control = name === 'a control in the drawer' ? await screen.findByRole('button', { name: 'Close filing detail' })
      : name === 'the check button' ? tab.view.getByRole('button', { name: 'Check for a new snapshot', hidden: true })
        : name === 'the navigation' ? tab.view.getByRole('link', { name: '13D campaigns' }) : document.body;
    if (name === 'the check button') control.closest('details')!.open = true;
    if (control !== document.body) control.focus();
    expect(document.activeElement).toBe(control);
    server.publish('rel-b');
    server.readable = ['rel-b'];
    if (name === 'the check button') fireEvent.click(control);
    else await focusWindow();
    const card = await tab.view.findByTestId('snapshot-closed');
    const heading = within(card).getByRole('heading', { name: 'This version of the data is no longer available' });
    expect(document.activeElement).toBe(expected === 'closed card' ? heading : control);
    if (expected !== 'closed card') return;
    // The heading goes away again with the card. A drawer that opens again takes focus itself.
    tab.load();
    await tab.shows('rel-b');
    expect(document.activeElement).toBe(screen.queryByRole('button', { name: 'Close filing detail' }) ?? document.getElementById('main'));
  });

  it('remembers which release had a sequence through a 503', async () => {
    const server = fakeServer('rel-a', 5);
    const tab = open();
    await tab.shows('rel-a');
    server.intercept = () => json(NO_RELEASE, 503);
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    // Another release at the same sequence can't be right, so nothing opens.
    server.intercept = (url) => (url.pathname === '/api/health' ? json(health('rel-b', { servedSequence: 5 })) : undefined);
    await focusWindow();
    await tick(31_000);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    expect(tab.releases()).toEqual([]);
    server.intercept = () => undefined;
    await focusWindow();
    await tab.shows('rel-a');
    expect(tab.prompt()).toBeNull();
  });

  it('closes a denied snapshot at the next check, without a data request', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?selected=shared');
    await screen.findByTestId('evidence-drawer');
    server.publish('rel-b');
    server.readable = ['rel-b'];
    const data = server.count('/api/overview');
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(server.count('/api/overview')).toBe(data);
  });

  it.each(['a check', 'a data request'])('opens a snapshot closed by %s again only when it is current at a later sequence', async (source) => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b');
    server.publish('rel-c');
    if (source === 'a check') await focusWindow();
    else await act(() => tab.router.navigate({ to: '/', search: { q: 'Filing' } }));
    await tab.view.findByTestId('snapshot-closed');
    await tick(31_000);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    // Only the current status gets through, so the last answer about rel-a itself is still "not found".
    server.intercept = (url) => (url.pathname.startsWith('/api/releases/by-id/') ? json({ error: 'internal_error' }, 500) : undefined);
    server.publish('rel-a');
    await focusWindow();
    await tab.shows('rel-a');

    // The earlier eviction no longer counts: rel-a is now the readable previous release.
    let answer!: () => void;
    server.intercept = (url) => (url.pathname.startsWith('/api/releases/by-id/')
      ? new Promise((resolve) => { answer = () => resolve(server.answer(url)); })
      : undefined);
    server.publish('rel-d');
    await focusWindow();
    await waitFor(() => expect(answer).toBeDefined());
    await tick(100);
    expect(tab.releases()).toEqual([]);
    await act(async () => answer());
    await tab.offered('rel-d');
    expect(tab.releases()).toEqual(['rel-a']);
  });

  it.each([
    ['the status', '/api/health', 'rel-a'],
    ["the shown snapshot's own status", '/api/releases/by-id/', 'rel-b'],
  ])('closes when %s answers 503, but not on a passing failure', async (_name, path, current) => {
    const server = fakeServer('rel-a');
    if (current === 'rel-b') server.publish('rel-b');
    server.tellsBoth = false;
    const tab = open('/?releaseId=rel-a&selected=shared');
    await tab.shows('rel-a');
    await screen.findByTestId('evidence-drawer');

    const fail = async (answer: () => Response | Promise<Response>) => {
      server.intercept = (url) => (url.pathname.startsWith(path) ? answer() : undefined);
      const before = server.calls.filter((url) => url.pathname.startsWith(path)).length;
      await focusWindow();
      await waitFor(() => expect(server.calls.filter((url) => url.pathname.startsWith(path)).length).toBeGreaterThan(before));
      await tick(100);
    };
    await fail(() => json({ error: 'internal_error' }, 500));
    await fail(() => Promise.reject(new TypeError('Failed to fetch')));
    await tab.shows('rel-a');
    expect(screen.getByTestId('evidence-drawer')).toBeTruthy();

    await fail(() => json({ error: 'service_unavailable', message: 'Database initialization failed.' }, 503));
    await tab.view.findByText('No filings are available right now', { selector: '#snapshot-closed' });
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(cachedRows(tab)).toEqual([]);

    // A passing failure is not a reason to open it again either.
    await fail(() => json({ error: 'internal_error' }, 500));
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    server.intercept = () => undefined;
    await tick(31_000);
    await tab.shows('rel-a');
  });
});

/** Holds back answers until a test gives them. The server answers even a request that was cancelled. */
function heldAnswers() {
  const open: ((response: Response) => void)[] = [];
  return {
    open,
    hold: () => new Promise<Response>((resolve) => { open.push(resolve); }),
    answer: (response: Response) => act(async () => open.splice(0).forEach((resolve) => resolve(response.clone()))),
  };
}
const isStatus = (url: URL) => url.pathname === '/api/health';
const isPin = (id: string) => (url: URL) => url.pathname === `/api/releases/by-id/${id}`;

describe('returning to a snapshot the tab has left', () => {
  it('shows no rows from memory when Back names a release that was dropped since', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?releaseId=rel-a');
    await tab.shows('rel-a');
    fireEvent.click(tab.view.getByRole('button', { name: 'Verified' }));
    await waitFor(() => expect(tab.router.state.location.search).toEqual({ releaseId: 'rel-a', status: 'verified' }));
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    const before = server.count('/api/overview');
    tab.load();
    await tab.shows('rel-b');
    // The rows read for the swap are the ones on screen, not dropped and asked for again.
    expect(server.count('/api/overview')).toBe(before + 1);

    server.publish('rel-c');
    server.intercept = () => new Promise(() => {});
    const seen = new Set<string>();
    const observer = new MutationObserver(() => tab.releases().forEach((id) => id && seen.add(id)));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await act(async () => tab.router.history.back());
    await waitFor(() => expect(tab.router.state.location.search).toEqual({ releaseId: 'rel-a' }));
    await tick(2_000);
    observer.disconnect();
    expect(tab.releases()).toEqual([]);
    expect([...seen]).not.toContain('rel-a');
    expect(tab.queryClient.getQueryCache().findAll({ predicate: ({ queryHash, state }) => queryHash.includes('rel-a') && state.data !== undefined })).toEqual([]);
  });

  /** Releases whose rows are still in memory, by what the answers say and not by their keys. */
  const remembered = (tab: ReturnType<typeof open>) => [...new Set(tab.queryClient.getQueryCache().getAll().flatMap(({ state }) => {
    const data = state.data as { envelope?: { releaseId: string } } | undefined;
    return data?.envelope ? [data.envelope.releaseId] : [];
  }))].sort();

  /** Goes back and returns every release that a row named meanwhile. */
  async function seenOnBack(tab: ReturnType<typeof open>) {
    const seen = new Set<string>();
    const observer = new MutationObserver(() => tab.releases().forEach((id) => id && seen.add(id)));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await act(async () => tab.router.history.back());
    await waitFor(() => expect(tab.router.state.location.search).toMatchObject({ releaseId: 'rel-b' }));
    await tick(2_000);
    observer.disconnect();
    return [...seen];
  }

  it.each(['after another search', 'at once'] as const)('keeps nothing of a loaded snapshot whose address never landed (Back %s)', async (when) => {
    const server = fakeServer('rel-b');
    server.publish('rel-a');
    // The same search as below, so that the loaded answers are the ones Back asks for.
    const tab = open('/?releaseId=rel-b&q=Filing');
    await tab.shows('rel-b');
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a', q: 'Filing' } }));
    await tab.shows('rel-a');
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    // Another navigation overtakes the one that would show rel-b.
    const navigate = vi.spyOn(tab.router, 'navigate').mockImplementation(async () => {});
    tab.load();
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    navigate.mockRestore();
    if (when === 'after another search') {
      await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a', q: 'shared' }, replace: true }));
      await waitFor(() => expect(tab.view.getAllByTestId('evidence-row')).toHaveLength(1));
    }
    await tab.shows('rel-a');
    const kept = remembered(tab);

    server.publish('rel-c');
    server.readable = ['rel-c', 'rel-a'];
    await focusWindow();
    server.intercept = () => new Promise(() => {});
    expect(await seenOnBack(tab)).not.toContain('rel-b');
    expect(tab.releases()).toEqual([]);
    expect(kept).toEqual(['rel-a']);
  });

  it('shows no rows when Back returns from a snapshot that never answered', async () => {
    const server = fakeServer('rel-b');
    server.publish('rel-a');
    const tab = open('/?releaseId=rel-b');
    await tab.shows('rel-b');
    server.intercept = () => new Promise(() => {});
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-a' } }));
    await waitFor(() => expect(tab.releases()).toEqual([]));
    server.publish('rel-c');
    // Nothing answers at first, then only the snapshot itself is refused.
    let refuse!: () => void;
    server.intercept = (url) => new Promise((resolve) => {
      if (isPin('rel-b')(url)) refuse = () => resolve(server.answer(url));
    });
    expect(await seenOnBack(tab)).toEqual([]);
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(...tab.releases().map(String)));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await act(async () => refuse());
    await tab.view.findByTestId('snapshot-closed');
    observer.disconnect();
    expect(seen).toEqual([]);
  });

  it('forgets the first answer, which was asked for without naming a snapshot', async () => {
    const server = fakeServer('rel-a');
    const tab = open();
    await tab.shows('rel-a');
    expect(remembered(tab)).toEqual(['rel-a']);
    server.publish('rel-b');
    await focusWindow();
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');
    expect(remembered(tab)).toEqual(['rel-b']);
    server.publish('rel-c');
    await focusWindow();
    await tab.offered('rel-c');
    expect(remembered(tab)).toEqual(['rel-b']);
  });

  describe('whatever the reader does around a withdrawal', () => {
    type Tab = ReturnType<typeof open>;
    type Server = ReturnType<typeof fakeServer>;
    /** Answers wait for each other's results on screen, so that rows from memory show before the server can deny them. */
    let answers: (() => void)[] = [];
    const settle = async () => {
      do {
        await act(async () => {
          answers.splice(0).forEach((answer) => answer());
          await vi.advanceTimersByTimeAsync(0);
        });
      } while (answers.length > 0);
    };
    const sequenceSeen = (tab: Tab) => tab.queryClient.getQueryData<{ servedSequence: number }>(['release', 'mark'])?.servedSequence;
    // Not by role, which takes far longer. An open drawer has its own button, after the one of the page.
    const latestButton = () => [...document.querySelectorAll<HTMLElement>('.button--load')].at(-1);
    /** Presses the button, and starts another navigation in the moment the address of the loaded snapshot is set. */
    const loadInterrupted = (by: (tab: Tab, leaving: object) => void) => async (tab: Tab) => {
      const button = latestButton();
      if (!button) return false;
      const leaving = tab.router.state.location.search;
      let interrupted = false;
      const stop = tab.router.history.subscribe(() => {
        stop();
        interrupted = true;
        queueMicrotask(() => by(tab, leaving));
      });
      fireEvent.click(button);
      await settle();
      stop();
      return interrupted;
    };
    /** What the reader and the server can do. An action answers false when it is not possible now. */
    const ACTIONS: Record<string, (tab: Tab, server: Server) => Promise<unknown>> = {
      'open a filing': async (tab) => {
        const row = tab.view.queryAllByTestId('evidence-row').at(-1);
        if (!row || screen.queryByTestId('evidence-drawer')) return false;
        fireEvent.click(row);
      },
      'filter': async (tab) => {
        const button = tab.view.queryAllByText('Verified', { selector: 'button' })[0];
        if (!button || tab.router.state.location.search.status) return false;
        fireEvent.click(button);
      },
      'back': async (tab) => {
        if (!tab.router.history.canGoBack()) return false;
        await act(async () => tab.router.history.back());
      },
      'forward': async (tab) => {
        if (tab.router.history.location.state.__TSR_index >= tab.router.history.length - 1) return false;
        await act(async () => tab.router.history.forward());
      },
      'load latest': async () => {
        const button = latestButton();
        if (!button) return false;
        fireEvent.click(button);
      },
      'load latest, interrupted by the same view': loadInterrupted((tab, leaving) => void tab.router.navigate({ to: '/', search: leaving })),
      'load latest, interrupted by Back': loadInterrupted((tab) => tab.router.history.back()),
      'publish': async (_tab, server) => {
        if (server.current !== 'rel-a') return false;
        server.publish('rel-c');
      },
      'roll back and withdraw': async (_tab, server) => {
        if (server.current !== 'rel-b') return false;
        server.publish('rel-a'); // 2
        server.readable = ['rel-a'];
      },
      'check': async (tab, server) => {
        if (sequenceSeen(tab) === server.sequence) return false;
        await focusWindow();
      },
    };

    /** Runs one sequence from a tab that shows rel-a and offers rel-b. Returns the position of a step that was not possible, or the length. */
    async function run(steps: string[]) {
      const server = fakeServer('rel-a');
      answers = [];
      server.intercept = (url) => {
        const answer = server.answer(url);
        return new Promise((resolve) => { answers.push(() => resolve(answer)); });
      };
      const tab = open('/?q=Filing');
      await settle();
      server.publish('rel-b'); // 1
      await focusWindow();
      await settle();
      expect(tab.prompt()?.getAttribute('data-latest')).toBe('rel-b');
      let known = false;
      const shown: string[] = [];
      const look = () => { if (known && document.body.textContent!.includes('Issuer in rel-b')) shown.push('rel-b'); };
      const observer = new MutationObserver(look);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      try {
        for (const [index, step] of steps.entries()) {
          if (await ACTIONS[step]!(tab, server) === false) return index;
          await settle();
          // Only from here on: a snapshot stays on screen until the server has answered that it is gone.
          known ||= sequenceSeen(tab)! >= 2;
          look();
          expect({ after: steps.slice(0, index + 1), shown, remembered: known ? remembered(tab).filter((id) => id === 'rel-b') : [] })
            .toEqual({ after: steps.slice(0, index + 1), shown: [], remembered: [] });
        }
        return steps.length;
      } finally {
        observer.disconnect();
        tab.unmount();
      }
    }

    it('shows no withdrawn rows when Back reaches the address of a load that was interrupted', async () => {
      const steps = ['open a filing', 'load latest, interrupted by the same view', 'roll back and withdraw', 'check', 'back'];
      expect(await run(steps)).toBe(steps.length);
    });

    it('never shows or remembers withdrawn rows, in every sequence of five steps', async () => {
      const LENGTH = 5;
      const names = Object.keys(ACTIONS);
      // Counts through the sequences, one digit for each step.
      for (let n = 0, next = 1; n < names.length ** LENGTH; n = next, next = n + 1) {
        const steps = [...n.toString(names.length).padStart(LENGTH, '0')].map((digit) => names[parseInt(digit, 36)]!);
        // Only a load from before the withdrawal can have read rows of rel-b, and what the server does last shows nothing yet.
        const loaded = steps.slice(0, steps.indexOf('roll back and withdraw') + 1).some((step) => step.startsWith('load'));
        if (!loaded || ['publish', 'roll back and withdraw'].includes(steps.at(-1)!)) continue;
        const done = await run(steps);
        // After a step that is not possible, no other ending has to be tried.
        const endings = names.length ** Math.max(LENGTH - 1 - done, 0);
        next = (Math.floor(n / endings) + 1) * endings;
      }
    }, 120_000);
  });

  it('does not show a loaded snapshot when a later sequence came in before its address landed', async () => {
    const server = fakeServer('rel-a');
    const tab = open('/?q=Filing&selected=only-rel-a');
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    const navigate = tab.router.navigate.bind(tab.router);
    let land!: () => Promise<void>;
    vi.spyOn(tab.router, 'navigate').mockImplementation(async (options) => { land = () => navigate(options); });
    tab.load();
    await waitFor(() => expect(land).toBeDefined());
    server.publish('rel-a'); // 2
    server.readable = ['rel-a'];
    await focusWindow();
    await tick(100);
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(...tab.releases().map(String)));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await act(() => land());
    await tick(100);
    observer.disconnect();
    expect(tab.router.state.location.search).toEqual({ q: 'Filing' });
    expect(seen).not.toContain('rel-b');
    expect(remembered(tab)).toEqual(['rel-a']);
    await tab.shows('rel-a');
  });

  it('hides a page the browser saves, and loads it again when the browser brings it back', () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const send = (type: string, persisted: boolean) => window.dispatchEvent(Object.assign(new Event(type), { persisted }));
    const root = document.documentElement;
    try {
      reloadSavedPage();
      send('pageshow', false);
      send('pagehide', false);
      expect([root.style.display, reload.mock.calls.length]).toEqual(['', 0]);
      send('pagehide', true);
      expect([root.style.display, reload.mock.calls.length]).toEqual(['none', 0]);
      send('pageshow', true);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(root.style.display).toBe('none');
    } finally {
      root.style.display = '';
      vi.unstubAllGlobals();
    }
  });
});

describe('answers that arrive out of order', () => {
  /** Runs `during` and returns every release that was named by a row or offered by the prompt meanwhile. */
  async function named(tab: ReturnType<typeof open>, during: () => Promise<void>) {
    const seen = new Set<string>();
    const look = () => [...tab.releases(), tab.prompt()?.getAttribute('data-latest')].forEach((id) => id && seen.add(id));
    const observer = new MutationObserver(look);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await during();
    await tick(100);
    look();
    observer.disconnect();
    return [...seen].sort();
  }

  it('does not load a snapshot when its own status already named a later sequence', async () => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open('/?selected=shared');
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    const statuses = heldAnswers();
    let asked = 0;
    // The first check of the load is answered, the last one is held.
    server.intercept = (url) => (isStatus(url) && (asked += 1) > 1 ? statuses.hold() : undefined);
    const early = server.answer(new URL('http://localhost/api/health'));
    const before = server.calls.length;
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Load latest data' }));
    await waitFor(() => expect(statuses.open).toHaveLength(1));
    server.publish('rel-a'); // 2, seen only by the lookup of rel-a
    const pins = server.count('/api/releases/by-id/rel-a');
    await focusWindow();
    await waitFor(() => expect(server.count('/api/releases/by-id/rel-a')).toBe(pins + 1));
    await tick(100);
    server.intercept = () => undefined;
    expect(await named(tab, () => statuses.answer(early))).toEqual(['rel-a']);
    // The load asked again and went on to the release that is really the latest.
    await waitFor(() => expect(tab.prompt()).toBeNull());
    expect(tab.releases()).toEqual(['rel-a']);
    expect(screen.getByTestId('evidence-drawer')).toBeTruthy();
    expect(server.calls.slice(before).filter((url) => url.pathname === '/api/overview').map((url) => url.searchParams.get('releaseId'))).toEqual(['rel-b', 'rel-a']);
  });

  it.each(['before', 'after'] as const)('ignores a status older than a lookup that was answered %s the user left its snapshot', async (when) => {
    const server = fakeServer('rel-a', 1);
    server.tellsBoth = false;
    server.readable.push('rel-0');
    const [statuses, pins] = [heldAnswers(), heldAnswers()];
    server.intercept = (url) => {
      if (isStatus(url)) return statuses.hold();
      if (isPin('rel-a')(url)) return pins.hold();
      return isPin('rel-0')(url) ? json({ error: 'internal_error' }, 500) : undefined;
    };
    const tab = open('/?releaseId=rel-a');
    await waitFor(() => expect(pins.open.length).toBeGreaterThan(0));
    const newer = () => pins.answer(json(health('rel-a', { servedSequence: 2 })));
    if (when === 'before') await newer();
    await act(() => tab.router.navigate({ to: '/', search: { releaseId: 'rel-0' } }));
    if (when === 'after') {
      await waitFor(() => expect(tab.releases()).toEqual(['rel-0']));
      await newer();
    }
    await tick(100);
    // The page asks again at once. Nothing may name rel-b before that answer either.
    expect(await named(tab, () => statuses.answer(json(health('rel-b', { servedSequence: 1 }))))).toEqual([]);
    await statuses.answer(json(health('rel-a', { servedSequence: 2 })));
    expect(tab.view.getByTestId('snapshot-closed').textContent).toContain('Checking whether this version is still available');
    server.sequence = 2;
    server.intercept = () => undefined;
    await focusWindow();
    await tab.offered('rel-a');
  });

  it('counts a lookup that was still open when the same snapshot was loaded again', async () => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open();
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    const pins = heldAnswers();
    server.intercept = (url) => (isPin('rel-a')(url) ? pins.hold() : undefined);
    await focusWindow();
    await waitFor(() => expect(pins.open).toHaveLength(1));
    server.publish('rel-a'); // 2
    await focusWindow();
    await tab.servedAgain('rel-a');
    tab.load();
    await waitFor(() => expect(tab.prompt()).toBeNull());
    server.intercept = () => undefined;
    server.publish('rel-c'); // 3
    // No poll or focus: the late lookup is what tells the page that its status is out of date.
    await pins.answer(json(health('rel-a', { servedSequence: 3 })));
    await tab.offered('rel-c');
    expect(tab.releases()).toEqual(['rel-a']);
  });

  it('does not open a withdrawn snapshot for a status older than its own last lookup', async () => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open('/?selected=shared');
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    server.intercept = (url) => (isStatus(url) ? json({ error: 'internal_error' }, 500) : undefined);
    server.publish('rel-a'); // 2
    const early = server.answer(new URL('http://localhost/api/health'));
    await focusWindow();
    await tick(100);
    server.publish('rel-c'); // 3, without rel-a
    server.readable = ['rel-c'];
    server.intercept = (url) => (isStatus(url) || isPin('rel-a')(url) ? json({ error: 'internal_error' }, 500) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'shared', selected: 'shared' } }));
    await tab.view.findByTestId('snapshot-closed');
    server.intercept = (url) => (isStatus(url) ? early.clone() : isPin('rel-a')(url) ? json({ error: 'internal_error' }, 500) : undefined);
    const asked = server.count('/api/overview');
    expect(await named(tab, focusWindow)).toEqual([]);
    expect(tab.view.getByTestId('snapshot-closed')).toBeTruthy();
    // Nothing reopened the view for a moment either: it would have asked for its rows.
    expect(server.count('/api/overview')).toBe(asked);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
  });
});

describe('rows asked for before a later sequence was known', () => {
  const isRows = (url: URL) => url.pathname === '/api/overview';
  const down = () => json({ error: 'internal_error' }, 500);
  const filings = (tab: ReturnType<typeof open>) => tab.view.queryAllByTestId('evidence-row').map((row) => /Filing ([a-z-]+)/.exec(row.textContent!)![1]);
  /** Runs `during` and returns every filing a row named meanwhile. */
  async function shownDuring(tab: ReturnType<typeof open>, during: () => Promise<unknown>) {
    const seen = new Set<string>();
    const look = () => filings(tab).forEach((id) => seen.add(id!));
    const observer = new MutationObserver(look);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await during();
    await tick(2_000);
    look();
    observer.disconnect();
    return [...seen].sort();
  }

  it.each([
    ['after a complete closure', true, ''], ['without a closure', false, ''], ['on a link that names it', false, '&releaseId=rel-b'],
  ])('does not show a first answer that a withdrawal has overtaken (%s)', async (_name, closes, pin) => {
    const server = fakeServer('rel-b', 1);
    const rows = heldAnswers();
    server.intercept = (url) => (isRows(url) ? rows.hold() : undefined);
    const early = server.answer(new URL('http://localhost/api/overview'));
    const tab = open(`/?selected=only-rel-b${pin}`);
    await waitFor(() => expect(rows.open).toHaveLength(1));
    await tick(100);
    if (closes) {
      server.current = null;
      await focusWindow();
      await tab.view.findByTestId('empty-no-release');
    }
    server.current = 'rel-a';
    server.sequence = 2;
    server.readable = ['rel-a'];
    // Nothing can say that rel-b is gone, except the rows themselves.
    server.intercept = (url) => (isRows(url) ? rows.hold() : isPin('rel-b')(url) ? down() : undefined);
    await focusWindow();
    await tick(100);
    expect(await shownDuring(tab, () => rows.answer(early))).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    server.intercept = () => undefined;
    // What is open now was asked for after the withdrawal.
    await rows.answer(server.answer(new URL(`http://localhost/api/overview?${pin.slice(1)}`)));
    if (pin) await tab.view.findByTestId('snapshot-closed');
    else await tab.shows('rel-a');
  });

  it('shows a first answer that is newer than the first status, after it has asked once more', async () => {
    const server = fakeServer('rel-a');
    const rows = heldAnswers();
    server.intercept = (url) => (isRows(url) ? rows.hold() : undefined);
    const tab = open();
    await waitFor(() => expect(rows.open).toHaveLength(1));
    await tick(100);
    server.publish('rel-b');
    server.intercept = () => undefined;
    await rows.answer(server.answer(new URL('http://localhost/api/overview')));
    await waitFor(() => expect(tab.releases()).toEqual(['rel-b']));
    expect(server.count('/api/overview')).toBe(2);
  });

  it('asks for the rows once on an ordinary visit, whichever answer comes first', async () => {
    for (const first of [isStatus, isRows]) {
      const server = fakeServer('rel-a');
      const held = heldAnswers();
      server.intercept = (url) => (first(url) ? undefined : held.hold());
      const tab = open();
      await tick(100);
      server.intercept = () => undefined;
      await held.answer(server.answer(new URL(`http://localhost${first === isStatus ? '/api/overview' : '/api/health'}`)));
      await tab.shows('rel-a');
      expect(server.count('/api/overview')).toBe(1);
      tab.unmount();
    }
  });

  /** A tab on rel-b with three views of it behind it, of which the last shows one filing. */
  async function narrowed() {
    const server = fakeServer('rel-a');
    const tab = open('/?q=Filing');
    await tab.shows('rel-a');
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    tab.load();
    await tab.shows('rel-b');
    await act(() => tab.router.navigate({ to: '/', search: { q: 'Filing', status: 'verified' } }));
    await tab.shows('rel-b');
    await act(() => tab.router.navigate({ to: '/', search: { q: 'shared', status: 'verified' } }));
    await waitFor(() => expect(filings(tab)).toEqual(['shared']));
    return { server, tab };
  }

  it.each(['slow', 'failing'] as const)('shows no rows of a withdrawn snapshot while its lookup is %s', async (lookup) => {
    const { server, tab } = await narrowed();
    server.tellsBoth = false;
    server.publish('rel-a'); // 2
    server.readable = ['rel-a'];
    const held = heldAnswers();
    server.intercept = (url) => (isPin('rel-b')(url) ? (lookup === 'slow' ? held.hold() : down()) : undefined);
    await focusWindow();
    await tick(100);
    const asked = server.count('/api/overview');
    expect(await shownDuring(tab, async () => { await act(async () => tab.router.history.back()); })).toEqual([]);
    expect(tab.view.getByTestId('snapshot-closed').textContent).toContain('Checking whether this version is still available');
    if (lookup === 'slow') await held.answer(json({ error: 'release_not_found' }, 404));
    else {
      server.intercept = () => undefined;
      fireEvent.click(tab.view.getByRole('button', { name: 'Try again' }));
    }
    await tab.view.findByText('This version of the data is no longer available');
    expect(filings(tab)).toEqual([]);
    expect(server.count('/api/overview')).toBe(asked);
  });

  it('goes back as usual when the previous snapshot is still readable', async () => {
    const { server, tab } = await narrowed();
    server.publish('rel-c'); // 2
    await focusWindow();
    await tab.offered('rel-c');
    const asked = server.count('/api/overview');
    await act(async () => tab.router.history.back());
    await waitFor(() => expect(filings(tab)).toEqual(['shared', 'only-rel-b']));
    // From memory, because the status has confirmed the snapshot.
    expect(server.count('/api/overview')).toBe(asked);
    await act(async () => tab.router.history.forward());
    await act(async () => tab.router.history.back());
    await waitFor(() => expect(filings(tab)).toEqual(['shared', 'only-rel-b']));
    expect(tab.view.queryByTestId('snapshot-closed')).toBeNull();
  });

  it('keeps the rows on screen when a later sequence comes in while a filter is loading', async () => {
    const { server, tab } = await narrowed();
    server.publish('rel-c'); // 2
    server.intercept = (url) => (isRows(url) ? new Promise(() => {}) : undefined);
    await act(() => tab.router.navigate({ to: '/', search: { q: 'only', status: 'verified' } }));
    expect(filings(tab)).toEqual(['shared']);
    await focusWindow();
    await tick(100);
    expect(filings(tab)).toEqual(['shared']);
  });
});

/**
 * Runs every sequence of steps in which answers stay open until a step delivers them, one kind at a time. An answer says
 * what was true when it was asked for. Left out: loads of the latest snapshot, which the sequences above cover, a drawer,
 * hints, and failed statuses and rows.
 */
describe('every order of answers around a withdrawal', () => {
  type Tab = ReturnType<typeof open>;
  type Server = ReturnType<typeof fakeServer>;
  type Kind = 'status' | 'lookup' | 'rows';
  interface Held { kind: Kind; url: URL; answer: Response; resolve: (answer: Response) => void }

  const kindOf = (url: URL): Kind => (isStatus(url) ? 'status' : url.pathname === '/api/overview' ? 'rows' : 'lookup');
  const isGone = (server: Server) => !server.current || !server.readable.includes('rel-b');
  /** The filings of rel-b on screen. */
  const visible = (tab: Tab) => tab.view.queryAllByTestId('evidence-row').flatMap(({ textContent }) =>
    (textContent!.includes('Issuer in rel-b') ? [/Filing ([a-z-]+)/.exec(textContent!)![1]!] : []));
  const isCached = (tab: Tab) => tab.queryClient.getQueryCache().getAll()
    .some(({ state }) => (state.data as { envelope?: { releaseId: string } } | undefined)?.envelope?.releaseId === 'rel-b');
  const go = (tab: Tab, search: object) => act(() => tab.router.navigate({ to: '/', search }));

  const SERVER_STEPS: Record<string, (server: Server) => unknown> = {
    'publish': (server) => server.current !== null && server.publish(server.current === 'rel-b' ? 'rel-c' : 'rel-d'),
    'roll back and withdraw': (server) => {
      if (!server.current) return false;
      server.publish('rel-a');
      server.readable = ['rel-a'];
    },
    'close everything': (server) => {
      if (!server.current) return false;
      server.current = null;
    },
    'reopen': (server) => {
      if (server.current) return false;
      server.publish('rel-a');
      server.readable = ['rel-a'];
    },
  };
  const READER_STEPS: Record<string, (tab: Tab) => Promise<unknown>> = {
    'filter': async (tab) => (tab.router.state.location.search.q === 'only' ? false : go(tab, { q: 'only' })),
    'back': async (tab) => (tab.router.history.canGoBack() ? act(async () => tab.router.history.back()) : false),
    'forward': async (tab) => (tab.router.history.location.state.__TSR_index < tab.router.history.length - 1
      ? act(async () => tab.router.history.forward()) : false),
  };
  const LEARNS = ['status', 'lookup', 'rows'];
  const ANSWERS = ['check', 'status', 'lookup', 'lookup fails', 'rows'];
  const STEPS = [...Object.keys(SERVER_STEPS), ...Object.keys(READER_STEPS), ...ANSWERS];
  /** The first load gets one step more, and in return only the steps that matter before there is a snapshot on screen. */
  const FIRST_LOAD = STEPS.filter((step) => !['publish', 'forward', 'check', 'lookup fails'].includes(step));

  /** Returns the position of a step that was not possible, or the length. */
  async function run(start: string, steps: string[], tellsBoth: boolean) {
    const server = fakeServer('rel-b', 1);
    server.tellsBoth = tellsBoth;
    let held: Held[] = [];
    const hold = (url: URL) => {
      const answer = server.answer(url);
      return new Promise<Response>((resolve) => { held.push({ kind: kindOf(url), url, answer, resolve }); });
    };
    // The tab has been told that rel-b is current.
    if (start === 'the first rows are still open') server.intercept = (url) => (isStatus(url) ? undefined : hold(url));
    const tab = open('/?q=Filing');
    await tick(0);
    if (start === 'more rows were shown before') {
      for (const q of ['Filing', 'shared']) {
        await go(tab, { q, status: 'verified' });
        await tick(0);
      }
    }
    expect(visible(tab)).toEqual(start === 'more rows were shown before' ? ['shared'] : []);
    server.intercept = hold;

    /** The highest sequence the tab has been told, and whether rel-b was confirmed as readable at it. */
    let known = { sequence: 1, confirmed: true };
    /** The server has answered that rel-b may not be read. */
    let denied = false;
    const wrong: string[] = [];
    const look = () => { if (denied || !known.confirmed) wrong.push(...visible(tab)); };
    const observer = new MutationObserver(look);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    const deliver = async (kind: Kind, fails = false) => {
      const due = held.filter((item) => item.kind === kind);
      if (due.length === 0) return false;
      held = held.filter((item) => item.kind !== kind);
      for (const { url, answer } of due) {
        if (fails || server.signals.get(url)?.aborted) continue;
        const says = await answer.clone().json() as { releaseId?: string | null; servedSequence?: number; shown?: { releaseId: string } | null };
        denied ||= says.releaseId === null || says.shown === null || [404, 409, 503].includes(answer.status);
        if (kind === 'rows' || typeof says.servedSequence !== 'number' || says.servedSequence < known.sequence) continue;
        const confirms = says.releaseId === 'rel-b' || says.shown?.releaseId === 'rel-b';
        known = { sequence: says.servedSequence, confirmed: confirms || (known.confirmed && says.servedSequence === known.sequence) };
      }
      await act(async () => {
        due.forEach(({ answer, resolve }) => resolve(fails ? json({ error: 'internal_error' }, 500) : answer));
        await vi.advanceTimersByTimeAsync(0);
      });
    };
    let goneAt: number | null = null;
    const perform = async (step: string) => {
      if (SERVER_STEPS[step]) {
        // Once rel-b is gone, all that is left to happen is that another one takes its place.
        if ((goneAt !== null && step !== 'reopen') || SERVER_STEPS[step]!(server) === false) return false;
        if (server.current && isGone(server)) goneAt ??= server.sequence;
        return;
      }
      if (READER_STEPS[step]) return READER_STEPS[step]!(tab);
      if (step === 'lookup fails') return deliver('lookup', true);
      if (step === 'check' || (step === 'status' && !held.some(({ kind }) => kind === 'status'))) {
        if (held.some(({ kind }) => kind === 'status')) return false;
        await focusWindow();
      }
      if (step !== 'check') return deliver(step as Kind);
    };
    try {
      for (const [index, step] of steps.entries()) {
        if (await perform(step) === false) return index;
        await tick(0);
        look();
        const after = steps.slice(0, index + 1);
        expect({ after, wrong, remembered: denied && isCached(tab) }).toEqual({ after, wrong: [], remembered: false });
      }
      return steps.length;
    } finally {
      observer.disconnect();
      tab.unmount();
    }
  }

  it.each([
    ['the first rows are still open', 'asks by ID', 5, FIRST_LOAD], ['more rows were shown before', 'asks by ID', 4, STEPS],
    ['the first rows are still open', 'is told both', 4, FIRST_LOAD], ['more rows were shown before', 'is told both', 4, STEPS],
  ] as const)('shows rows only while they are confirmed at the latest sequence the tab knows (%s, the tab %s, sequences of %i steps)', async (start, how, LENGTH, names) => {
    for (let n = 0, next = 1; n < names.length ** LENGTH; n = next, next = n + 1) {
      const steps = [...n.toString(names.length).padStart(LENGTH, '0')].map((digit) => names[parseInt(digit, 36)]!);
      // The tab has to learn of a withdrawal, and what the server does last, or an open question, shows nothing yet.
      const withdrawal = steps.findIndex((step, i) => step === 'roll back and withdraw' || step === 'close everything'
        || (step === 'publish' && steps.indexOf('publish') < i));
      if (withdrawal < 0 || !steps.slice(withdrawal).some((step) => LEARNS.includes(step))) continue;
      if (SERVER_STEPS[steps.at(-1)!] || steps.at(-1) === 'check') continue;
      const done = await run(start, steps, how === 'is told both');
      // After a step that is not possible, no other ending has to be tried.
      const endings = names.length ** Math.max(LENGTH - 1 - done, 0);
      next = (Math.floor(n / endings) + 1) * endings;
    }
  }, 120_000);
});

describe('answers with a sequence no server can publish', () => {
  const INVALID = [-1, 0.5, 2 ** 31, Number.MAX_SAFE_INTEGER, '7', true, [7]];
  /** A status or metadata answer whose sequence is not what its type promises. */
  const malformed = (id: string, sequence: unknown) => json({ ...health(id), servedSequence: sequence });

  it.each(INVALID)('status %j does not hide later releases', async (sequence) => {
    const server = fakeServer('rel-a');
    server.intercept = (url) => (isStatus(url) ? malformed('rel-a', sequence) : undefined);
    const tab = open();
    await waitFor(() => expect(tab.releases()).toEqual(['rel-a']));
    await tick(100);
    server.intercept = () => undefined;
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.offered('rel-b');
    expect(tab.releases()).toEqual(['rel-a']);
  });

  it.each([...INVALID, null])('metadata %j of the snapshot on screen does not hide later releases', async (sequence) => {
    const server = fakeServer('rel-a');
    server.tellsBoth = false;
    const tab = open();
    await tab.shows('rel-a');
    server.intercept = (url) => (isPin('rel-a')(url) ? malformed('rel-a', sequence) : undefined);
    server.publish('rel-b'); // 1
    await focusWindow();
    await tab.view.findByText('The check did not work. This page tries again every 30 seconds.');
    expect(tab.view.getByRole('button', { name: 'Load latest data' })).toBeTruthy();
    // It is a failed lookup, not details to show.
    expect(tab.view.getByTestId('snapshot-pill').textContent).toBe('Snapshot status unavailable');
    server.publish('rel-c'); // 2, without rel-a
    server.intercept = () => undefined;
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
  });

  it.each(INVALID.flatMap((sequence) => [[sequence, 'the first'], [sequence, 'a later']] as const))('status %j as %s answer does not keep a withdrawn filing', async (sequence, order) => {
    const server = fakeServer('rel-a', 5);
    const invalid = (url: URL) => (isStatus(url) ? malformed('rel-a', sequence) : undefined);
    if (order === 'the first') server.intercept = invalid;
    const tab = open('/?selected=shared');
    await screen.findByTestId('evidence-drawer');
    await tick(100);
    server.intercept = invalid;
    server.publish('rel-b');
    server.readable = ['rel-b'];
    await focusWindow();
    await tab.view.findByTestId('snapshot-closed');
    expect(tab.releases()).toEqual([]);
    expect(screen.queryByTestId('evidence-drawer')).toBeNull();
    expect(tab.queryClient.getQueryCache().getAll().filter((query) => query.queryKey[0] === 'overview')).toEqual([]);
  });
});
