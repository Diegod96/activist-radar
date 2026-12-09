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
import { fetchCurrentRelease } from './api/client.ts';
import type { DemoModeInfo } from './demo/bootstrap.ts';
import { formatDateTime, formatFiledDate as formatBuiltDate, shortReleaseId } from './format.ts';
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

function SnapshotStatusPill(): ReactElement {
  const current = useQuery({
    queryKey: ['release', 'current'],
    queryFn: ({ signal }) => fetchCurrentRelease(signal),
    refetchInterval: 30_000,
  });
  let label = 'Checking snapshot…';
  let tone = 'pending';
  let title: string | undefined;
  if (current.data?.kind === 'ok') {
    const { releaseId, builtAt } = current.data.release;
    label = `Snapshot ${formatDateTime(builtAt)} · ${shortReleaseId(releaseId)}`;
    tone = 'live';
    title = `Release ${releaseId}`;
  } else if (current.data?.kind === 'no_release') {
    label = 'No snapshot published';
    tone = 'empty';
  } else if (current.isError) {
    label = 'Snapshot status unavailable';
    tone = 'empty';
  }
  return (
    <div className={`snapshot-pill snapshot-pill--${tone}`} data-testid="snapshot-pill" title={title}>
      <span className="snapshot-pill__dot" aria-hidden="true" />
      <span className="tabular">{label}</span>
    </div>
  );
}

/** Non-null only in the static GitHub Pages demo build. */
export const DemoModeContext = createContext<DemoModeInfo | null>(null);

const LOCAL_DEV_URL = 'https://github.com/Diegod96/activist-radar#local-development';

function DemoBanner({ demoMode }: { demoMode: DemoModeInfo }): ReactElement {
  const { overlap, campaign, cluster } = demoMode.tour;
  const source = demoMode.sourceMode === 'sample_fixtures' ? 'sample SEC snapshot' : 'curated SEC EDGAR snapshot';
  return (
    <section className="demo-banner" aria-label="Interactive demo tour" data-testid="demo-banner">
      <p className="demo-banner__meta">
        <span className="demo-banner__pill">Interactive Demo</span>
        <span>
          Read-only {source} · Built {formatBuiltDate(demoMode.builtAt)} ·{' '}
          <a href={LOCAL_DEV_URL} target="_blank" rel="noopener noreferrer">
            Run locally for live EDGAR ingest
          </a>
        </span>
      </p>
      {/* Only the target search fields: stale filters from other views can't hide the drawer. */}
      <div className="demo-banner__chips" role="group" aria-label="Guided demo tour">
        <Link
          to="/overlap"
          search={{ quarter: overlap.quarter, edge: overlap.edgeId }}
          className="demo-banner__chip"
          title={overlap.label}
          data-testid="tour-chip-overlap"
        >
          1. Explore 13F Overlap Graph
        </Link>
        <Link
          to="/campaigns"
          search={{ campaign: campaign.campaignKey }}
          className="demo-banner__chip"
          title={campaign.label}
          data-testid="tour-chip-campaign"
        >
          2. Inspect 13D AI Thesis Diff
        </Link>
        <Link
          to="/clusters"
          search={{ window: cluster.window, cluster: cluster.clusterId }}
          className="demo-banner__chip"
          title={cluster.label}
          data-testid="tour-chip-cluster"
        >
          3. Audit Form 4 Cluster
        </Link>
      </div>
    </section>
  );
}

function Layout(): ReactElement {
  const demoMode = useContext(DemoModeContext);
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
          <SnapshotStatusPill />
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
