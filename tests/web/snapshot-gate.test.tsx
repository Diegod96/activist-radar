// @vitest-environment jsdom
/**
 * The one rule for what is on screen: rows of a snapshot show only while it is the current one, or the server has confirmed
 * it as readable, at the highest sequence the tab knows. Runs every view and drawer over the frozen releases A and B,
 * through the real API routes.
 */
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import { ReleaseEvictedError, toOverlapPairs, type SnapshotReaderInterface } from '../../src/shared/contracts.ts';
import { overlapEdgeKey, overlapVariantKey, type DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import type { GuestRelease } from '../../src/shared/publication.ts';
import { App, createAppQueryClient, createAppRouter } from '../../src/web/app.tsx';
import { StaticSnapshotReader } from '../../src/web/demo/static-reader.ts';
// Loaded on demand by the page. Here, so that they are there at once.
import '../../src/web/diff-view.tsx';
import '../../src/web/overlap-graph.tsx';
import frozen from '../fixtures/ar-restore/expected.json';

const A = 'fixture-a';
const B = 'fixture-b';
const ISSUER = '0009990001';
const CAMPAIGN = `${ISSUER}:0009991001`;
const PAIR = '2026Q3:0009991001:0009991002';
/** In every name, ticker and accession of the two releases, and nowhere else on the page. The tab never shows release A here. */
const FILINGS = /fixture|FX[A-Z]{2}|\d{10}-\d\d|Fund \d/i;

const payloadOf = (name: 'a' | 'b', releaseId: string): DemoSnapshotPayload => {
  const { builtAt, filingCoverage } = frozen[name].manifest;
  return { ...structuredClone(frozen[name].responses), releaseId, builtAt, sourceMode: 'edgar_release', filingCoverage, servedSequence: null } as unknown as DemoSnapshotPayload;
};
const PAYLOADS: Record<string, DemoSnapshotPayload> = { [A]: payloadOf('a', A), [B]: payloadOf('b', B) };

/** Release B with 105 manager pairs, so that the list holds more than it shows. */
function withManyPairs(): DemoSnapshotPayload {
  const payload = payloadOf('b', B);
  const real = payload.overlapEdgeDetails[overlapEdgeKey(PAIR, false)]!;
  const list = payload.overlapByVariant[overlapVariantKey('2026Q3', false)]!;
  const edges = Array.from({ length: 105 }, (_, i) => ({ ...real.edge, edgeId: `2026Q3:pair:${i}`, managerAName: `Fund ${i}`, overlapPct: 60 - i / 10 }));
  for (const edge of edges) payload.overlapEdgeDetails[overlapEdgeKey(edge.edgeId, false)] = { ...real, edge };
  Object.assign(list, toOverlapPairs(edges));
  return payload;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const isStatus = (url: URL) => url.pathname === '/api/health';
const isLookup = (url: URL) => url.pathname.startsWith('/api/releases/by-id/');
const isRows = (url: URL) => !isStatus(url) && !isLookup(url);

/** Serves B at sequence 1. */
function fakeServer(payloads = PAYLOADS) {
  const server = {
    current: B,
    readable: [B],
    sequence: 1,
    /** The status also answers for the snapshot on screen. A server without this leaves it to the lookup by ID. */
    tellsBoth: true,
    calls: [] as URL[],
    intercept: (_url: URL): Response | Promise<Response> | undefined => undefined,
    /** Moves on to A, with or without B as its readable predecessor. */
    publish(keepsB: boolean) {
      Object.assign(server, { current: A, sequence: 2, readable: keepsB ? [A, B] : [A] });
    },
    answer: (url: URL) => app.request(url.href),
  };
  const info = (id: string): GuestRelease => ({ ...readers[id]!.getCurrentInfo(), servedSequence: server.sequence });
  const readers = Object.fromEntries(Object.entries(payloads).map(([id, payload]) => [id, new StaticSnapshotReader(payload)]));
  const app = createApp(new Proxy({} as SnapshotReaderInterface, {
    get: (_target, method: keyof SnapshotReaderInterface) => (...args: unknown[]) => {
      if (method === 'getCurrentInfo') return info(server.current);
      if (method === 'getReleaseInfo') return server.readable.includes(args[0] as string) ? info(args[0] as string) : null;
      const id = (args.at(-1) as { releaseId?: string } | undefined)?.releaseId ?? server.current;
      if (!server.readable.includes(id)) throw new ReleaseEvictedError(id, server.current);
      return (readers[id]![method] as (...values: unknown[]) => unknown)(...args);
    },
  }));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    if (!server.tellsBoth) url.searchParams.delete('shown');
    server.calls.push(url);
    return server.intercept(url) ?? server.answer(url);
  }));
  return server;
}

