import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  defaultParseSearch,
  Link,
  Outlet,
  RouterProvider,
  useLocation,
  useNavigate,
  useRouter,
  type RouterHistory,
} from '@tanstack/react-router';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { FilingCoverage, SnapshotSourceMode } from '../shared/contracts.ts';
import type { ReleaseStatus } from './api/client.ts';
import type { DemoModeInfo } from './demo/bootstrap.ts';
import { Icon, RadarMark } from './icons.tsx';
import { NO_FILINGS } from './filters.tsx';
import { formatDateTime, formatFiledDate } from './format.ts';
import { ClosedSnapshot, moveFocus, readPlace, SnapshotPrompt, useSnapshot, type SnapshotHintSource, type ViewLoader } from './snapshot.tsx';
import { PinnedReleaseContext, SnapshotSourceContext, validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';
import { CampaignsWorkspace, loadCampaigns } from './campaigns.tsx';
import { ClustersWorkspace, loadClusters } from './clusters.tsx';
import { loadOverlap, OverlapView } from './overlap.tsx';
import { loadOverview, Workspace } from './workspace.tsx';

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const NAV = [
  { to: '/', label: 'Overview', short: 'Overview', icon: 'overview' },
  { to: '/campaigns', label: '13D campaigns', short: '13D', icon: 'campaign' },
  { to: '/clusters', label: 'Form 4 clusters', short: 'Form 4', icon: 'cluster' },
  { to: '/overlap', label: '13F overlap', short: '13F', icon: 'overlap' },
] as const;

const PAGE_TITLES: Record<string, string> = { '/': 'Filing overview', '/campaigns': '13D campaigns', '/clusters': 'Form 4 clusters', '/overlap': '13F overlap' };

const SOURCE_LABELS: Record<SnapshotSourceMode, string> = {
  sample_fixtures: 'Sample data',
  edgar_release: 'SEC EDGAR snapshot',
  unknown: 'Snapshot source unknown',
};

const FILING_LABELS: [keyof FilingCoverage, string][] = [
  ['schedule13d', '13D'],
  ['form4', 'Form 4'],
  ['form13f', '13F'],
];

function snapshotStatus(
  releaseId: string | undefined,
  { current, pinned, release: currentRelease, differs: showPinned, closed }: ReturnType<typeof useSnapshot>,
  known: ReleaseStatus | undefined,
) {
  if (closed && closed !== 'checking') return { label: closed === 'no_release' ? NO_FILINGS : 'Snapshot unavailable' };
  // Details of a release never change, so keep the ones on screen while its own status loads.
  const pinnedRelease = pinned.data?.kind === 'ok' ? pinned.data.release
    : pinned.isPending && known?.releaseId === releaseId ? known : undefined;
  // The workspace captures the release from its data response. The current metadata request
  // may resolve before that response or during a publish, so it cannot label unpinned results.
  const release = releaseId === undefined || closed ? undefined : showPinned ? pinnedRelease : currentRelease;
  if (!release) {
    let label = 'Checking snapshot…';
    if (showPinned && pinned.data?.kind === 'not_found') label = 'Snapshot details unavailable';
    else if (showPinned ? pinned.isError : current.isError) label = 'Snapshot status unavailable';
    else if (!showPinned && current.data?.kind === 'no_release') label = NO_FILINGS;
    return { label };
  }
  const { sourceMode, filingCoverage } = release;
  return { label: SOURCE_LABELS[sourceMode], sourceMode, filingCoverage, release };
}

function Disclosure({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    // Blur can precede link activation or leave focus on the body during text selection.
    const dismissOutside = (event: UIEvent) => {
      const details = ref.current;
      // Pointer dismissal depends on where the press began, even when a drag ends outside.
      // Keep click-only activation for keyboards and assistive technology.
      if (event.type === 'click' && event.detail > 0) return;
      if (event.type === 'focusin' && event.target === document.body) return;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      const details = ref.current;
      if (event.key !== 'Escape' || !details?.open || event.defaultPrevented) return;
      details.open = false;
      details.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, []);

  return (
    <details
      ref={ref}
      className="disclosure"
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('a[href]')) event.currentTarget.open = false;
      }}
    >
      <summary>{summary}<Icon name="down" size={15} /></summary>
      <div className="disclosure__panel">{children}</div>
    </details>
  );
}

