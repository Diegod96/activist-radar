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
import { useMemo, useState, type ReactElement } from 'react';
import { fetchCurrentRelease } from './api/client.ts';
import { formatDateTime, shortReleaseId } from './format.ts';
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

function Layout(): ReactElement {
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

export function App({ router, queryClient }: { router: AppRouter; queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