const realTimeout = globalThis.setTimeout;
/** Waits for something the library does by itself, while the timer that would tell React about it stands still. */
async function until(done: () => boolean) {
  for (let round = 0; round < 200 && !done(); round += 1) await new Promise((resolve) => { realTimeout(resolve, 0); });
  expect(done()).toBe(true);
}

/** Lets everything that is due happen, with the answers that follow from it. */
async function settle() {
  for (let round = 0; round < 6; round += 1) {
    await act(async () => {
      await new Promise((resolve) => { realTimeout(resolve, 0); });
      await vi.advanceTimersByTimeAsync(1);
    });
  }
}

async function open(path: string) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  const queries = createAppQueryClient().getDefaultOptions().queries;
  const queryClient = new QueryClient({ defaultOptions: { queries: { ...queries, retry: false } } });
  const { unmount } = render(<App router={router} queryClient={queryClient} />);
  await settle();
  return { router, queryClient, unmount };
}
type Tab = Awaited<ReturnType<typeof open>>;

const text = () => `${document.title} ${document.body.textContent}`;
const card = () => document.querySelector('[data-testid="snapshot-closed"]');
/** What the tab knows, however it has learned it. */
const sequence = (tab: Tab) => tab.queryClient.getQueryData<{ servedSequence: number }>(['release', 'mark'])?.servedSequence;
const check = async () => {
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await settle();
};
/** Notes what the page shows of the filings once the tab knows that they are gone, also between two steps. */
function watch(tab: Tab, knows = () => sequence(tab) === 2) {
  const seen: string[] = [];
  const look = () => {
    const found = knows() && FILINGS.exec(text());
    if (found) seen.push(text().slice(Math.max(found.index - 20, 0), found.index + 40));
  };
  const observer = new MutationObserver(look);
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  return { seen, look, stop: () => observer.disconnect() };
}

/** Not by role, which takes far longer. Presses the last such button that is not switched off, which is the one in an open drawer. */
const press = (name: RegExp) => async () => {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button:not([disabled]), a.tabs__link')]
    .findLast((element) => name.test(element.getAttribute('aria-label') ?? element.textContent!));
  if (!button) return false;
  fireEvent.click(button);
};
/** What a reader can do. An action answers false when it is not possible now. */
const ACTIONS: Record<string, (tab: Tab) => Promise<unknown>> = {
  'close the drawer': press(/^Close /),
  'back': async ({ router }) => (router.history.canGoBack() ? act(async () => router.history.back()) : false),
  'forward': async ({ router: { history } }) => (history.location.state.__TSR_index < history.length - 1 ? act(async () => history.forward()) : false),
  'open a filing': async () => {
    const row = document.querySelector('[data-testid="evidence-row"]');
    if (!row) return false;
    fireEvent.click(row);
  },
  'filter': async ({ router }) => (router.state.location.search.q ? false : act(() => router.navigate({ to: '.', search: (now: object) => ({ ...now, q: 'fixture' }) }))),
  'open the preview': press(/^(Compare amendments|View campaign|Open audit)$/),
  'open the filings': press(/^Filings & ownership/),
  'expand the holdings': press(/^Show all \d+$/),
  'collapse the holdings': press(/^Collapse$/),
  'show all pairs': press(/^Show all \d+ manager pairs$/),
  'open another view': async (tab) => press(tab.router.state.location.pathname === '/campaigns' ? /^Form 4 clusters$/ : /^13D campaigns$/)(),
  'try again': press(/^Try again$/),
  // At sequence 1, which must not count for a later one.
  'confirm B': check,
};

