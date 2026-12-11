import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  type RouterHistory,
} from '@tanstack/react-router';
import { createContext, useContext, useMemo, useState, type ReactElement } from 'react';
import { snapshotMetadata, type FilingCoverage, type SnapshotSourceMode } from '../shared/contracts.ts';
import { fetchCurrentRelease, fetchRelease } from './api/client.ts';
import type { DemoModeInfo } from './demo/bootstrap.ts';
import { formatDateTime, formatFiledDate, shortReleaseId } from './format.ts';
import { PinnedReleaseContext, validateWorkspaceSearch, type WorkspaceSearch } from './state.ts';
import { CampaignsWorkspace } from './campaigns.tsx';
import { ClustersWorkspace } from './clusters.tsx';
import { OverlapView } from './overlap.tsx';
import { Workspace } from './workspace.tsx';

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const NAV: { to: '/' | '/campaigns' | '/clusters' | '/overlap'; label: string }[] = [
  { to: '/', label: 'Overview' },
  { to: '/campaigns', label: '13D Campaigns' },
  { to: '/clusters', label: 'Form 4 Clusters' },
  { to: '/overlap', label: '13F Overlap' },
];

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

function SnapshotStatusPill({ releaseId }: { releaseId: string | undefined }): ReactElement {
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
    return <div className="snapshot-pill" role="status" data-testid="snapshot-pill">{label}</div>;
  }

  const { sourceMode, filingCoverage } = snapshotMetadata(release.manifest);
  const dates = FILING_LABELS.flatMap(([pillar, label]) => {
    const range = filingCoverage?.[pillar];
    return range ? [{ label, ...range }] : [];
  });
  return (
    <div
      className={`snapshot-pill snapshot-pill--${sourceMode}`}
      role="status"
      data-testid="snapshot-pill"
      title={`Release ${release.releaseId}`}
    >
      <div className="snapshot-pill__meta">
        <strong>{SOURCE_LABELS[sourceMode]}</strong>
        <span className="tabular">
          Built <time dateTime={release.builtAt}>{formatDateTime(release.builtAt)}</time> · {shortReleaseId(release.releaseId)}
        </span>
      </div>
      {sourceMode === 'sample_fixtures' && <span>Includes simulated filings and thesis summaries</span>}
      <div className="snapshot-pill__coverage">
        {dates.length > 0 ? (
          <>
            <span>Latest filings</span>
            {dates.map(({ label, earliest, latest }) => (
              <span key={label} title={`${label} filing dates: ${formatFiledDate(earliest)} to ${formatFiledDate(latest)}`}>
                {label} <time dateTime={latest}>{formatFiledDate(latest)}</time>
              </span>
            ))}
          </>
        ) : filingCoverage ? 'No filing dates in this snapshot' : 'Filing dates unavailable'}
      </div>
    </div>
  );
}

/** Non-null only in the static GitHub Pages demo build. */
export const DemoModeContext = createContext<DemoModeInfo | null>(null);

const LOCAL_DEV_URL = 'https://github.com/Diegod96/activist-radar#local-development';

function DemoBanner({ demoMode }: { demoMode: DemoModeInfo }): ReactElement {
  const { overlap, campaign, cluster } = demoMode.tour;
  return (
    <section className="demo-banner" aria-label="Interactive demo tour" data-testid="demo-banner">
      <p className="demo-banner__meta">
        <span className="demo-banner__pill">Interactive Demo</span>
        <span>
          Read-only demo ·{' '}
          <a href={LOCAL_DEV_URL} target="_blank" rel="noopener noreferrer">
            Run locally for live EDGAR ingest
          </a>
        </span>
      </p>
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
              Explore 13F Overlap Graph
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
    </section>
  );
}

function Layout(): ReactElement {
  const demoMode = useContext(DemoModeContext);
  const { releaseId } = rootRoute.useSearch();
  const [capturedReleaseId, setCapturedReleaseId] = useState<string | null>(null);
  const pinned = useMemo(() => ({ capturedReleaseId, setCapturedReleaseId }), [capturedReleaseId]);
  return (
    <PinnedReleaseContext.Provider value={pinned}>
      <div className="shell">
        <header className="masthead">
          <div className="masthead__brand">
            <span className="brand">ActivistRadar</span>
            <span className="disclaimer">Educational filing analytics — not investment advice</span>
          </div>
          <SnapshotStatusPill releaseId={releaseId ?? capturedReleaseId ?? undefined} />
        </header>
        {demoMode && <DemoBanner demoMode={demoMode} />}
        <nav className="tabs" aria-label="Workspace sections">
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              search={(prev: WorkspaceSearch) => ({ q: prev.q, status: prev.status, releaseId: prev.releaseId })}
              className="tabs__link"
              activeProps={{ className: 'tabs__link tabs__link--active', 'aria-current': 'page' }}
              activeOptions={{ exact: true, includeSearch: false }}
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <main className="main">
          <Outlet />
        </main>
      </div>
    </PinnedReleaseContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Router & providers
// ---------------------------------------------------------------------------

const rootRoute = createRootRoute({ validateSearch: validateWorkspaceSearch, component: Layout });
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => <Workspace scope={null} /> }),
  createRoute({ getParentRoute: () => rootRoute, path: '/campaigns', component: CampaignsWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/clusters', component: ClustersWorkspace }),
  createRoute({ getParentRoute: () => rootRoute, path: '/overlap', component: OverlapView }),
]);

export function createAppRouter(options: { history?: RouterHistory } = {}) {
  return createRouter({ routeTree, history: options.history });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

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
