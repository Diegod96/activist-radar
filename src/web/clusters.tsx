import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
  type SortingState,
} from '@tanstack/react-table';
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type {
  ApiEnvelope,
  ClusterOfficerSummary,
  ClustersListData,
  ClustersQueryOptions,
  ClusterStatus,
  ClusterWindow,
  Form4AttributedTrade,
  Form4ClusterDetail,
  Form4ClusterSummary,
  Form4PlanStatus,
  Form4ReconciliationRecord,
  Form4TradeStatus,
  Form4WithheldReason,
} from '../shared/contracts.ts';
import { fetchClusterDetail, fetchClusters, type ClustersResult } from './api/client.ts';
import {
  CLUSTER_WINDOW_LABEL,
  FORM4_PLAN_STATUS_LABEL,
  FORM4_RECONCILIATION_LABEL,
  FORM4_TRADE_STATUS_LABEL,
  FORM4_WITHHELD_REASON_LABEL,
  formatCount,
  formatDateRange,
  formatDateTime,
  formatFiledDate,
  formatPrice,
  formatRelationships,
  formatShares,
  formatUsd,
  shortReleaseId,
} from './format.ts';
import { PivotIssuerButton, TickerPivotBar } from './pivot-bar.tsx';
import { keepSnapshotData, usePinnedRelease, type WorkspaceSearch } from './state.ts';

const rootApi = getRouteApi('__root__');
const SEARCH_DEBOUNCE_MS = 250;
const DEFAULT_WINDOW: ClusterWindow = '14d';
const WITHHELD = 'Withheld';

const WINDOW_OPTIONS: { value: ClusterWindow; label: string }[] = (['7d', '14d', '30d'] as const).map((value) => ({
  value,
  label: CLUSTER_WINDOW_LABEL[value],
}));

const STATUS_LABEL: Record<ClusterStatus, string> = { verified: 'Verified', withheld: 'Withheld' };

const STATUS_OPTIONS: { value: ClusterStatus | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'verified', label: STATUS_LABEL.verified },
  { value: 'withheld', label: STATUS_LABEL.withheld },
];

/** Plain-English explanation of each withheld reason for the audit drawer. */
const WITHHELD_REASON_EXPLANATION: Record<Form4WithheldReason, string> = {
  unattributed_joint_filing:
    'A Form 4 was filed jointly by more than one reporting owner, and the filing does not show which officer made the purchase. Those shares are not credited to any officer.',
  withheld_ambiguous_amendment:
    'A Form 4/A amendment changed earlier reported purchases, but it is unclear whether it adds new purchases or corrects ones already reported. The affected purchases are held back rather than risk counting them twice.',
};

type TradeTone = 'counted' | 'withheld' | 'excluded';

const TRADE_STATUS_TONE: Record<Form4TradeStatus, TradeTone> = {
  attributed: 'counted',
  unattributed_joint_filing: 'withheld',
  withheld_ambiguous_amendment: 'withheld',
  excluded_non_officer: 'excluded',
  excluded_plan_indicated: 'excluded',
  excluded_pre_mandate: 'excluded',
  superseded: 'excluded',
};

const EMPTY_CLUSTERS: Form4ClusterSummary[] = [];
const DEFAULT_SORTING: SortingState = [{ id: 'totalUsd', desc: true }];

function plural(count: number, one: string, many: string): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// Table definition (module scope so row models are not rebuilt every render)
// ---------------------------------------------------------------------------

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

const helper = createColumnHelper<typeof features, Form4ClusterSummary>();

const NUMERIC_COLUMNS = new Set(['distinctOfficerCount', 'totalUsd', 'totalShares']);