const PLACES: Record<string, string> = {
  'the overview': '/',
  'a filing': `/?selected=${encodeURIComponent(PAYLOADS[B]!.overview.items[0]!.id)}`,
  'the campaigns': '/campaigns',
  'the campaigns of an issuer': `/campaigns?issuer=%22${ISSUER}%22`,
  ...Object.fromEntries(['diff', 'evidence', 'filings', 'exhibits'].map((tab) => [`a campaign (${tab})`, `/campaigns?campaign=${CAMPAIGN}&tab=${tab}`])),
  'the clusters': '/clusters',
  'a cluster': `/clusters?cluster=${ISSUER}:14d:2026-12-18`,
  'the overlap': '/overlap',
  'a pair': `/overlap?edge=${PAIR}`,
  'a manager': `/overlap?manager=%220009991001%22`,
};
/** What the reader did while B was current, so that the browser has more of it than the page shows. */
const BEFORE = [[], ['confirm B'], ['close the drawer'], ['filter'], ['expand the holdings', 'collapse the holdings']];
const AFTER = [
  ['back', 'forward', 'filter'],
  ['open a filing', 'open the preview', 'open the filings', 'open another view'],
  ['expand the holdings', 'show all pairs', 'try again'],
];

/** How the server answers about B once A has taken its place. */
const LOOKUPS: Record<string, (server: ReturnType<typeof fakeServer>) => void> = {
  'stays open': (server) => { server.intercept = (url) => (isLookup(url) ? new Promise(() => {}) : undefined); },
  'fails': (server) => { server.intercept = (url) => (isLookup(url) ? json({ error: 'internal_error' }, 500) : undefined); },
  'says that it is gone': () => {},
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a withdrawn snapshot', () => {
  async function run(place: string, before: string[], after: string[], arrange: (server: ReturnType<typeof fakeServer>) => void, payloads = PAYLOADS) {
    const server = fakeServer(payloads);
    const tab = await open(place);
    const { seen, look, stop } = watch(tab);
    try {
      expect(text()).toMatch(FILINGS);
      for (const step of before) {
        if (await ACTIONS[step]!(tab) === false) return;
        await settle();
      }
      server.publish(false);
      arrange(server);
      await check();
      expect(sequence(tab)).toBe(2);
      await staysClosed(tab, after, { place, before, seen }, look);
    } finally {
      stop();
      tab.unmount();
    }
  }
  async function staysClosed(tab: Tab, after: string[], run: { place: string; before: string[]; seen: string[] }, look: () => void) {
    const done: string[] = [];
    for (const step of ['nothing', ...after]) {
      // Skips what is not possible now.
      if (step !== 'nothing' && await ACTIONS[step]!(tab) === false) continue;
      await settle();
      look();
      done.push(step);
      expect({ ...run, done, closed: card() !== null }).toEqual({ ...run, done, seen: [], closed: true });
    }
  }
  /** Every action, in three orders that start differently. */
  async function everyAction(place: string, before: string[], arrange: Parameters<typeof run>[3], payloads?: typeof PAYLOADS) {
    for (const start of AFTER.keys()) await run(place, before, [...AFTER.slice(start), ...AFTER.slice(0, start)].flat(), arrange, payloads);
  }

  describe.each([[true], [false]])('when the status answers for it too: %s', (tellsBoth) => {
    // A status that answers both questions needs no lookup, so then there is only one case.
    it.each(Object.keys(LOOKUPS).filter((lookup) => !tellsBoth || lookup === 'fails'))('is in no view and no drawer, whatever the reader does (the lookup by ID %s)', async (lookup) => {
      for (const place of Object.values(PLACES)) {
        for (const before of BEFORE) {
          await everyAction(place, before, (server) => {
            server.tellsBoth = tellsBoth;
            LOOKUPS[lookup]!(server);
          });
        }
      }
    }, 120_000);
  });

  /** Holds back the answer that the server gives now. The function it returns delivers it, in a timer of its own. */
  function hold(answer: Response) {
    let deliver!: () => void;
    const held = new Promise<Response>((resolve) => { deliver = () => realTimeout(() => resolve(answer), 0); });
    return { held, deliver };
  }
  const saysOfB = (tab: Tab) => tab.queryClient.getQueryData<{ kind: string }>(['release', 'pinned', B])?.kind;
  const failing = () => json({ error: 'internal_error' }, 500);

  /** Answers that arrive in another order than the server gave them. Each returns once the last of them is in the cache. */
  const ORDERS: Record<string, (place: string) => Promise<Tab>> = {
    'a lookup from before the status that refuses it': async (place) => {
      const server = fakeServer();
      const tab = await open(place);
      server.publish(true);
      await check();
      const lookup = hold(await server.answer(new URL(`http://localhost/api/releases/by-id/${B}`)));
      server.intercept = (url) => (isStatus(url) ? failing() : isLookup(url) ? lookup.held : undefined);
      await check();
      expect(card()).toBeNull();
      server.readable = [A];
      const status = hold(await server.answer(new URL(`http://localhost/api/health?shown=${B}`)));
      server.intercept = (url) => (isStatus(url) ? status.held : isLookup(url) ? lookup.held : undefined);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        // The next one comes in before the page is drawn again.
        status.deliver();
        await until(() => saysOfB(tab) === 'not_found');
        lookup.deliver();
        await until(() => saysOfB(tab) === 'ok');
      });
      return tab;
    },
    'a status from before the lookup that refuses it': async (place) => {
      const server = fakeServer();
      const tab = await open(place);
      server.intercept = (url) => (isStatus(url) ? failing() : undefined);
      await check();
      server.publish(true);
      const status = hold(await server.answer(new URL(`http://localhost/api/health?shown=${B}`)));
      server.readable = [A];
      const lookup = hold(await server.answer(new URL(`http://localhost/api/releases/by-id/${B}`)));
      server.intercept = (url) => (isStatus(url) ? status.held : isLookup(url) ? lookup.held : undefined);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        lookup.deliver();
        await until(() => saysOfB(tab) === 'not_found');
        status.deliver();
        await until(() => sequence(tab) === 2);
      });
      return tab;
    },
    'a status that refuses it, with an older release in its other half': async (place) => {
      const server = fakeServer();
      const tab = await open(place);
      server.publish(true);
      await check();
      const older = await (await server.answer(new URL('http://localhost/api/health'))).json() as object;
      Object.assign(server, { current: B, sequence: 3, readable: [B] });
      await check();
      expect({ sequence: sequence(tab), card: card() }).toEqual({ sequence: 3, card: null });
      server.readable = [];
      const status = hold(json({ ...older, shown: null }));
      server.intercept = (url) => (isStatus(url) ? status.held : isLookup(url) ? failing() : undefined);
      let answered = false;
      void status.held.then(() => { answered = true; });
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        status.deliver();
        await until(() => answered);
      });
      return tab;
    },
    'a status that names an older release than its other half': async (place) => {
      const server = fakeServer();
      server.readable = [B, A];
      const older = await (await server.answer(new URL('http://localhost/api/health'))).json() as object;
      let deliver!: (answer: Response) => void;
      const first = new Promise<Response>((resolve) => { deliver = resolve; });
      server.intercept = (url) => (isStatus(url) ? first : undefined);
      const at = (id: string) => `${place}${place.includes('?') ? '&' : '?'}releaseId=${id}`;
      const tab = await open(at(A));
      server.publish(true);
      await act(async () => tab.router.history.push(at(B)));
      await settle();
      expect({ sequence: sequence(tab), card: card() }).toEqual({ sequence: 2, card: null });
      Object.assign(server, { sequence: 3, readable: [A] });
      const other = await (await server.answer(new URL(`http://localhost/api/releases/by-id/${A}`))).json() as object;
      server.intercept = (url) => (isRows(url) ? undefined : failing());
      await act(async () => {
        deliver(json({ ...older, shown: other }));
        await until(() => tab.queryClient.getQueryState(['release', 'current'])?.fetchStatus === 'idle');
      });
      return tab;
    },
    ...Object.fromEntries([409, 503].flatMap((refusal) => ['a', 'the first'].map((which) => [
      `${which} status from before the rows that answer ${refusal}`,
      async (place: string) => {
        const server = fakeServer();
        let tab: Tab | undefined;
        if (which === 'a') {
          tab = await open(place);
          server.sequence = 2;
        }
        const { sequence: before } = server;
        const status = hold(await server.answer(new URL(`http://localhost/api/health?shown=${B}`)));
        server.intercept = (url) => (isStatus(url) ? status.held : isLookup(url) ? failing() : undefined);
        if (tab) await act(async () => { window.dispatchEvent(new Event('focus')); });
        const { queryClient } = tab ??= await open(place);
        expect(text()).toMatch(FILINGS);
        server.publish(false);
        server.sequence = 3;
        server.intercept = (url) => (!isRows(url) ? failing() : refusal === 503 ? json({ error: 'no_release_published', message: '' }, 503) : undefined);
        const refused = () => queryClient.getQueryCache().getAll().some(({ state }) => /^(evicted|no_release)$/.test((state.data as { kind?: string } | undefined)?.kind ?? ''));
        await act(async () => {
          void queryClient.refetchQueries({ predicate: ({ queryKey }) => queryKey[0] !== 'release', type: 'active' });
          await until(refused);
          status.deliver();
          await until(() => sequence(tab!) === before);
        });
        return tab;
      },
    ] as const))),
  };
  it.each(Object.keys(ORDERS))('stays closed after %s', async (order) => {
    for (const place of Object.values(PLACES)) {
      for (const start of AFTER.keys()) {
        const tab = await ORDERS[order]!(place);
        await settle();
        const notes = watch(tab, () => true);
        try {
          await staysClosed(tab, [...AFTER.slice(start), ...AFTER.slice(0, start)].flat(), { place, before: [order], seen: notes.seen }, notes.look);
        } finally {
          notes.stop();
          tab.unmount();
        }
      }
    }
  }, 120_000);

  it.each(Object.keys(LOOKUPS))('shows no more of a long list of pairs (the lookup by ID %s)', async (lookup) => {
    await everyAction('/overlap', [], (server) => {
      server.tellsBoth = false;
      LOOKUPS[lookup]!(server);
    }, { ...PAYLOADS, [B]: withManyPairs() });
  }, 60_000);

  it.each(Object.keys(LOOKUPS).flatMap((lookup) => Object.keys(PLACES).map((place) => [lookup, place] as const)))(
    'does not show a first answer that came in just before (the lookup by ID %s, %s)',
    async (lookup, place) => {
      for (const statusFirst of [false, true]) {
        const server = fakeServer();
        server.tellsBoth = false;
        const held = new Map<string, () => void>();
        const hold = (url: URL) => {
          const answer = server.answer(url);
          return new Promise<Response>((resolve) => { held.set(url.href, () => resolve(answer)); });
        };
        // The tab has been told that B is current, and waits for the rows.
        server.intercept = (url) => (isRows(url) ? hold(url) : undefined);
        const tab = await open(PLACES[place]!);
        const { seen, look, stop } = watch(tab);
        const rows = [...held.values()];
        held.clear();
        server.publish(false);
        LOOKUPS[lookup]!(server);
        const { intercept } = server;
        server.intercept = (url) => (isStatus(url) || isRows(url) ? hold(url) : intercept(url));
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        const status = [...held.values()];
        const cached = () => tab.queryClient.getQueryCache().getAll().some(({ state }) => (state.data as { envelope?: unknown } | undefined)?.envelope !== undefined);
        await act(async () => {
          // One right after the other: the first is in the cache, and nothing has been drawn since.
          if (statusFirst) status.forEach((answer) => answer());
          else {
            rows.forEach((answer) => answer());
            await until(cached);
            status.forEach((answer) => answer());
          }
          await until(() => sequence(tab) === 2);
          if (statusFirst) rows.forEach((answer) => answer());
        });
        await settle();
        look();
        stop();
        expect({ sequence: sequence(tab), seen }).toEqual({ sequence: 2, seen: [] });
        tab.unmount();
      }
    },
  );
});

