import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useLocation,
  type RouterHistory,
} from '@tanstack/react-router';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { FilingCoverage, SnapshotSourceMode } from '../shared/contracts.ts';
import { fetchCurrentRelease, fetchRelease } from './api/client.ts';
import type { DemoModeInfo } from './demo/bootstrap.ts';
import { Icon, RadarMark } from './icons.tsx';
import { formatDateTime, formatFiledDate } from './format.ts';
import { PinnedReleaseContext, SnapshotSourceContext, validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';
import { CampaignsWorkspace } from './campaigns.tsx';
import { ClustersWorkspace } from './clusters.tsx';
import { OverlapView } from './overlap.tsx';
import { Workspace } from './workspace.tsx';

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const NAV = [
  { to: '/', label: 'Overview', short: 'Overview', icon: 'overview' },
  { to: '/campaigns', label: '13D Campaigns', short: '13D', icon: 'campaign' },
  { to: '/clusters', label: 'Form 4 Clusters', short: 'Form 4', icon: 'cluster' },
  { to: '/overlap', label: '13F Overlap', short: '13F', icon: 'overlap' },
] as const;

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

function useSnapshotStatus(releaseId: string | undefined) {
  const current = useQuery({
    queryKey: ['release', 'current'],
    queryFn: ({ signal }) => fetchCurrentRelease(signal),
    refetchInterval: 30_000,
  });
  const currentRelease = current.data?.kind === 'ok' ? current.data.release : undefined;
  const showPinned = releaseId !== undefined && currentRelease?.releaseId !== releaseId;
  const pinned = useQuery({
    queryKey: ['release', 'pinned', releaseId],
    queryFn: ({ signal }) => fetchRelease(releaseId!, signal),
    enabled: showPinned,
    refetchInterval: 30_000,
  });
  // The workspace captures the release from its data response. The current metadata request
  // may resolve before that response or during a publish, so it cannot label unpinned results.
  const release = releaseId === undefined ? undefined : showPinned ? pinned.data : currentRelease;
  if (!release) {
    let label = 'Checking snapshot…';
    if (showPinned && pinned.data === null) label = 'Snapshot details unavailable';
    else if (showPinned ? pinned.isError : current.isError) label = 'Snapshot status unavailable';
    else if (!showPinned && current.data?.kind === 'no_release') label = 'No snapshot published';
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

function SnapshotStatusPill({ status }: { status: ReturnType<typeof useSnapshotStatus> }) {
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
        </Disclosure>
      ) : label}
    </div>
  );
}

/** Non-null only in the static demo build. */
const DemoModeContext = createContext<DemoModeInfo | null>(null);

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
                Inspect 13D Thesis Diff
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
                Audit Form 4 Cluster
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

function Layout(): ReactElement {
  const from = useLocation({ select: (location) => location.pathname });
  const demoMode = useContext(DemoModeContext);
  const { releaseId } = rootRoute.useSearch();
  const [capturedReleaseId, setCapturedReleaseId] = useState<string | null>(null);
  const status = useSnapshotStatus(releaseId ?? capturedReleaseId ?? undefined);
  const pinned = useMemo(() => ({
    capturedReleaseId, setCapturedReleaseId, sourceMode: demoMode?.sourceMode ?? status.sourceMode, filingCoverage: status.filingCoverage ?? null,
  }), [capturedReleaseId, status.filingCoverage, status.sourceMode, demoMode]);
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
            <SnapshotStatusPill status={status} />
          </div>
        </header>
        {demoMode && <DemoBanner demoMode={demoMode} />}
        <main id="main" className="main" tabIndex={-1}>
          <Outlet />
        </main>
        <footer className="disclaimer">Educational filing analytics only. This is not investment advice.</footer>
      </SnapshotSourceContext.Provider>
    </PinnedReleaseContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Router & providers
// ---------------------------------------------------------------------------

const rootRoute = createRootRoute({ validateSearch: validateWorkspaceSearch, component: Layout });
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Workspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/campaigns', component: CampaignsWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/clusters', component: ClustersWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/overlap', component: OverlapView }),
]);

export function createAppRouter(options: { history?: RouterHistory } = {}) {
  return createRouter({ routeTree, history: options.history });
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
}: {
  router: AppRouter;
  queryClient: QueryClient;
  demoMode?: DemoModeInfo | null;
}) {
  return (
    <DemoModeContext.Provider value={demoMode}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </DemoModeContext.Provider>
  );
}