const columns = helper.columns([
  helper.accessor('issuerName', {
    header: 'Issuer',
    sortFn: 'alphanumeric',
    cell: ({ row }) => <IssuerCell cluster={row.original} />,
  }),
  helper.accessor('distinctOfficerCount', {
    header: 'Officers',
    sortFn: 'basic',
    cell: ({ row }) => <OfficersCell cluster={row.original} />,
  }),
  helper.accessor('totalUsd', {
    header: 'Total value',
    sortFn: 'basic',
    cell: ({ row }) => <AmountCell cluster={row.original} value={row.original.totalUsd} format={formatUsd} />,
  }),
  helper.accessor('totalShares', {
    header: 'Shares',
    sortFn: 'basic',
    cell: ({ row }) => <AmountCell cluster={row.original} value={row.original.totalShares} format={formatShares} />,
  }),
  helper.accessor('status', {
    header: 'Plan & verification',
    sortFn: 'alphanumeric',
    cell: ({ row }) => <VerificationCell cluster={row.original} />,
  }),
  helper.accessor('windowEndDate', {
    header: 'Window',
    sortFn: 'alphanumeric',
    cell: ({ row }) => <WindowCell cluster={row.original} />,
  }),
  helper.display({
    id: 'source',
    header: () => <span className="visually-hidden">Source</span>,
    cell: ({ row }) => <EdgarLink url={row.original.latestEdgarUrl} label="SEC EDGAR ↗" />,
  }),
]);

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export function ClustersWorkspace(): ReactElement {
  const search: WorkspaceSearch = rootApi.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { capturedReleaseId, setCapturedReleaseId } = usePinnedRelease();
  const [sorting, setSorting] = useState<SortingState>(DEFAULT_SORTING);

  const setSearch = (patch: Partial<WorkspaceSearch>) =>
    void navigate({ to: '.', search: (prev: WorkspaceSearch) => ({ ...prev, ...patch }), replace: true, resetScroll: false });

  // --- Search box: local draft, debounced into the URL ------------------------
  const [draft, setDraft] = useState(search.q ?? '');
  const pushedQ = useRef(search.q);
  useEffect(() => {
    if (search.q !== pushedQ.current) {
      pushedQ.current = search.q;
      setDraft(search.q ?? '');
    }
  }, [search.q]);
  useEffect(() => {
    const next = draft.trim() === '' ? undefined : draft;
    if (next === search.q) return;
    const timer = setTimeout(() => {
      pushedQ.current = next;
      setSearch({ q: next });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, search.q]);

  // --- Cluster list against the pinned snapshot -------------------------------
  const activeWindow = search.window ?? DEFAULT_WINDOW;
  const urlReleaseId = search.releaseId;
  const params: ClustersQueryOptions = {
    releaseId: urlReleaseId ?? capturedReleaseId ?? undefined,
    window: activeWindow,
    q: search.q,
    title: search.title,
    status: search.status,
    issuer: search.issuer,
  };
  const clusters = useQuery<ClustersResult>({
    queryKey: ['clusters', params],
    queryFn: ({ signal }) => fetchClusters(params, signal),
    placeholderData: (previous) => keepSnapshotData(previous, params.releaseId),
    refetchInterval: (query) => (query.state.data?.kind === 'no_release' ? 30_000 : false),
  });
  const result: ClustersResult | undefined = clusters.data;

  const [lastOk, setLastOk] = useState<ApiEnvelope<ClustersListData> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || clusters.isPlaceholderData) return;
    setLastOk(result.envelope);
    if (!urlReleaseId && capturedReleaseId === null) {
      // Pin the first snapshot we read so later filters and drill-downs stay consistent.
      queryClient.setQueryData(['clusters', { ...params, releaseId: result.envelope.releaseId }], result);
      setCapturedReleaseId(result.envelope.releaseId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, clusters.isPlaceholderData, urlReleaseId, capturedReleaseId]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const envelope = result?.kind === 'ok'
    ? result.envelope
    : conflict && lastOk?.releaseId === params.releaseId && params.releaseId === conflict.requestedReleaseId ? lastOk : null;

  const isRefreshingLatest = !urlReleaseId && capturedReleaseId === null && clusters.isFetching;

  const refreshToLatest = () => {
    if (isRefreshingLatest) return;
    queryClient.removeQueries({
      queryKey: ['clusters'],
      predicate: (query) => (query.queryKey[1] as ClustersQueryOptions | undefined)?.releaseId === undefined,
    });
    setCapturedReleaseId(null);
    if (urlReleaseId) setSearch({ releaseId: undefined });
    void queryClient.invalidateQueries({ queryKey: ['release', 'current'] });
  };

  const hasFilters = Boolean(search.q || search.status || search.title);
  const resetFilters = () => {
    setDraft('');
    pushedQ.current = undefined;
    setSearch({ q: undefined, status: undefined, title: undefined });
  };

  // --- Render ------------------------------------------------------------------
  if (result?.kind === 'no_release') return <NoReleaseCard />;

  const rows = envelope?.data.clusters ?? EMPTY_CLUSTERS;
  const titles = envelope?.data.availableTitles ?? [];
  const titleOptions = search.title && !titles.includes(search.title) ? [...titles, search.title] : titles;
  const drawerOpen = Boolean(search.cluster && envelope);

  return (
    <div className={`workspace clusters${drawerOpen ? ' workspace--with-drawer clusters--with-drawer' : ''}`}>
      <div className="workspace__primary">
        <section className="page-heading">
          <h1>Form 4 Officer Purchase Clusters</h1>
          <p>
            Reported officer purchases (no plan indicated). SEC Transaction Code P includes private purchases;
            open-market executions verified in filing footnotes are badged separately.
          </p>
        </section>

        {search.issuer && (
          <TickerPivotBar
            issuerCik={search.issuer}
            activePillar="form4"
            releaseId={envelope?.releaseId ?? params.releaseId}
            returnTo={search.returnTo}
            onClear={() => setSearch({ issuer: undefined, returnTo: undefined, cluster: undefined })}
          />
        )}

        {conflict && (
          <div className="banner banner--warning" role="alert" data-testid="banner-release-expired">
            <div>
              <strong>This snapshot has been replaced.</strong>{' '}
              Snapshot <span className="mono">{shortReleaseId(conflict.requestedReleaseId)}</span> is no longer
              available
              {conflict.currentReleaseId ? (
                <>
                  ; the latest is <span className="mono">{shortReleaseId(conflict.currentReleaseId)}</span>
                </>
              ) : null}
              . Your search, filters and selected cluster are kept.
            </div>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        )}

        <div className="toolbar" role="search">
          <label className="search-field">
            <span className="visually-hidden">Search clusters</span>
            <input
              type="search"
              placeholder="Search issuer, ticker, CIK or officer title"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <FilterGroup
            label="Purchase window"
            options={WINDOW_OPTIONS}
            value={activeWindow}
            onChange={(value) =>
              setSearch({ window: value === DEFAULT_WINDOW ? undefined : value, cluster: undefined })
            }
          />
          <FilterGroup
            label="Cluster status"
            options={STATUS_OPTIONS}
            value={search.status}
            onChange={(value) => setSearch({ status: value })}
          />
          {titleOptions.length > 0 && (
            <select
              className="filter-select"
              aria-label="Officer title"
              value={search.title ?? ''}
              onChange={(event) => setSearch({ title: event.target.value === '' ? undefined : event.target.value })}
            >
              <option value="">All officer titles</option>
              {titleOptions.map((title) => (
                <option key={title} value={title}>
                  {title}
                </option>
              ))}
            </select>
          )}
          {urlReleaseId && (
            <div className="pinned" data-testid="pinned-release">
              Viewing snapshot <span className="mono">{shortReleaseId(urlReleaseId)}</span>
              <button type="button" className="link-button" onClick={refreshToLatest}>
                Return to latest
              </button>
            </div>
          )}
        </div>

        {envelope ? (
          <>
            <ClusterKpis summary={envelope.data.summary} />
            <div className="results-meta">
              <span>
                {plural(rows.length, 'cluster', 'clusters')} shown · {CLUSTER_WINDOW_LABEL[envelope.data.window]} window
              </span>
              <span className="results-meta__snapshot">
                Snapshot built {formatDateTime(envelope.builtAt)}
                {clusters.isFetching && <span className="updating"> · Updating…</span>}
              </span>
            </div>
            {rows.length > 0 ? (
              <ClusterTable
                clusters={rows}
                sorting={sorting}
                onSortingChange={setSorting}
                selectedId={search.cluster}
                onSelect={(clusterId) => setSearch({ cluster: clusterId })}
              />
            ) : hasFilters ? (
              <NoMatches search={search} onReset={resetFilters} />
            ) : search.issuer ? (
              <div className="empty-card" data-testid="empty-issuer">
                <h2>No officer purchase clusters for this issuer</h2>
                <p>
                  This snapshot has no reported officer purchase clusters for this issuer within{' '}
                  {CLUSTER_WINDOW_LABEL[activeWindow]}. Try a longer window or another pillar above.
                </p>
              </div>
            ) : (
              <div className="empty-card" data-testid="empty-no-clusters">
                <h2>No officer purchase clusters in this window</h2>
                <p>
                  This snapshot has no reported officer purchases (no plan indicated) that form a cluster within{' '}
                  {CLUSTER_WINDOW_LABEL[activeWindow]}. Try a longer window, or check back after the next snapshot is
                  published.
                </p>
              </div>
            )}
          </>
        ) : clusters.isError ? (
          <div className="empty-card" role="alert">
            <h2>Clusters could not be loaded</h2>
            <p>{clusters.error.message}</p>
            <button type="button" className="button" onClick={() => void clusters.refetch()}>
              Try again
            </button>
          </div>
        ) : conflict ? (
          <div className="empty-card" data-testid="empty-release-expired">
            <h2>Snapshot no longer available</h2>
            <p>
              Snapshot <span className="mono">{shortReleaseId(conflict.requestedReleaseId)}</span> is no longer retained.
              Load the latest snapshot to view current clusters with your filters kept.
            </p>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        ) : clusters.isPending ? (
          <div className="empty-card empty-card--loading" aria-busy="true">
            Loading clusters…
          </div>
        ) : null}
      </div>

      {drawerOpen && envelope && search.cluster && (
        <ClusterAuditDrawer
          key={search.cluster}
          clusterId={search.cluster}
          releaseId={envelope.releaseId}
          isRefreshingLatest={isRefreshingLatest}
          onLoadLatest={refreshToLatest}
          onClose={() => setSearch({ cluster: undefined })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function FilterGroup<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T | undefined; label: string }[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
}) {
  return (
    <div className="filter-group" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.label}
          type="button"
          className="filter-pill"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function EdgarLink({ url, label = 'View on SEC EDGAR ↗' }: { url: string; label?: string }) {
  return (
    <a
      className="edgar-link"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </a>
  );
}

function NoPlanBadge({ status = 'no_plan_indicated' }: { status?: Form4PlanStatus }) {
  return (
    <span
      className={`badge ${status === 'no_plan_indicated' ? 'badge--no-plan' : 'badge--plan-other'}`}
      data-testid="badge-plan-status"
      data-plan-status={status}
    >
      {FORM4_PLAN_STATUS_LABEL[status]}
    </span>
  );
}

function WithheldBadge({ children = WITHHELD }: { children?: ReactNode }) {
  return (
    <span className="badge badge--withheld" data-testid="badge-withheld">
      {children}
    </span>
  );
}

function OpenMarketBadge() {
  return (
    <span className="badge badge--open-market" data-testid="badge-open-market">
      Open-market verified
    </span>
  );
}

function ClusterKpis({ summary }: { summary: ClustersListData['summary'] }) {
  const cells = [
    { label: 'Clusters', value: formatCount(summary.totalClusters) },
    { label: 'Verified', value: formatCount(summary.verifiedClusters) },
    { label: 'Withheld', value: formatCount(summary.withheldClusters) },
    { label: 'Distinct officers', value: formatCount(summary.totalOfficers) },
    { label: 'Reported value', value: formatUsd(summary.totalUsd) },
    { label: 'Open-market verified', value: formatCount(summary.openMarketVerifiedClusters) },
  ];
  return (
    <dl className="kpis" aria-label="Cluster summary">
      {cells.map((cell) => (
        <div key={cell.label} className="kpi">
          <dt>{cell.label}</dt>
          <dd className="tabular">{cell.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Cluster table cells
// ---------------------------------------------------------------------------

function IssuerCell({ cluster }: { cluster: Form4ClusterSummary }) {
  return (
    <>
      <div className="issuer">{cluster.issuerName}</div>
      <div className="subtle mono">
        {cluster.ticker ? `${cluster.ticker} · ` : ''}CIK {cluster.issuerCik}{' '}
        <PivotIssuerButton pathname="/clusters" issuerCik={cluster.issuerCik} label={cluster.ticker ?? cluster.issuerName} />
      </div>
      {cluster.officerTitles.length > 0 && (
        <div className="officer-titles subtle" data-testid="cluster-officer-titles">
          {cluster.officerTitles.join(' · ')}
        </div>
      )}
    </>
  );
}

function OfficersCell({ cluster }: { cluster: Form4ClusterSummary }) {
  if (cluster.status === 'withheld') return <span className="withheld-value">{WITHHELD}</span>;
  return <span className="tabular nowrap">{plural(cluster.distinctOfficerCount, 'officer', 'officers')}</span>;
}

function AmountCell({
  cluster,
  value,
  format,
}: {
  cluster: Form4ClusterSummary;
  value: number;
  format: (value: number) => string;
}) {
  if (cluster.status === 'withheld') return <span className="withheld-value">{WITHHELD}</span>;
  return <span className="tabular nowrap">{format(value)}</span>;
}

function VerificationCell({ cluster }: { cluster: Form4ClusterSummary }) {
  const reasons = [...new Set(cluster.withheldReasons)].map((reason) => FORM4_WITHHELD_REASON_LABEL[reason]);
  return (
    <>
      <div className="cell-badges cell-badges--flush">
        {cluster.status === 'verified' ? <NoPlanBadge /> : <WithheldBadge />}
        {cluster.status === 'verified' && cluster.footnoteVerifiedOpenMarket && <OpenMarketBadge />}
        {cluster.status === 'verified' && cluster.withheldTradeCount > 0 && (
          <span className="badge badge--withheld" data-testid="badge-withheld-count">
            +{formatCount(cluster.withheldTradeCount)} withheld
          </span>
        )}
      </div>
      {cluster.status === 'withheld' && reasons.length > 0 && (
        <div className="subtle reason-summary">{reasons.join('; ')}</div>
      )}
    </>
  );
}

function WindowCell({ cluster }: { cluster: Form4ClusterSummary }) {
  return (
    <>
      <div className="tabular nowrap">{formatDateRange(cluster.windowStartDate, cluster.windowEndDate)}</div>
      <div className="subtle nowrap">Latest filed {formatFiledDate(cluster.latestFilingDate)}</div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Cluster table
// ---------------------------------------------------------------------------

const ARIA_SORT = { asc: 'ascending', desc: 'descending' } as const;
const SORT_INDICATOR = { asc: '↑', desc: '↓' } as const;

function ClusterTable({
  clusters,
  sorting,
  onSortingChange,
  selectedId,
  onSelect,
}: {
  clusters: Form4ClusterSummary[];
  sorting: SortingState;
  onSortingChange: Dispatch<SetStateAction<SortingState>>;
  selectedId: string | undefined;
  onSelect: (clusterId: string) => void;
}) {
  const table = useTable({
    features,
    columns,
    data: clusters,
    state: { sorting },
    onSortingChange,
    enableSortingRemoval: false,
    enableMultiSort: false,
  });

  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, clusterId: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(clusterId);
    }
  };

  return (
    <div className="table-frame">
      <table className="evidence-table cluster-table" data-testid="clusters-table">
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const numeric = NUMERIC_COLUMNS.has(header.column.id);
                if (!header.column.getCanSort()) {
                  return (
                    <th key={header.id} scope="col">
                      <table.FlexRender header={header} />
                    </th>
                  );
                }
                const sorted = header.column.getIsSorted();
                return (
                  <th
                    key={header.id}
                    scope="col"
                    className={numeric ? 'num' : undefined}
                    aria-sort={sorted ? ARIA_SORT[sorted] : 'none'}
                  >
                    <button
                      type="button"
                      className={`sort-button${sorted ? ' sort-button--active' : ''}`}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      <table.FlexRender header={header} />
                      <span className="sort-button__indicator" aria-hidden="true">
                        {sorted ? SORT_INDICATOR[sorted] : '↕'}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const cluster = row.original;
            const selected = cluster.clusterId === selectedId;
            return (
              <tr
                key={cluster.clusterId}
                data-testid="cluster-row"
                data-cluster-id={cluster.clusterId}
                data-status={cluster.status}
                tabIndex={0}
                aria-selected={selected}
                className={selected ? 'is-selected' : undefined}
                onClick={() => onSelect(cluster.clusterId)}
                onKeyDown={(event) => onKeyDown(event, cluster.clusterId)}
              >
                {row.getAllCells().map((cell) => (
                  <td
                    key={cell.id}
                    className={NUMERIC_COLUMNS.has(cell.column.id) ? 'num' : cell.column.id === 'source' ? 'nowrap' : undefined}
                  >
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NoMatches({ search, onReset }: { search: WorkspaceSearch; onReset: () => void }) {
  const active: string[] = [];
  if (search.q) active.push(`Search “${search.q}”`);
  if (search.status) active.push(`Status: ${STATUS_LABEL[search.status]}`);
  if (search.title) active.push(`Officer title: ${search.title}`);
  return (
    <div className="empty-card" data-testid="empty-no-matches">
      <h2>No clusters match these filters</h2>
      <ul className="chips" aria-label="Active filters">
        {active.map((label) => (
          <li key={label} className="chip">
            {label}
          </li>
        ))}
      </ul>
      <button type="button" className="button button--primary" onClick={onReset}>
        Reset filters
      </button>
    </div>
  );
}

function NoReleaseCard() {
  return (
    <div className="onboarding" data-testid="empty-no-release">
      <h1>No filing snapshot has been published yet</h1>
      <p>
        Officer purchase clusters are read from a published snapshot of SEC Form 4 filings. Once one is built,
        clusters, the officers behind them and every underlying trade will appear here automatically.
      </p>
      <ol>
        <li>
          Collect filings with <code>pnpm ingest</code>.
        </li>
        <li>
          Publish a snapshot with <code>pnpm build</code>.
        </li>
      </ol>
      <p className="subtle">This page checks for a new snapshot every 30 seconds.</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Audit drawer
// ---------------------------------------------------------------------------

function ClusterAuditDrawer({
  clusterId,
  releaseId,
  isRefreshingLatest,
  onLoadLatest,
  onClose,
}: {
  clusterId: string;
  releaseId: string;
  isRefreshingLatest: boolean;
  onLoadLatest: () => void;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['cluster', clusterId, releaseId],
    queryFn: ({ signal }) => fetchClusterDetail(clusterId, { releaseId }, signal),
  });
  const result = detail.data;

  let body: ReactElement;
  if (result?.kind === 'ok') {
    body = <ClusterDetailBody detail={result.envelope.data} onClose={onClose} />;
  } else if (result?.kind === 'not_found') {
    body = (
      <DrawerMessage title="This cluster is not in the current snapshot" onClose={onClose}>
        <p>It may have changed or dropped out of the window in a newer snapshot. Choose another cluster from the list.</p>
      </DrawerMessage>
    );
  } else if (result?.kind === 'evicted') {
    body = (
      <DrawerMessage title="Snapshot no longer available" onClose={onClose}>
        <p>The snapshot this cluster was read from has been replaced. Load the latest snapshot to continue.</p>
        <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={onLoadLatest}>
          {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
        </button>
      </DrawerMessage>
    );
  } else if (result?.kind === 'no_release') {
    body = (
      <DrawerMessage title="No snapshot published" onClose={onClose}>
        <p>{result.message}</p>
      </DrawerMessage>
    );
  } else if (detail.isError) {
    body = (
      <DrawerMessage title="This cluster could not be loaded" onClose={onClose}>
        <p>{detail.error.message}</p>
        <button type="button" className="button" onClick={() => void detail.refetch()}>
          Try again
        </button>
      </DrawerMessage>
    );
  } else {
    body = (
      <div className="empty-card empty-card--loading" aria-busy="true">
        Loading cluster…
      </div>
    );
  }

  return (
    <aside className="cluster-drawer" aria-label="Cluster audit" data-testid="cluster-audit-drawer">
      {body}
    </aside>
  );
}

function DrawerMessage({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="cluster-drawer__message" role="status">
      <div className="cluster-drawer__message-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close cluster audit">
          ×
        </button>
      </div>
      {children}
    </div>
  );
}

function ClusterDetailBody({ detail, onClose }: { detail: Form4ClusterDetail; onClose: () => void }) {
  const { cluster } = detail;
  const withheld = cluster.status === 'withheld';
  const facts = [
    {
      label: 'Officers',
      value: withheld ? WITHHELD : plural(cluster.distinctOfficerCount, 'officer', 'officers'),
    },
    {
      label: 'Purchases',
      value: withheld ? WITHHELD : formatCount(cluster.totalPurchaseCount),
    },
    { label: 'Shares', value: withheld ? WITHHELD : formatShares(cluster.totalShares) },
    { label: 'Reported value', value: withheld ? WITHHELD : formatUsd(cluster.totalUsd) },
  ];

  return (
    <>
      <header className="cluster-drawer__header">
        <div>
          <div className="drawer__eyebrow">Form 4 purchase cluster</div>
          <h2>{cluster.issuerName}</h2>
          <div className="subtle mono">
            {cluster.ticker ? `${cluster.ticker} · ` : ''}CIK {cluster.issuerCik}
          </div>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close cluster audit">
          ×
        </button>
      </header>

      <div className="cluster-drawer__meta">
        <div>
          <span className="subtle">Window </span>
          <span className="tabular">{formatDateRange(cluster.windowStartDate, cluster.windowEndDate)}</span>
          <span className="subtle"> · {CLUSTER_WINDOW_LABEL[cluster.window]}</span>
        </div>
        <div>
          <span className="subtle">As of SEC acceptance </span>
          <span className="tabular">{formatDateTime(cluster.asOfAcceptanceTime)}</span>
        </div>
        <div className="cell-badges">
          {withheld ? <WithheldBadge /> : <NoPlanBadge />}
          {!withheld && cluster.footnoteVerifiedOpenMarket && <OpenMarketBadge />}
        </div>
        <EdgarLink url={cluster.latestEdgarUrl} label="View latest filing on SEC EDGAR ↗" />
      </div>

      <dl className="facts facts--four">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt>{fact.label}</dt>
            <dd className="tabular">{fact.value}</dd>
          </div>
        ))}
      </dl>

      {(withheld || cluster.withheldTradeCount > 0) && <WithheldCallout cluster={cluster} />}

      <OfficerList officers={detail.officers} />
      <TradesTable trades={detail.trades} />
      {detail.reconciliations.length > 0 && <ReconciliationList records={detail.reconciliations} />}
    </>
  );
}

function WithheldCallout({ cluster }: { cluster: Form4ClusterSummary }) {
  const reasons = [...new Set(cluster.withheldReasons)];
  const withheld = cluster.status === 'withheld';
  return (
    <div className="callout callout--uncertain" role="note" data-testid="withheld-callout">
      <h3>{withheld ? 'This cluster is withheld' : 'Some purchases are withheld'}</h3>
      {reasons.length > 0 && (
        <ul>
          {reasons.map((reason) => (
            <li key={reason}>{WITHHELD_REASON_EXPLANATION[reason]}</li>
          ))}
        </ul>
      )}
      <p>
        {cluster.withheldTradeCount > 0 && (
          <>{plural(cluster.withheldTradeCount, 'purchase is', 'purchases are')} withheld and listed below with the reason. </>
        )}
        {withheld
          ? 'Officer counts and totals are not shown until the purchases can be attributed with confidence.'
          : 'Withheld purchases are not included in the officer count or totals above.'}
      </p>
    </div>
  );
}

function OfficerList({ officers }: { officers: ClusterOfficerSummary[] }) {
  return (
    <section className="cluster-drawer__section" aria-labelledby="cluster-officers-title">
      <h3 id="cluster-officers-title">Officers ({formatCount(officers.length)})</h3>
      {officers.length > 0 ? (
        <ul className="officer-list">
          {officers.map((officer) => (
            <li key={officer.officerCik} className="officer-list__item" data-testid="officer-row">
              <div className="officer-list__head">
                <div>
                  <div className="officer-list__name">{officer.officerName}</div>
                  <div className="subtle">
                    {formatRelationships(officer.officerRelationships)}
                    {officer.officerTitle ? ` · ${officer.officerTitle}` : ''}
                  </div>
                </div>
                <EdgarLink url={officer.latestEdgarUrl} label="SEC EDGAR ↗" />
              </div>
              <dl className="officer-list__stats">
                <div>
                  <dt>Purchases</dt>
                  <dd className="tabular">{formatCount(officer.tradeCount)}</dd>
                </div>
                <div>
                  <dt>Shares</dt>
                  <dd className="tabular">{formatShares(officer.totalShares)}</dd>
                </div>
                <div>
                  <dt>Value</dt>
                  <dd className="tabular">{formatUsd(officer.totalUsd)}</dd>
                </div>
                <div>
                  <dt>Avg. price</dt>
                  <dd className="tabular">{formatPrice(officer.avgPricePerShare)}</dd>
                </div>
              </dl>
              <div className="officer-list__foot">
                <span className="subtle tabular">{formatDateRange(officer.firstTransDate, officer.lastTransDate)}</span>
                {officer.footnoteVerifiedOpenMarket && <OpenMarketBadge />}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="subtle">No purchases in this window could be credited to a single officer.</p>
      )}
    </section>
  );
}

function sortTrades(trades: readonly Form4AttributedTrade[]): Form4AttributedTrade[] {
  return [...trades].sort(
    (a, b) =>
      a.transDate.localeCompare(b.transDate) ||
      a.edgarAcceptanceTime.localeCompare(b.edgarAcceptanceTime) ||
      a.tradeId.localeCompare(b.tradeId),
  );
}

function TradesTable({ trades }: { trades: Form4AttributedTrade[] }) {
  return (
    <section className="cluster-drawer__section" aria-labelledby="cluster-trades-title">
      <h3 id="cluster-trades-title">Underlying trades ({formatCount(trades.length)})</h3>
      {trades.length > 0 ? (
        <div className="table-frame">
          <table className="evidence-table audit-trades-table" aria-label="Underlying trades">
            <thead>
              <tr>
                <th scope="col">Trade</th>
                <th scope="col">Officer</th>
                <th scope="col" className="num">
                  Shares
                </th>
                <th scope="col" className="num">
                  Price
                </th>
                <th scope="col" className="num">
                  Value
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="visually-hidden">Source</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sortTrades(trades).map((trade) => (
                <TradeRow key={trade.tradeId} trade={trade} />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="subtle">No trades are recorded for this cluster.</p>
      )}
    </section>
  );
}

function TradeRow({ trade }: { trade: Form4AttributedTrade }) {
  const tone = TRADE_STATUS_TONE[trade.tradeStatus];
  return (
    <tr data-testid="trade-row" data-trade-status={trade.tradeStatus}>
      <td className="nowrap">
        <div className="tabular">{formatFiledDate(trade.transDate)}</div>
        <div className="subtle">
          Form <span className="mono">{trade.formType}</span> · filed {formatFiledDate(trade.filingDate)}
        </div>
      </td>
      <td>
        <div>{trade.officerName ?? (trade.isJointFiling ? 'Joint filing — not attributed' : 'Not attributed')}</div>
        {(trade.officerRelationships.length > 0 || trade.officerTitle) && (
          <div className="subtle">
            {formatRelationships(trade.officerRelationships)}
            {trade.officerRelationships.length > 0 && trade.officerTitle ? ' · ' : ''}
            {trade.officerTitle ?? ''}
          </div>
        )}
      </td>
      <td className="num tabular">{formatShares(trade.shares)}</td>
      <td className="num tabular">{formatPrice(trade.pricePerShare)}</td>
      <td className="num tabular">{formatUsd(trade.totalUsd)}</td>
      <td className="audit-trades-table__status">
        <div className="cell-badges cell-badges--flush">
          <NoPlanBadge status={trade.planStatus} />
          <span
            className={`badge badge--trade badge--trade-${tone}`}
            data-testid="badge-trade-status"
            data-trade-status={trade.tradeStatus}
          >
            {FORM4_TRADE_STATUS_LABEL[trade.tradeStatus]}
          </span>
          {trade.footnoteVerifiedOpenMarket && <OpenMarketBadge />}
        </div>
        <p className="trade-note">{trade.statusReason}</p>
        {trade.reconciliationNote && (
          <p className="trade-note" data-testid="trade-reconciliation-note">
            <span className="subtle">{FORM4_RECONCILIATION_LABEL[trade.reconciliationAction]}: </span>
            {trade.reconciliationNote}
          </p>
        )}
        {trade.supersededByAccession && (
          <p className="trade-note subtle">
            Replaced by Form 4/A <span className="mono">{trade.supersededByAccession}</span>
          </p>
        )}
        {trade.openMarketEvidence && (
          <blockquote className="evidence-quote" data-testid="trade-open-market-evidence">
            “{trade.openMarketEvidence}”
          </blockquote>
        )}
      </td>
      <td className="nowrap">
        <EdgarLink url={trade.edgarUrl} label="SEC EDGAR ↗" />
      </td>
    </tr>
  );
}

function ReconciliationList({ records }: { records: Form4ReconciliationRecord[] }) {
  return (
    <section
      className="cluster-drawer__section"
      aria-labelledby="cluster-reconciliation-title"
      data-testid="reconciliation-section"
    >
      <h3 id="cluster-reconciliation-title">Amendment reconciliation ({formatCount(records.length)})</h3>
      <p className="subtle">How each Form 4/A amendment was applied to the purchases it changed.</p>
      <ol className="reconciliation-list">
        {records.map((record) => (
          <li key={record.id} className="reconciliation-list__item" data-testid="reconciliation-row">
            <div className="reconciliation-list__head">
              <span
                className={`badge badge--reconciliation badge--reconciliation-${record.action === 'withheld_ambiguous_amendment' ? 'withheld' : 'applied'}`}
                data-testid="badge-reconciliation"
              >
                {FORM4_RECONCILIATION_LABEL[record.action]}
              </span>
              <span className="subtle">
                Form 4/A <span className="mono">{record.amendmentAccession}</span>
                {record.originalAccession && (
                  <>
                    {' '}
                    amends <span className="mono">{record.originalAccession}</span>
                  </>
                )}
              </span>
            </div>
            <p>{record.reason}</p>
            {record.evidenceText && <blockquote className="evidence-quote">“{record.evidenceText}”</blockquote>}
          </li>
        ))}
      </ol>
    </section>
  );
}