it.each(Object.entries(PLACES))('stays as it is while the server cannot be reached at all: %s', async (_name, place) => {
  const server = fakeServer();
  const tab = await open(place);
  const page = text();
  server.publish(false);
  server.intercept = () => Promise.reject(new TypeError('Failed to fetch'));
  await check();
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(card()).toBeNull();
  // Only the label of the snapshot may change: it says that the status could not be read.
  const rest = (value: string) => value.replace(/SEC EDGAR snapshot.*?Check for a new snapshot|Snapshot status unavailable/g, '');
  expect(rest(text())).toBe(rest(page));
  tab.unmount();
});

describe('an ordinary publication, with the snapshot on screen still readable', () => {
  const element = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
  const type = (value: string) => {
    const input = element<HTMLInputElement>('.main input[type="search"]');
    input.focus();
    fireEvent.change(input, { target: { value } });
    return input;
  };
  /** Runs `during` and says whether the card was there at any time. */
  async function cardShown(during: () => Promise<void>) {
    let shown = false;
    const observer = new MutationObserver(() => { shown ||= card() !== null; });
    observer.observe(document, { subtree: true, childList: true });
    await during();
    observer.disconnect();
    return shown;
  }

  it.each(Object.entries(PLACES))('changes nothing on screen but the offer, with one request: %s', async (_name, place) => {
    const server = fakeServer();
    const tab = await open(place);
    const expanded = await ACTIONS['expand the holdings']!(tab) !== false;
    await settle();
    const drawer = element('dialog');
    const focused = drawer ? drawer.querySelector<HTMLElement>('.detail-sheet__close')! : type('fixt');
    focused.focus();
    server.publish(true);
    const asked = server.calls.length;
    vi.mocked(window.scrollTo).mockClear();
    expect(await cardShown(check)).toBe(false);
    expect(server.calls.slice(asked).map(({ pathname, search }) => pathname + search)).toEqual([`/api/health?shown=${B}`]);
    expect(element('[data-testid="snapshot-prompt"]').getAttribute('data-latest')).toBe(A);
    // The very same elements, so whatever was typed, opened or scrolled is still there.
    expect(document.activeElement).toBe(focused);
    expect(element('dialog')).toBe(drawer);
    if (!drawer) expect((focused as HTMLInputElement).value).toBe('fixt');
    if (expanded) expect([...document.querySelectorAll('button')].some(({ textContent }) => textContent === 'Collapse')).toBe(true);
    expect(window.scrollTo).not.toHaveBeenCalled();
    // Nor at the next checks.
    expect(await cardShown(async () => { await act(async () => { await vi.advanceTimersByTimeAsync(61_000); }); })).toBe(false);
    expect(server.calls.slice(asked).filter((url) => !isRows(url)).map(({ pathname }) => pathname)).toEqual(['/api/health', '/api/health', '/api/health']);
    tab.unmount();
  });

  it.each(Object.entries(PLACES))('brings the same view back when only the lookup by ID can confirm it: %s', async (_name, place) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(4000);
    const server = fakeServer();
    server.tellsBoth = false;
    const tab = await open(place);
    const page = text();
    const drawer = element('dialog');
    const control = () => [document.activeElement!.tagName, document.activeElement!.getAttribute('aria-label'), document.activeElement!.textContent];
    if (drawer) {
      drawer.querySelector<HTMLElement>('.detail-sheet__content button, .detail-sheet__content a')?.focus();
      element('.detail-sheet__scroll').scrollTop = 300;
    } else type('fixt');
    const [focused, href] = [control(), tab.router.state.location.href];
    let answer!: () => void;
    server.intercept = (url) => (isLookup(url) ? new Promise((resolve) => { answer = () => resolve(server.answer(url)); }) : undefined);
    server.publish(true);
    const asked = server.calls.length;
    await check();
    expect(card()!.textContent).toBe('Checking whether this version is still available');
    expect(text()).not.toMatch(FILINGS);
    // The page is as long as before, so that the browser does not scroll.
    expect(element<HTMLElement>('#main').style.minHeight).toBe('4000px');
    server.intercept = () => undefined;
    await act(async () => answer());
    await settle();
    expect(card()).toBeNull();
    expect(element<HTMLElement>('#main').style.minHeight).toBe('');
    // The rows come from memory. Only a search that was still waiting is a new one.
    expect(server.calls.slice(asked).filter(isRows).map(({ searchParams }) => searchParams.get('q'))).toEqual(drawer ? [] : ['fixt']);
    if (drawer) {
      expect(tab.router.state.location.href).toBe(href);
      expect(element('dialog').getAttribute('data-testid')).toBe(drawer.getAttribute('data-testid'));
      expect(element('.detail-sheet__scroll').scrollTop).toBe(300);
      expect(text()).toContain(page.slice(page.indexOf('Source:')).slice(20, 200));
    } else expect(element<HTMLInputElement>('.main input[type="search"]').value).toBe('fixt');
    expect(control()).toEqual(focused);
    tab.unmount();
  });

  it('says so when the check does not work, and offers another try or the latest data', async () => {
    const server = fakeServer();
    server.tellsBoth = false;
    const tab = await open('/');
    LOOKUPS['fails']!(server);
    server.publish(true);
    await check();
    expect(card()!.textContent).toBe('Checking whether this version is still available'
      + 'The check did not work. This page tries again every 30 seconds.Try again Load latest data');
    // By itself, and on request.
    const asked = server.calls.filter(isLookup).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(server.calls.filter(isLookup).length).toBe(asked + 1);
    server.intercept = () => undefined;
    await ACTIONS['try again']!(tab);
    await settle();
    expect(card()).toBeNull();
    expect(text()).toMatch(FILINGS);
    tab.unmount();
  });
});