function SnapshotStatusPill({ status, onCheck }: { status: ReturnType<typeof snapshotStatus>; onCheck?: () => void }) {
  const { label, release, sourceMode, filingCoverage } = status;
  const dates = FILING_LABELS.flatMap(([pillar, label]) => {
    const range = filingCoverage?.[pillar];
    return range ? [{ label, ...range }] : [];
  });
  return (
    <div className={`snapshot-pill snapshot-pill--${sourceMode ?? 'unknown'}`} role="status" data-testid="snapshot-pill">
      {release ? (
        <Disclosure summary={<strong>{label}</strong>}>
          {sourceMode === 'sample_fixtures' && <p>Includes simulated filings and thesis summaries</p>}
          <p>Built <time dateTime={release.builtAt}>{formatDateTime(release.builtAt)}</time></p>
          <p>{release.releaseId}</p>
          <strong>Latest filings</strong>
          {dates.length > 0 ? dates.map(({ label, earliest, latest }) => (
            <div key={label} className="coverage-date" title={`First filing ${formatFiledDate(earliest)}`}>
              {label} <time dateTime={latest}>{formatFiledDate(latest)}</time>
            </div>
          )) : <p>{filingCoverage ? 'No filing dates in this snapshot' : 'Filing dates unavailable'}</p>}
          {onCheck && <button type="button" className="link-button" onClick={onCheck}>Check for a new snapshot</button>}
        </Disclosure>
      ) : label}
    </div>
  );
}

/** Non-null only in the static demo build. */
const DemoModeContext = createContext<DemoModeInfo | null>(null);

const SnapshotHintsContext = createContext<SnapshotHintSource | null>(null);

const LOCAL_DEV_URL = 'https://github.com/Diegod96/activist-radar#local-development';

function DemoBanner({ demoMode }: { demoMode: DemoModeInfo }): ReactElement {
  const { overlap, campaign, cluster } = demoMode.tour;
  return (
    <section className="demo-banner" aria-label="Interactive demo tour" data-testid="demo-banner">
      <div className="demo-banner__meta">
        <strong>Read-only demo</strong>
        {demoMode.sourceMode === 'sample_fixtures' && <small>Simulated filings and theses</small>}
        <span>{demoMode.sourceMode === 'sample_fixtures' ? 'Includes simulated filings and thesis summaries' : 'Interactive Demo'}</span>
      </div>
      <Disclosure summary={<><Icon name="tour" size={16} /> Guided tour</>}>
        {/* Only the target search fields: stale filters from other views can't hide the drawer. */}
        {(overlap || campaign || cluster) && (
          <div className="demo-banner__chips" role="group" aria-label="Guided demo tour">
            {overlap && (
              <Link
                to="/overlap"
                search={{ quarter: overlap.quarter, edge: overlap.edgeId }}
                className="demo-banner__chip"
                title={overlap.label}
                data-testid="tour-chip-overlap"
              >
                Audit a 13F pair
              </Link>
            )}
            {campaign && (
              <Link
                to="/campaigns"
                search={{ campaign: campaign.campaignKey }}
                className="demo-banner__chip"
                title={campaign.label}
                data-testid="tour-chip-campaign"
              >
                Inspect 13D thesis changes
              </Link>
            )}
            {cluster && (
              <Link
                to="/clusters"
                search={{ window: cluster.window, cluster: cluster.clusterId }}
                className="demo-banner__chip"
                title={cluster.label}
                data-testid="tour-chip-cluster"
              >
                Audit Form 4 cluster
              </Link>
            )}
          </div>
        )}
        <a className="local-link" href={LOCAL_DEV_URL} target="_blank" rel="noopener noreferrer">
          Run locally for live EDGAR ingest
        </a>
      </Disclosure>
    </section>
  );
}

function supportsStatus(path: string): boolean {
  return path === '/' || path === '/clusters' || path === '/clusters/';
}

const VIEW_LOADERS: Record<string, ViewLoader> = {
  '/': loadOverview,
  '/campaigns': loadCampaigns,
  '/clusters': loadClusters,
  '/overlap': loadOverlap,
};

const viewPath = (pathname: string) => pathname.replace(/(.)\/$/, '$1');

/** Identifies what the views show. The router's own `href` changes a moment before their search does. */
const viewKey = (pathname: string, search: WorkspaceSearch) => JSON.stringify([viewPath(pathname), validateWorkspaceSearch({ ...search })]);

function Layout(): ReactElement {
  const from = useLocation({ select: (location) => location.pathname });
  useEffect(() => {
    document.title = `${PAGE_TITLES[viewPath(from)] ?? 'Page not found'}, ActivistRadar`;
  }, [from]);
  const demoMode = useContext(DemoModeContext);
  const search = rootRoute.useSearch();
  const router = useRouter();
  const navigate = useNavigate();
  const [captured, setCapturedReleaseId] = useState<string | null>(null);
  const latestQuarter = useRef<string>(undefined);
  const view = viewKey(from, search);
  /** A loaded snapshot shows in the render where its URL lands, never with the old selections. */
  const [swap, setSwap] = useState<{ releaseId: string; to: string; keep: () => boolean } | null>(null);
  // During the render, because the views below read the rows in this same one. A second call does nothing.
  const landed = swap !== null && view === swap.to && swap.keep() ? swap.releaseId : null;
  // The rows belong to the one navigation that was started for them. Any other one drops them, wherever it goes: a later
  // Back can reach the same address.
  useEffect(() => router.history.subscribe(({ location, action }) => {
    const to = viewKey(location.pathname, defaultParseSearch(location.search));
    setSwap((value) => (value && action.type === 'REPLACE' && value.to === to ? value : null));
  }), [router]);
  useEffect(() => {
    if (swap === null || view !== swap.to) return;
    setSwap(null);
    if (landed === null) return;
    setCapturedReleaseId(landed);
    // The drawer that had focus can go away with its selection.
    if (document.activeElement === document.body) moveFocus();
  }, [swap, view, landed]);
  const shown = search.releaseId ?? landed ?? captured ?? undefined;
  const snapshot = useSnapshot(shown, useContext(SnapshotHintsContext), {
    key: view,
    load: async (releaseId, read) => await VIEW_LOADERS[viewPath(from)]?.(search, releaseId, read, latestQuarter.current) ?? search,
    swap: (releaseId, next, keep) => {
      const latest = router.latestLocation;
      if (viewKey(latest.pathname, latest.search) !== view) return false;
      const to = viewKey(from, { ...next, releaseId: undefined });
      if (to === view) {
        if (!keep()) return false;
        setCapturedReleaseId(releaseId);
        return true;
      }
      setSwap({ releaseId, to, keep });
      void navigate({ to: '.', search: { ...next, releaseId: undefined }, replace: true, resetScroll: false });
      return true;
    },
  });
  const { closed, withheld, latest, check } = snapshot;
  const focused = document.activeElement;
  const place = useRef<ReturnType<typeof readPlace> & { page: string }>(null);
  const page = `${from} ${shown}`;
  // Now, because the card is about to replace the views.
  if (closed === 'checking') place.current ??= { ...readPlace(), page };
  useLayoutEffect(() => {
    const left = !closed && place.current?.page === page ? place.current : null;
    if (closed !== 'checking') place.current = null;
    const drawer = document.querySelector('.detail-sheet__scroll');
    if (left && drawer) drawer.scrollTop = left.drawerTop;
    // Closing or opening the views removed the control that had focus. Leave focus alone anywhere else.
    if (focused?.isConnected !== false) return;
    if (left) document.querySelector<HTMLElement>(left.focus)?.focus({ preventScroll: true });
    if (document.activeElement === document.body) moveFocus();
  }, [closed]);
  useEffect(() => {
    // The same for a link or button that goes away with the address it changes.
    let pressed: Element | null = null;
    const stop = [
      router.subscribe('onBeforeNavigate', () => { pressed = document.activeElement; }),
      router.subscribe('onRendered', () => {
        if (pressed?.isConnected === false && document.activeElement === document.body) moveFocus();
      }),
    ];
    return () => stop.forEach((unsubscribe) => unsubscribe());
  }, [router]);
  const known = useRef<ReleaseStatus>(undefined);
  const status = snapshotStatus(shown, snapshot, known.current);
  known.current = status.release ?? known.current;
  const sourceMode = demoMode?.sourceMode ?? status.sourceMode;
  const filingCoverage = status.filingCoverage ?? null;
  const pinned = useMemo(
    () => ({ setCapturedReleaseId, latest, withheld, sourceMode, filingCoverage, latestQuarter }),
    [latest, withheld, sourceMode, filingCoverage],
  );
  return (
    <PinnedReleaseContext.Provider value={pinned}>
      <SnapshotSourceContext.Provider value={status.label}>
        <a className="skip-link" href="#main" onClick={(event) => {
          // Fragment navigation would replace the demo's hash route.
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}>Skip to results</a>
        <header className="masthead">
          <div className="masthead__inner">
            <span className="brand"><RadarMark />ActivistRadar</span>
            <nav className="tabs" aria-label="Workspace sections">
              {NAV.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  search={(prev: WorkspaceSearch) => ({
                    q: prev.q,
                    status: supportsStatus(from) && supportsStatus(item.to) ? prev.status : undefined,
                    releaseId: prev.releaseId,
                  })}
                  aria-label={item.label}
                  className="tabs__link"
                  activeProps={{ className: 'tabs__link tabs__link--active', 'aria-current': 'page' }}
                  activeOptions={{ exact: true, includeSearch: false }}
                >
                  <Icon name={item.icon} />
                  <span className="tabs__full">{item.label}</span>
                  <span className="tabs__short" aria-hidden="true">{item.short}</span>
                </Link>
              ))}
            </nav>
            <SnapshotStatusPill status={status} onCheck={demoMode ? undefined : () => void check()} />
          </div>
        </header>
        {demoMode && <DemoBanner demoMode={demoMode} />}
        <main id="main" className="main" tabIndex={-1} style={{ minHeight: closed === 'checking' ? place.current?.height : undefined }}>
          {closed ? (
            <ClosedSnapshot reason={closed} latest={latest} failed={snapshot.pinned.isError} onCheck={() => void check()} />
          ) : (
            <Outlet />
          )}
        </main>
        <footer className="disclaimer">Educational filing analytics only. This is not investment advice.</footer>
        {/* Last, so that its bar sticks to the bottom and the page ends with room for it. */}
        {!closed && <SnapshotPrompt />}
      </SnapshotSourceContext.Provider>
    </PinnedReleaseContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Router & providers
// ---------------------------------------------------------------------------

function UnknownPage(): ReactElement {
  return (
    <section className="page-heading">
      <h1>Page not found</h1>
      <p>This address does not lead anywhere. <Link to="/">Go to the overview</Link></p>
    </section>
  );
}

const rootRoute = createRootRoute({ validateSearch: validateWorkspaceSearch, component: Layout, notFoundComponent: UnknownPage });
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Workspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/campaigns', component: CampaignsWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/clusters', component: ClustersWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/overlap', component: OverlapView }),
]);

export function createAppRouter(options: { history?: RouterHistory } = {}) {
  // Back and Forward keep the reader's place, also when they close a panel.
  return createRouter({ routeTree, history: options.history, scrollRestoration: true });
}

type AppRouter = ReturnType<typeof createAppRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: AppRouter;
  }
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 15_000 } },
  });
}

export function App({
  router,
  queryClient,
  demoMode = null,
  hints = null,
}: {
  router: AppRouter;
  queryClient: QueryClient;
  demoMode?: DemoModeInfo | null;
  /** Omitted until a push source exists: the page then polls. */
  hints?: SnapshotHintSource | null;
}) {
  return (
    <DemoModeContext.Provider value={demoMode}>
      <SnapshotHintsContext.Provider value={hints}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </SnapshotHintsContext.Provider>
    </DemoModeContext.Provider>
  );
}
