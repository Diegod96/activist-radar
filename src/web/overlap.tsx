import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import {
  createColumnHelper,
  useTable,
  type SortingState,
} from '@tanstack/react-table';
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
} from 'react';
import { flushSync } from 'react-dom';
import type {
  ApiEnvelope,
  Form13fDeltaStatus,
  Form13fFilingAudit,
  Form13fManagerSummary,
  Form13fPosition,
  Form13fSharedHolding,
  ManagerHoldingsDetail,
  OverlapEdgeDetail,
  OverlapListData,
  OverlapQueryOptions,
} from '../shared/contracts.ts';
import { fetchManagerHoldings, fetchOverlap, fetchOverlapEdgeDetail, type OverlapResult, type OverlapRow, type OverlapRows } from './api/client.ts';
import {
  AMENDMENT_TYPE_LABEL,
  DENOMINATOR_STATUS_LABEL,
  UNIT_STATUS_LABEL,
  formatBps,
  formatConviction,
  formatCount,
  formatDateTime,
  formatFiledDate,
  formatDeltaStatusLabel,
  formatForm13fLabel,
  formatWeight,
  formatPortfolioStatusLabel,
  formatQuarterLabel,
  formatSecurityType,
  formatSignedPercent,
  formatUsd,
  plural,
  shortManagerName,
  shortReleaseId,
} from './format.ts';
import { DetailPanel, DrawerMessage } from './detail-panel.tsx';
import { PinnedSnapshot, ResultsMeta, SearchField, NoReleaseCard, ReplacedCard, NO_FILINGS } from './filters.tsx';
import { Icon } from './icons.tsx';
import { FilterChipBar } from './ui/filter-chip-bar.tsx';
import { parseReturnTo, PivotIssuerButton, TickerPivotBar, useIssuerPivot, tickerPivotQuery } from './pivot-bar.tsx';
import { useSearchDraft, useSetSearch } from './search.ts';
import { RetryButton, ServerError, snapshotQuery, useSnapshotList, type ViewLoader } from './snapshot.tsx';
import { usePinnedRelease, type WorkspaceSearch } from './state.ts';
import { EdgarLink } from './ui/edgar-link.tsx';
import { LoadingTable } from './ui/loading-table.tsx';
import { CompactBreakdown, StatCard } from './ui/metrics.tsx';
import { ARIA_SORT, features, SORT_INDICATOR, sortingFromSearch, sortingToSearch } from './ui/sorted-table.ts';

const OverlapGraph = lazy(() => import('./overlap-graph.tsx').catch(() => ({
  default: () => (
    <div className="graph-loading" role="alert">
      <p>Graph unavailable. Use the pair table and the manager list below.</p>
      <button type="button" className="button" onClick={() => window.location.reload()}>Reload to retry</button>
    </div>
  ),
})));

const GRAPH_LOADING = <div className="graph-loading" role="status">Loading overlap graph…</div>;

/** Holds its children back, and with them their code, until they are about to scroll into view. */
function NearView({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '200px' });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [near]);
  return near ? children : <div ref={ref}>{fallback}</div>;
}

const rootApi = getRouteApi('__root__');
const WITHHELD = 'Withheld';
/** Rows shown before the rest is asked for. */
const FIRST_PAGE = 100;
/** Pairs offered next to the graph. The table has all of them. */
const SWITCHER_PAIRS = 20;
const TOP_HOLDINGS = 4;
const EMPTY_EDGES: OverlapRow[] = [];
const EMPTY_MANAGERS: Form13fManagerSummary[] = [];
const DEFAULT_SORTING: SortingState = [{ id: 'overlapPct', desc: true }];

const COMMON_STOCK_CAPTION =
  'Shared holdings & overlap filtered to common stock; portfolio denominators and conviction scores remain pinned to all non-option share positions.';

/** A pivot from /overlap keeps the analyst's quarter and security-type scope. */
const keepOverlapScope = (search: WorkspaceSearch): WorkspaceSearch => ({
  quarter: search.quarter,
  commonStockOnly: search.commonStockOnly,
});

function holdingLabel(holding: { ticker: string | null; issuerName: string }): string {
  return holding.ticker ?? holding.issuerName;
}

// ---------------------------------------------------------------------------
// Table definition (module scope so row models are not rebuilt every render)
// ---------------------------------------------------------------------------

const helper = createColumnHelper<typeof features, OverlapRow>();

const NUMERIC_COLUMNS = new Set(['overlapPct']);

const columns = helper.columns([
  helper.accessor((edge) => `${edge.managerAName} ↔ ${edge.managerBName}`, {
    id: 'pair',
    header: 'Manager pair',
    sortFn: 'alphanumeric',
    cell: ({ row }) => <PairCell edge={row.original} />,
  }),
  helper.accessor('overlapPct', {
    header: 'Overlap',
    sortFn: 'basic',
    cell: ({ row }) => <span className="tabular nowrap overlap-pct">{formatWeight(row.original.overlapPct)}</span>,
  }),
  helper.accessor('sharedHoldingCount', {
    header: 'Shared holdings',
    sortFn: 'basic',
    cell: ({ row }) => <SharedHoldingsCell edge={row.original} />,
  }),
  helper.display({
    id: 'denominators',
    header: 'Portfolio value used',
    cell: ({ row }) => <DenominatorsCell edge={row.original} />,
  }),
  helper.display({
    id: 'sources',
    header: 'Sources',
    cell: ({ row }) => <><SourcesCell edge={row.original} /><Icon name="right" size={16} /></>,
  }),
]);

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

const overlapParams = (search: WorkspaceSearch, releaseId: string | undefined): OverlapQueryOptions => ({
  releaseId,
  quarter: search.quarter,
  commonStockOnly: search.commonStockOnly || undefined,
  q: search.q,
  issuer: search.issuer,
});

const overlapQuery = (params: OverlapQueryOptions) =>
  snapshotQuery<OverlapResult>(params.releaseId, ['overlap', params], (signal) => fetchOverlap(params, signal));

const edgeQuery = (edgeId: string, releaseId: string, commonStockOnly: boolean) => snapshotQuery(
  releaseId,
  ['overlap-edge', edgeId, releaseId, commonStockOnly],
  (signal) => fetchOverlapEdgeDetail(edgeId, { releaseId, commonStockOnly: commonStockOnly || undefined }, signal),
);

const managerQuery = (managerCik: string, releaseId: string, quarter: string | undefined, commonStockOnly: boolean) => snapshotQuery(
  releaseId,
  ['overlap-manager', managerCik, releaseId, quarter ?? null, commonStockOnly],
  (signal) => fetchManagerHoldings(managerCik, { releaseId, quarter, commonStockOnly: commonStockOnly || undefined }, signal),
);

/** The pair with the highest overlap, which the graph and its breakdown start with. */
const peakPair = (edges: OverlapRow[]) => edges.reduce<OverlapRow | undefined>(
  (peak, edge) => !peak || edge.overlapPct > peak.overlapPct ? edge : peak, undefined,
);

/** The ID of a pair starts with its quarter. */
const quarterOf = (edgeId: string | undefined) => /^\d{4}Q[1-4](?=:)/.exec(edgeId ?? '')?.[0];

export const loadOverlap: ViewLoader = async (search, releaseId, read, latestQuarter) => {
  const commonStockOnly = search.commonStockOnly === true;
  let next = search;
  let list = await read(overlapQuery(overlapParams(next, releaseId)));
  const { availableQuarters } = list.envelope.data;
  const linked = next.quarter ? undefined : quarterOf(next.edge);
  if (next.quarter && !availableQuarters.includes(next.quarter)) next = { ...next, quarter: undefined };
  // A link opens in the quarter of its pair, as in the view. A pair the reader saw in the latest quarter moves on with it.
  else if (linked && linked !== latestQuarter && availableQuarters.indexOf(linked) > 0) next = { ...next, quarter: linked };
  if (next !== search) list = await read(overlapQuery(overlapParams(next, releaseId)));
  const readSelection = async (): Promise<WorkspaceSearch> => {
    // The drawer must show the quarter the list resolved to, which can differ from the one on screen now.
    if (next.edge) {
      const edge = await read(edgeQuery(next.edge, releaseId, commonStockOnly));
      if (edge.kind === 'ok' && edge.envelope.data.edge.quarterLabel === list.envelope.data.quarter) return next;
      next = { ...next, edge: undefined };
    }
    if (next.manager) {
      const manager = await read(managerQuery(next.manager, releaseId, list.envelope.data.quarter ?? undefined, commonStockOnly));
      if (manager.kind === 'not_found') next = { ...next, manager: undefined };
    }
    const peak = !next.hideGraph && !next.edge && peakPair(list.envelope.data.edges);
    if (peak) await read(edgeQuery(peak.edgeId, releaseId, commonStockOnly));
    return next;
  };
  const quarter = next.quarter ?? availableQuarters[0];
  const [selected] = await Promise.all([readSelection(), search.issuer && read(tickerPivotQuery(search.issuer, releaseId, quarter))]);
  return selected;
};

export function OverlapView(): ReactElement {
  const search: WorkspaceSearch = rootApi.useSearch();
  const { latest, withheld, latestQuarter } = usePinnedRelease();
  const { loading: isRefreshingLatest, load: refreshToLatest } = latest;
  const sorting = sortingFromSearch(search, ['pair', 'overlapPct', 'sharedHoldingCount'], DEFAULT_SORTING);
  const setSorting: Dispatch<SetStateAction<SortingState>> = (update) =>
    setSearch(sortingToSearch(typeof update === 'function' ? update(sorting) : update, DEFAULT_SORTING));
  // A linked pair stays the one on screen after its audit is closed, like a pair that was selected here.
  const [previewId, setPreviewId] = useState(search.edge);
  const tableRef = useRef<HTMLTableElement>(null);
  const showGraph = !search.hideGraph;

  const setSearch = useSetSearch();

  const { draft, type, clear } = useSearchDraft(search.q, setSearch);

  // --- Overlap list against the pinned snapshot --------------------------------
  const commonStockOnly = search.commonStockOnly === true;
  // "Show all" applies to one load of a snapshot and set of filters, as on the overview.
  const view = JSON.stringify([latest.reloads, overlapParams(search, latest.shown)]);
  const [expandedView, setExpandedView] = useState<string | null>(null);
  const overlap = useSnapshotList((releaseId) => overlapQuery(overlapParams(search, releaseId)));
  const { result } = overlap;

  const [lastOk, setLastOk] = useState<ApiEnvelope<OverlapRows> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || overlap.isPlaceholderData) return;
    setLastOk(result.envelope);
    latestQuarter.current = result.envelope.data.availableQuarters[0];
  }, [result, overlap.isPlaceholderData]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const kept = result?.kind === 'ok'
    ? result.envelope
    : conflict && lastOk?.releaseId === latest.shown && latest.shown === conflict.requestedReleaseId ? lastOk : null;
  const quarters = kept?.data.availableQuarters ?? [];
  // A link without a quarter in the address opens the quarter of its pair.
  const pairQuarter = quarterOf(search.edge);
  const linkedQuarter = !search.quarter && pairQuarter && quarters.length > 0 && pairQuarter !== quarters[0] ? pairQuarter : undefined;
  useEffect(() => {
    // From then on the address keeps it, also when the audit closes. The latest quarter stays out of the address, so that
    // "Load latest data" can move on from it.
    if (linkedQuarter) setSearch({ quarter: linkedQuarter }, { replace: true });
  }, [linkedQuarter]);
  const quarter = search.quarter ?? linkedQuarter ?? quarters[0];
  // Rows kept from an earlier request may differ in search and issuer, which change no number. An audit of a pair always
  // uses the filters of now, so rows of another quarter or security scope would contradict it.
  const isAnswer = result?.kind === 'ok' && !overlap.isPlaceholderData;
  const envelope = kept && !linkedQuarter && (isAnswer || (kept.data.commonStockOnly === commonStockOnly && kept.data.quarter === quarter)) ? kept : null;
  const isLoading = overlap.isPending || overlap.isPlaceholderData || linkedQuarter !== undefined;
  const missingQuarter = search.quarter && quarters.length > 0 && !quarters.includes(search.quarter) ? search.quarter : undefined;

  const hasFilters = Boolean(search.q || search.issuer || commonStockOnly);
  const resetFilters = () => {
    clear();
    setSearch({ q: undefined, commonStockOnly: undefined, issuer: undefined, returnTo: undefined });
  };

  const filters = [
    { label: 'Search', value: search.q && `“${search.q}”`, remove: () => { clear(); setSearch({ q: undefined }); } },
    { label: 'Issuer', value: search.issuer && `CIK ${search.issuer}`, remove: () => setSearch({ issuer: undefined, returnTo: undefined }) },
    { label: 'Securities', value: commonStockOnly ? 'Common stock only' : undefined, remove: () => setSearch({ commonStockOnly: undefined }) },
  ];

  // --- Render ------------------------------------------------------------------
  if (withheld || result?.kind === 'no_release') return <NoReleaseCard />;

  const data = envelope?.data;
  const rows = data?.edges ?? EMPTY_EDGES;
  const managers = data?.managers ?? EMPTY_MANAGERS;
  const origin = parseReturnTo(search.returnTo);
  // The audit is never of another quarter than the table behind it.
  const selectedEdgeId = pairQuarter && quarter && pairQuarter !== quarter ? undefined : search.edge;
  const selectedManagerCik = selectedEdgeId ? undefined : search.manager;
  const openedPairId = selectedEdgeId ?? previewId;
  const activePair = rows.find((edge) => edge.edgeId === openedPairId) ?? peakPair(rows);
  const hasMore = rows.length > FIRST_PAGE && expandedView !== view;
  const selectEdge = (edgeId: string) => {
    setPreviewId(edgeId);
    setSearch({ edge: edgeId, manager: undefined });
  };
  const selectManager = (managerCik: string) => setSearch({ manager: managerCik, edge: undefined });

  return (
    <div className="workspace overlap">
      <div className="workspace__primary">
        <section className="page-heading">
          <h1>13F manager overlap</h1>
          <p>
            Compare shared holdings by quarter. Weights use reported share positions and exclude options.
          </p>
        </section>

        {!search.issuer && origin?.to === '/' && (
          <Link className="pivot-bar__return" to="/" search={{ ...origin.search, releaseId: envelope?.releaseId ?? latest.shown }}>
            ← Return to Overview
          </Link>
        )}
        {search.issuer && (
          <TickerPivotBar
            issuerCik={search.issuer}
            activePillar="13f"
            releaseId={envelope?.releaseId ?? latest.shown}
            quarter={quarter ?? (kept ? undefined : null)}
            returnTo={search.returnTo}
            onClear={() => setSearch({ issuer: undefined, returnTo: undefined })}
          />
        )}

        {conflict && <ReplacedCard loading={isRefreshingLatest} onLoad={refreshToLatest} />}

        {envelope && (
          <details className="overlap-metrics">
            <summary>
              More metrics: {formatQuarterLabel(envelope.data.quarter)}, {formatCount(envelope.data.summary.verifiedManagers)} verified,{' '}
              {formatCount(envelope.data.summary.withheldManagers)} withheld
            </summary>
            <OverlapKpis summary={envelope.data.summary} />
          </details>
        )}
        {!envelope && isLoading && <details className="overlap-metrics" aria-hidden="true"><summary>&nbsp;</summary></details>}

        <div className="toolbar" role="search">
          <SearchField
            label="Search overlap"
            placeholder="Manager, CIK, ticker, or holding"
            value={draft}
            onChange={type}
          />
          {(overlap.isPending || quarters.length > 0) && (
            <label className="filter-field">
              <span className="field-label">Quarter</span>
              <select
                className="filter-select"
                disabled={!kept}
                value={kept ? quarter ?? '' : ''}
                onChange={(event) => setSearch({ quarter: event.target.value, edge: undefined, manager: undefined })}
              >
                {missingQuarter && <option value={missingQuarter} disabled>{formatQuarterLabel(missingQuarter)} (not available)</option>}
                {quarters.map((available) => (
                  <option key={available} value={available}>
                    {formatQuarterLabel(available)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={commonStockOnly}
            className="filter-pill switch-pill"
            data-testid="toggle-common-stock"
            onClick={() => setSearch({ commonStockOnly: commonStockOnly ? undefined : true })}
          >
            <span className="switch-pill__track" aria-hidden="true" />
            Common stock only
          </button>
          {((!envelope && isLoading) || rows.length > 0) && (
            <button
              type="button"
              className="button"
              disabled={!data}
              aria-expanded={showGraph}
              aria-controls="overlap-graph-section"
              onClick={() => setSearch({ hideGraph: showGraph ? true : undefined })}
            >
              {showGraph ? 'Hide graph' : 'Show graph'}
            </button>
          )}
          {!conflict && <PinnedSnapshot />}
        </div>
        {commonStockOnly && (
          <p className="toolbar-caption" data-testid="common-stock-caption">
            {COMMON_STOCK_CAPTION}
          </p>
        )}

        {hasFilters && (envelope?.data.edges.length ?? 0) > 0 && <FilterChipBar filters={filters} onClear={resetFilters} />}

        {envelope && data ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={overlap.isFetching}
            >
              {hasMore && `First ${formatCount(FIRST_PAGE)} of `}{plural(rows.length, 'manager pair', 'manager pairs')} shown, {formatQuarterLabel(data.quarter)}
            </ResultsMeta>
            {rows.length > 0 ? (
              <>
                {showGraph && activePair && (
                  <div className="overlap-stage" id="overlap-graph-section">
                    <section className="overlap-graph-panel" aria-labelledby="overlap-graph-title">
                      <div className="section-head">
                        <h2 id="overlap-graph-title">Overlap graph</h2>
                        <p className="subtle">Select a line or manager to open its audit.</p>
                      </div>
                      <NearView fallback={GRAPH_LOADING}>
                        <Suspense fallback={GRAPH_LOADING}>
                          <OverlapGraph
                            edges={rows}
                            managers={managers}
                            selectedEdgeId={selectedManagerCik ? undefined : activePair.edgeId}
                            selectedManagerCik={selectedManagerCik}
                            onSelectEdge={selectEdge}
                            onSelectManager={selectManager}
                          />
                        </Suspense>
                      </NearView>
                    </section>
                    <OverlapPairBreakdown edges={rows} pair={activePair} onChange={setPreviewId} onOpen={selectEdge} />
                  </div>
                )}
                <OverlapTable
                  tableRef={tableRef}
                  edges={rows}
                  limit={hasMore ? FIRST_PAGE : undefined}
                  openedId={openedPairId}
                  sorting={sorting}
                  onSortingChange={setSorting}
                  selectedId={selectedEdgeId}
                  onSelect={selectEdge}
                />
                {hasMore && (
                  <button type="button" className="button show-all" onClick={() => {
                    // The button goes away, so move focus to the first new row.
                    flushSync(() => setExpandedView(view));
                    tableRef.current?.tBodies[0]?.rows[FIRST_PAGE]?.focus({ preventScroll: true });
                  }}>
                    Show all {formatCount(rows.length)} manager pairs
                  </button>
                )}
              </>
            ) : missingQuarter ? (
              <div className="empty-card" data-testid="empty-quarter">
                <h2>{formatQuarterLabel(missingQuarter)} is not available in this snapshot</h2>
                <p>Choose another quarter above to see its manager overlap.</p>
              </div>
            ) : hasFilters ? (
              <FilterChipBar filters={filters} onClear={resetFilters} emptyTitle="No manager pairs match these filters" />
            ) : (
              <div className="empty-card" data-testid="empty-no-overlap">
                <h2>
                  {data.availableQuarters.length === 0
                    ? 'No Form 13F holdings in this snapshot'
                    : `No manager overlap in ${formatQuarterLabel(data.quarter)}`}
                </h2>
                <p>
                  {data.availableQuarters.length === 0
                    ? 'This snapshot does not include 13F holdings for the tracked managers yet. Overlap will appear here once holdings are published.'
                    : 'Overlap is shown only between managers whose portfolios are verified for the quarter. Withheld managers and their reasons are listed below.'}
                </p>
              </div>
            )}
            {managers.length > 0 && (
              <ManagerRoster managers={managers} selectedCik={selectedManagerCik} onSelect={selectManager} />
            )}
          </>
        ) : overlap.isError ? (
          <div className="empty-card" role="alert">
            <h2>Overlap could not be loaded</h2>
            <ServerError retry={() => void overlap.refetch()} />
          </div>
        ) : conflict ? null : isLoading ? (
          <>
            <div className="results-meta" aria-hidden="true">&nbsp;</div>
            <LoadingTable label="Loading overlap…" columns={['Manager pair', 'Overlap', 'Shared holdings', 'Portfolio value used', 'Sources']} />
          </>
        ) : null}
      </div>

      {envelope && selectedEdgeId && (
        <EdgeAuditDrawer
          key={`edge:${selectedEdgeId}`}
          edgeId={selectedEdgeId}
          releaseId={envelope.releaseId}
          commonStockOnly={commonStockOnly}
          isRefreshingLatest={isRefreshingLatest}
          onLoadLatest={refreshToLatest}
          onClose={() => setSearch({ edge: undefined })}
        />
      )}
      {envelope && selectedManagerCik && (
        <ManagerHoldingsDrawer
          key={`manager:${selectedManagerCik}`}
          managerCik={selectedManagerCik}
          releaseId={envelope.releaseId}
          quarter={envelope.data.quarter ?? undefined}
          commonStockOnly={commonStockOnly}
          isRefreshingLatest={isRefreshingLatest}
          onLoadLatest={refreshToLatest}
          onClose={() => setSearch({ manager: undefined })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function PortfolioStatusBadge({ manager }: { manager: Form13fManagerSummary }) {
  const verified = manager.status === 'verified';
  return (
    <span
      className={`badge ${verified ? 'badge--verified' : 'badge--withheld'}`}
      data-testid="badge-portfolio-status"
      data-status={manager.status}
    >
      {formatPortfolioStatusLabel(manager.status)}
    </span>
  );
}

function pairLabel(edge: OverlapRow) {
  return `${shortManagerName(edge.managerAName)} ↔ ${shortManagerName(edge.managerBName)}`;
}

function OverlapPairBreakdown({ edges, pair, onChange, onOpen }: {
  edges: OverlapRow[];
  pair: OverlapRow;
  onChange: (edgeId: string) => void;
  onOpen: (edgeId: string) => void;
}) {
  const [expandedPair, setExpandedPair] = useState<string>();
  const expanded = expandedPair === pair.edgeId;
  const { holdings: all, failed, retry } = usePairHoldings(pair, true);
  const count = pair.sharedHoldingCount;
  const holdings = all && !expanded ? all.slice(0, TOP_HOLDINGS) : all ?? pair.topHoldings;
  const known = all ?? pair.topHoldings;
  /** What the holdings that are not in yet add up to, so the bar is whole from the start. */
  const rest = all ? 0 : pair.overlapPct - known.reduce((sum, holding) => sum + holding.minWeightPct, 0);
  const waiting = all || failed ? 0 : Math.min(count, TOP_HOLDINGS) - holdings.length;
  const switcher = edges.slice(0, SWITCHER_PAIRS);
  if (!switcher.includes(pair)) switcher.push(pair);
  return (
    <CompactBreakdown
      title={pairLabel(pair)}
      total={formatWeight(pair.overlapPct)}
      caption={`Sum of the smaller weight in each shared holding, ${holdings.length} of ${count} shown`}
      action={<button type="button" className="button button--primary" onClick={() => onOpen(pair.edgeId)}>Open audit</button>}
      barValues={[...known.map((holding, index) => ({ id: String(index), value: holding.minWeightPct })), { id: 'rest', value: rest }]}
      rows={[
        ...holdings.map((holding, index) => ({
          id: String(index),
          label: holding.ticker ? <span className="mono">{holding.ticker}</span> : holding.issuerName,
          value: holding.minWeightPct,
          display: formatWeight(holding.minWeightPct),
        })),
        ...Array.from({ length: waiting }, (_, index) => ({ id: `waiting-${index}`, label: 'Loading…', value: 0, display: '' })),
      ]}
    >
      {failed && <HoldingsFailed retry={retry} />}
      {all && count > TOP_HOLDINGS && (
        <button type="button" className="link-button" aria-expanded={expanded}
          onClick={() => setExpandedPair(expanded ? undefined : pair.edgeId)}>
          {expanded ? 'Show top four holdings' : `Show all ${count} holdings`}
        </button>
      )}
      <div className="pair-switcher" role="group" aria-label="Compare manager pairs">
        {switcher.map((edge) => (
          <button key={edge.edgeId} type="button" aria-pressed={edge.edgeId === pair.edgeId}
            onClick={() => onChange(edge.edgeId)}>{pairLabel(edge)}</button>
        ))}
        {edges.length > SWITCHER_PAIRS && <span className="subtle">The {SWITCHER_PAIRS} highest overlaps. Select any other pair in the table.</span>}
      </div>
    </CompactBreakdown>
  );
}

/** Every shared holding of a pair, from the pair's own request, once `wanted`. The list has only the top ones. */
function usePairHoldings(pair: OverlapRow, wanted: boolean) {
  const search: WorkspaceSearch = rootApi.useSearch();
  const { shown } = usePinnedRelease().latest;
  const complete = pair.sharedHoldingCount <= pair.topHoldings.length;
  const detail = useQuery({
    ...edgeQuery(pair.edgeId, shown ?? '', search.commonStockOnly === true),
    enabled: wanted && !complete && shown !== undefined,
  });
  const holdings: OverlapRow['topHoldings'] | undefined = complete ? pair.topHoldings
    : detail.data?.kind === 'ok' ? detail.data.envelope.data.edge.sharedHoldings : undefined;
  return {
    holdings,
    failed: wanted && !holdings && !detail.isFetching && (detail.isError || detail.data !== undefined),
    retry: () => void detail.refetch(),
  };
}

function HoldingsFailed({ retry, next }: { retry: () => void; next?: RefObject<HTMLElement | null> }) {
  return (
    <span className="subtle" role="alert">
      The other holdings could not be loaded.{' '}
      <RetryButton className="link-button" retry={retry} next={next} />
    </span>
  );
}

function OverlapKpis({ summary }: { summary: OverlapListData['summary'] }) {
  const cells = [
    { label: 'Verified managers', status: 'verified', value: formatCount(summary.verifiedManagers) },
    { label: 'Withheld managers', status: 'withheld', value: formatCount(summary.withheldManagers) },
    { label: 'Overlap pairs', value: formatCount(summary.overlapPairs) },
    { label: 'Peak pair overlap', value: summary.maxOverlapPct === null ? '—' : formatWeight(summary.maxOverlapPct) },
    { label: 'Shared securities', value: formatCount(summary.uniqueSharedSecurities) },
  ] as const;
  return (
    <dl className="kpis kpis--five" aria-label="Overlap summary">
      {cells.map((cell) => (
        <StatCard key={cell.label} label={cell.label} value={cell.value} status={'status' in cell ? cell.status : undefined} />
      ))}
    </dl>
  );
}

function HoldingChip({ holding }: { holding: OverlapRow['topHoldings'][number] }) {
  const pivot = useIssuerPivot('/overlap', keepOverlapScope);
  const label = holdingLabel(holding);
  const contribution = formatWeight(holding.minWeightPct);
  const content = (
    <>
      <span className={holding.ticker ? 'holding-chip__ticker mono' : 'holding-chip__ticker'}>{label}</span>
      <span className="holding-chip__detail tabular">{contribution}</span>
    </>
  );
  if (!holding.issuerCik) {
    return (
      <span className="holding-chip holding-chip--static" title={holding.issuerName} data-testid="shared-holding-chip">
        {content}
      </span>
    );
  }
  const issuerCik = holding.issuerCik;
  return (
    <button
      type="button"
      className="holding-chip"
      title={`See all filings for ${holding.issuerName}`}
      aria-label={`See all filings for ${label}, counts ${contribution} toward overlap`}
      data-testid="shared-holding-chip"
      data-issuer-cik={issuerCik}
      onClick={(event) => {
        event.stopPropagation();
        pivot(issuerCik);
      }}
    >
      {content}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Overlap table cells
// ---------------------------------------------------------------------------

function PairCell({ edge }: { edge: OverlapRow }) {
  return (
    <div className="pair">
      <span className="issuer result-name">{edge.managerAName}</span>
      <span className="pair__arrow" aria-label="and">
        ↔
      </span>
      <span className="issuer result-name">{edge.managerBName}</span>
    </div>
  );
}

function SharedHoldingsCell({ edge }: { edge: OverlapRow }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const total = edge.sharedHoldingCount;
  const collapsible = total > edge.topHoldings.length;
  const { holdings, failed, retry } = usePairHoldings(edge, expanded);
  const visible = (expanded && holdings) || edge.topHoldings;
  return (
    <div className="shared-holdings" data-testid="shared-holdings">
      <div className="holding-chips">
        {visible.map((holding, index) => (
          <HoldingChip key={index} holding={holding} />
        ))}
      </div>
      {collapsible && (
        <div className="shared-holdings__more">
          <span className="subtle tabular" data-testid="shared-holdings-count">
            {formatCount(visible.length)} of {formatCount(total)}
          </span>
          {expanded && !holdings && (failed ? <HoldingsFailed retry={retry} next={toggle} /> : <span className="subtle" role="status">Loading…</span>)}
          <button
            ref={toggle}
            type="button"
            className="link-button"
            aria-expanded={expanded}
            data-testid="shared-holdings-toggle"
            onClick={(event) => {
              event.stopPropagation();
              setExpanded((value) => !value);
            }}
          >
            {expanded ? 'Collapse' : `Show all ${formatCount(total)}`}
          </button>
        </div>
      )}
    </div>
  );
}

function DenominatorsCell({ edge }: { edge: OverlapRow }) {
  return (
    <dl className="denominators">
      <div>
        <dt>{shortManagerName(edge.managerAName)}</dt>
        <dd className="tabular nowrap">
          {formatUsd(edge.managerADenominatorUsd)}<span className="subtle">, {plural(edge.managerAPositionCountN, 'position', 'positions')}</span>
        </dd>
      </div>
      <div>
        <dt>{shortManagerName(edge.managerBName)}</dt>
        <dd className="tabular nowrap">
          {formatUsd(edge.managerBDenominatorUsd)}<span className="subtle">, {plural(edge.managerBPositionCountN, 'position', 'positions')}</span>
        </dd>
      </div>
    </dl>
  );
}

function SourcesCell({ edge }: { edge: OverlapRow }) {
  const { sourceMode } = usePinnedRelease();
  if (sourceMode === 'sample_fixtures') return <span className="source-note">Sample evidence</span>;
  return (
    <div className="sources">
      <EdgarLink url={edge.managerASourceUrl} label={`${shortManagerName(edge.managerAName)} 13F ↗`} />
      <EdgarLink url={edge.managerBSourceUrl} label={`${shortManagerName(edge.managerBName)} 13F ↗`} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overlap table
// ---------------------------------------------------------------------------

function OverlapTable({
  tableRef,
  edges,
  limit,
  openedId,
  sorting,
  onSortingChange,
  selectedId,
  onSelect,
}: {
  tableRef: Ref<HTMLTableElement>;
  edges: OverlapRow[];
  /** Shows only the first rows in the current order. */
  limit: number | undefined;
  /** A pair whose audit is or was open. It has a row even past the limit, so focus can return to it. */
  openedId: string | undefined;
  sorting: SortingState;
  onSortingChange: Dispatch<SetStateAction<SortingState>>;
  selectedId: string | undefined;
  onSelect: (edgeId: string) => void;
}) {
  const table = useTable({
    features,
    columns,
    data: edges,
    state: { sorting },
    onSortingChange,
    getRowId: (edge) => edge.edgeId,
    enableSortingRemoval: false,
    enableMultiSort: false,
  });

  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, edgeId: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(edgeId);
    }
  };

  const rows = table.getRowModel().rows;
  const first = limit === undefined ? rows : rows.slice(0, limit);
  const opened = rows.slice(first.length).find((row) => row.id === openedId);

  return (
    <div className="table-frame">
      <table ref={tableRef} className="evidence-table overlap-table" data-testid="overlap-table">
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
          {(opened ? [...first, opened] : first).map((row) => {
            const edge = row.original;
            const selected = edge.edgeId === selectedId;
            return (
              <tr
                key={edge.edgeId}
                data-testid="overlap-row"
                data-edge-id={edge.edgeId}
                tabIndex={0}
                aria-haspopup="dialog"
                aria-selected={selected}
                className={selected ? 'is-selected' : undefined}
                onClick={() => onSelect(edge.edgeId)}
                onKeyDown={(event) => onKeyDown(event, edge.edgeId)}
              >
                {row.getAllCells().map((cell) => (
                  <td
                    data-label={typeof cell.column.columnDef.header === 'string' && cell.column.id !== 'pair'
                      ? cell.column.columnDef.header : undefined}
                    key={cell.id}
                    className={NUMERIC_COLUMNS.has(cell.column.id) ? 'num' : undefined}
                  >
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {opened && <p className="table-frame__note subtle">The last row is the pair you opened, from further down the list.</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Manager roster
// ---------------------------------------------------------------------------

function ManagerRoster({
  managers,
  selectedCik,
  onSelect,
}: {
  managers: Form13fManagerSummary[];
  selectedCik: string | undefined;
  onSelect: (managerCik: string) => void;
}) {
  const verified = managers.filter((manager) => manager.status === 'verified').length;
  return (
    <section className="manager-roster" aria-labelledby="manager-roster-title" data-testid="manager-roster">
      <div className="section-head">
        <h2 id="manager-roster-title">Managers this quarter</h2>
        <p className="subtle">
          {plural(verified, 'verified manager', 'verified managers')},{' '}
          {plural(managers.length - verified, 'withheld manager', 'withheld managers')}. Select a manager to see every
          holding and filing.
        </p>
      </div>
      <div className="table-frame">
        <table className="evidence-table manager-table" aria-label="Managers this quarter">
          <thead>
            <tr>
              {['Manager', 'Status', 'Portfolio value used', 'Positions', 'Unidentified weight', 'Quarter', 'Source']
                .map((column) => <th key={column} scope="col">{column}</th>)}
            </tr>
          </thead>
          <tbody>
            {managers.map((manager) => {
              const verifiedManager = manager.status === 'verified';
              const selected = manager.managerCik === selectedCik;
              return (
                <tr
                  key={manager.managerCik}
                  className={selected ? 'is-selected' : undefined}
                  data-testid="manager-card"
                  data-manager-cik={manager.managerCik}
                  data-status={manager.status}
                  onClick={(event) => {
                    event.currentTarget.querySelector('button')?.focus({ preventScroll: true });
                    onSelect(manager.managerCik);
                  }}
                >
                  <td>
                    <button type="button" className="manager-card__name" aria-pressed={selected} aria-haspopup="dialog">
                      {manager.managerName}
                    </button>
                    <div className="subtle mono">CIK {manager.managerCik}</div>
                    {!verifiedManager && manager.withheldReason && (
                      <p className="manager-card__reason" data-testid="manager-withheld-reason">{manager.withheldReason}</p>
                    )}
                  </td>
                  <td data-label="Status"><PortfolioStatusBadge manager={manager} /></td>
                  <td data-label="Portfolio value used" className="tabular">
                    {verifiedManager && manager.reportedNonOptionShareValue !== null
                      ? formatUsd(manager.reportedNonOptionShareValue)
                      : WITHHELD}
                  </td>
                  <td data-label="Positions" className="tabular">
                    {verifiedManager && manager.positionCountN !== null ? formatCount(manager.positionCountN) : WITHHELD}
                  </td>
                  <td data-label="Unidentified weight" className="tabular">
                    {manager.unmappedWeightPct !== null ? formatWeight(manager.unmappedWeightPct) : WITHHELD}
                  </td>
                  <td data-label="Quarter" className="tabular nowrap">{formatQuarterLabel(manager.quarterLabel)}</td>
                  <td data-label="Source" className="nowrap">
                    <EdgarLink url={manager.latestSourceUrl} label="SEC EDGAR ↗" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Drawers
// ---------------------------------------------------------------------------

type DetailState<T> =
  | { kind: 'ok'; envelope: ApiEnvelope<T> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted' };

function DrawerShell<T>({
  label,
  subject,
  testId,
  noun,
  closeLabel,
  query,
  isRefreshingLatest,
  onLoadLatest,
  onClose,
  render,
}: {
  label: string;
  subject: string | undefined;
  testId: string;
  noun: string;
  closeLabel: string;
  query: { data: DetailState<T> | undefined; isError: boolean; error: Error | null; refetch: () => unknown };
  isRefreshingLatest: boolean;
  onLoadLatest: () => void;
  onClose: () => void;
  render: (data: T) => ReactElement;
}) {
  const result = query.data;
  let body: ReactElement;
  if (result?.kind === 'ok') {
    body = render(result.envelope.data);
  } else if (result?.kind === 'not_found') {
    body = (
      <DrawerMessage title={`This ${noun} is not in the current snapshot`}>
        <p>It may have changed in a newer snapshot or quarter. Choose another from the list.</p>
      </DrawerMessage>
    );
  } else if (result?.kind === 'evicted') {
    body = (
      <DrawerMessage title="This version of the data is no longer available">
        <p>Your search and filters are kept.</p>
        <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={onLoadLatest}>
          {isRefreshingLatest ? 'Loading latest…' : 'Load latest data'}
        </button>
      </DrawerMessage>
    );
  } else if (result?.kind === 'no_release') {
    body = (
      <DrawerMessage title={NO_FILINGS}>
        <p>This page checks again every 30 seconds.</p>
      </DrawerMessage>
    );
  } else if (query.isError) {
    body = (
      <DrawerMessage title={`This ${noun} could not be loaded`}>
        <ServerError retry={() => void query.refetch()} />
      </DrawerMessage>
    );
  } else {
    body = (
      <div className="empty-card empty-card--loading" role="status" aria-busy="true">
        Loading {noun}…
      </div>
    );
  }
  return (
    <DetailPanel
      label={label}
      subject={subject}
      closeLabel={closeLabel}
      testId={testId}
      contentClassName="cluster-drawer overlap-drawer"
      onClose={onClose}
      wide
    >
      <PinnedSnapshot />
      {body}
    </DetailPanel>
  );
}

function EdgeAuditDrawer({
  edgeId,
  releaseId,
  commonStockOnly,
  isRefreshingLatest,
  onLoadLatest,
  onClose,
}: {
  edgeId: string;
  releaseId: string;
  commonStockOnly: boolean;
  isRefreshingLatest: boolean;
  onLoadLatest: () => void;
  onClose: () => void;
}) {
  const detail = useQuery(edgeQuery(edgeId, releaseId, commonStockOnly));
  return (
    <DrawerShell<OverlapEdgeDetail>
      label={detail.data?.kind === 'ok' ? `13F overlap, ${formatQuarterLabel(detail.data.envelope.data.edge.quarterLabel)}` : '13F overlap'}
      subject={detail.data?.kind === 'ok' ? `${detail.data.envelope.data.edge.managerAName} and ${detail.data.envelope.data.edge.managerBName}` : undefined}
      testId="edge-audit-drawer"
      noun="manager pair"
      closeLabel="Close overlap audit"
      query={detail}
      isRefreshingLatest={isRefreshingLatest}
      onLoadLatest={onLoadLatest}
      onClose={onClose}
      render={(data) => <EdgeDetailBody detail={data} commonStockOnly={commonStockOnly} />}
    />
  );
}

function ManagerHoldingsDrawer({
  managerCik,
  releaseId,
  quarter,
  commonStockOnly,
  isRefreshingLatest,
  onLoadLatest,
  onClose,
}: {
  managerCik: string;
  releaseId: string;
  quarter: string | undefined;
  commonStockOnly: boolean;
  isRefreshingLatest: boolean;
  onLoadLatest: () => void;
  onClose: () => void;
}) {
  const detail = useQuery(managerQuery(managerCik, releaseId, quarter, commonStockOnly));
  return (
    <DrawerShell<ManagerHoldingsDetail>
      label={detail.data?.kind === 'ok' ? `13F holdings, ${formatQuarterLabel(detail.data.envelope.data.manager.quarterLabel)}` : '13F holdings'}
      subject={detail.data?.kind === 'ok' ? detail.data.envelope.data.manager.managerName : undefined}
      testId="manager-holdings-drawer"
      noun="manager"
      closeLabel="Close manager holdings"
      query={detail}
      isRefreshingLatest={isRefreshingLatest}
      onLoadLatest={onLoadLatest}
      onClose={onClose}
      render={(data) => <ManagerHoldingsBody detail={data} />}
    />
  );
}

const CONVICTION_NOTE = 'Conviction runs from 0 to 100. It rises with a holding’s weight, and more when that weight is above an equal share of the portfolio.';

function comparisonLabel(prior: string | null, current: string): string {
  return prior ? `${formatQuarterLabel(prior)} → ${formatQuarterLabel(current)}` : 'No verified prior quarter';
}

function EdgeDetailBody({ detail, commonStockOnly }: { detail: OverlapEdgeDetail; commonStockOnly: boolean }) {
  const { edge, managerA, managerB } = detail;
  // The holdings below show each manager's own changes, also when only one of the two has a quarter to compare with.
  const compared = [managerA, managerB].filter((manager) => manager.priorStatus === 'verified');
  const comparison = comparisonLabel(compared[0]?.priorQuarterLabel ?? null, edge.quarterLabel)
    + (compared.length === 1 ? `, ${shortManagerName(compared[0]!.managerName)} only` : '');
  const aShort = shortManagerName(edge.managerAName);
  const bShort = shortManagerName(edge.managerBName);
  return (
    <>
      <header className="cluster-drawer__header">
        <div>
          <h2>
            {edge.managerAName} ↔ {edge.managerBName}
          </h2>
        </div>
      </header>

      <dl className="facts facts--three">
        <div>
          <dt>Pair overlap</dt>
          <dd className="tabular" data-testid="edge-overlap-pct">
            {formatWeight(edge.overlapPct)}
          </dd>
        </div>
        <div>
          <dt>Shared holdings</dt>
          <dd className="tabular">{formatCount(edge.sharedHoldingCount)}</dd>
        </div>
        <div>
          <dt>Changes compared</dt>
          <dd className="tabular" data-testid="edge-comparison">
            {comparison}
          </dd>
        </div>
      </dl>
      {commonStockOnly && <p className="toolbar-caption">{COMMON_STOCK_CAPTION}</p>}

      <div className="pair-managers">
        <ManagerFactCard manager={managerA} denominator={edge.managerADenominatorUsd} n={edge.managerAPositionCountN} />
        <ManagerFactCard manager={managerB} denominator={edge.managerBDenominatorUsd} n={edge.managerBPositionCountN} />
      </div>

      <section className="cluster-drawer__section" aria-labelledby="edge-holdings-title">
        <h3 id="edge-holdings-title">Shared holdings ({formatCount(edge.sharedHoldings.length)})</h3>
        <p>
          Each holding counts toward the overlap by the smaller of the two weights. Share Δ is the change in shares held;
          Weight Δ is the change in portfolio weight ({comparison}). {CONVICTION_NOTE}
        </p>
        <div className="table-frame" role="region" aria-label="Shared holdings" tabIndex={0}>
          <table className="evidence-table audit-trades-table overlap-holdings-table" aria-label="Shared holdings">
            <thead>
              <tr>
                <th scope="col">Holding</th>
                <th scope="col">{aShort}</th>
                <th scope="col">{bShort}</th>
                <th scope="col" className="num">
                  Counts toward overlap
                </th>
              </tr>
            </thead>
            <tbody>
              {edge.sharedHoldings.map((holding) => (
                <tr key={holding.securityId} data-testid="edge-holding-row" data-ticker={holding.ticker ?? ''}>
                  <td data-label="Holding">
                    <HoldingIdentity holding={holding} />
                  </td>
                  <td data-label={aShort}>
                    <HoldingSide
                      weightPct={holding.managerAWeightPct}
                      conviction={holding.managerAConvictionScore}
                      status={holding.managerADeltaStatus}
                      shareDeltaPct={holding.managerAShareDeltaPct}
                      weightDeltaBps={holding.managerAWeightDeltaBps}
                    />
                  </td>
                  <td data-label={bShort}>
                    <HoldingSide
                      weightPct={holding.managerBWeightPct}
                      conviction={holding.managerBConvictionScore}
                      status={holding.managerBDeltaStatus}
                      shareDeltaPct={holding.managerBShareDeltaPct}
                      weightDeltaBps={holding.managerBWeightDeltaBps}
                    />
                  </td>
                  <td data-label="Counts toward overlap" className="num tabular" data-testid="edge-holding-min">
                    {formatWeight(holding.minWeightPct)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <FilingAuditTable title={`${edge.managerAName} filings`} filings={detail.managerAFilings} />
      <FilingAuditTable title={`${edge.managerBName} filings`} filings={detail.managerBFilings} />
    </>
  );
}

function ManagerFactCard({ manager, denominator, n }: { manager: Form13fManagerSummary; denominator: number; n: number }) {
  return (
    <div className="pair-managers__card" data-testid="edge-manager-card" data-manager-cik={manager.managerCik}>
      <div className="pair-managers__name">{manager.managerName}</div>
      <div className="cell-badges cell-badges--flush">
        <PortfolioStatusBadge manager={manager} />
      </div>
      <dl>
        <div>
          <dt>Portfolio value used</dt>
          <dd className="tabular">{formatUsd(denominator)}</dd>
        </div>
        <div>
          <dt>Positions</dt>
          <dd className="tabular">{formatCount(n)}</dd>
        </div>
      </dl>
      <EdgarLink url={manager.latestSourceUrl} label="View 13F on SEC EDGAR ↗" />
    </div>
  );
}

function HoldingIdentity({
  holding,
}: {
  holding: { ticker: string | null; issuerName: string; issuerCik: string | null; securityType: Form13fSharedHolding['securityType'] };
}) {
  return (
    <div className="holding-identity">
      <div>
        <span className={holding.ticker ? 'issuer mono' : 'issuer'}>{holdingLabel(holding)}</span>
        {holding.issuerCik && (
          <PivotIssuerButton
            pathname="/overlap"
            issuerCik={holding.issuerCik}
            label={holdingLabel(holding)}
            keep={keepOverlapScope}
          >
            See all filings
          </PivotIssuerButton>
        )}
      </div>
      <div className="subtle">
        {holding.ticker ? `${holding.issuerName}, ` : ''}
        {formatSecurityType(holding.securityType)}
      </div>
    </div>
  );
}

function DeltaLines({
  status,
  shareDeltaPct,
  weightDeltaBps,
  splitFactor = null,
}: {
  status: Form13fDeltaStatus;
  shareDeltaPct: number | null;
  weightDeltaBps: number | null;
  splitFactor?: number | null;
}) {
  if (status === 'withheld_missing_or_partial_prior') {
    return (
      <div className="delta" data-testid="delta" data-delta-status={status}>
        <span className="withheld-value">{formatDeltaStatusLabel(status)}</span>
      </div>
    );
  }
  const weakSplit = status === 'withheld_weak_split_consensus';
  let share: string;
  if (status === 'exited') share = shareDeltaPct === null ? 'Exited' : `Exited (${formatSignedPercent(shareDeltaPct)})`;
  else if (status === 'new_position') share = 'New position';
  else if (weakSplit) share = formatDeltaStatusLabel(status);
  else share = formatSignedPercent(shareDeltaPct);
  return (
    <div className="delta" data-testid="delta" data-delta-status={status}>
      <div>
        <span className="delta__label">Share Δ</span>{' '}
        <span className={weakSplit ? 'withheld-value' : 'tabular'} data-testid="delta-share">
          {share}
        </span>
        {!weakSplit && splitFactor !== null && splitFactor !== 1 && <SplitBadge factor={splitFactor} />}
      </div>
      <div>
        <span className="delta__label">Weight Δ</span>{' '}
        <span className="tabular" data-testid="delta-weight">
          {formatBps(weightDeltaBps)}
        </span>
      </div>
    </div>
  );
}

const splitFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function SplitBadge({ factor }: { factor: number }) {
  const label = factor >= 1 ? `${splitFormat.format(factor)}:1 split` : `1:${splitFormat.format(1 / factor)} reverse split`;
  return (
    <span className="badge badge--split" data-testid="badge-split" title="Share change is adjusted for this split">
      {label}
    </span>
  );
}

function HoldingSide({
  weightPct,
  conviction,
  status,
  shareDeltaPct,
  weightDeltaBps,
}: {
  weightPct: number;
  conviction: number;
  status: Form13fDeltaStatus;
  shareDeltaPct: number | null;
  weightDeltaBps: number | null;
}) {
  return (
    <div className="holding-side">
      <div className="nowrap">
        <span className="tabular">{formatWeight(weightPct)}</span>
        <span className="subtle"> weight</span>
        <span className="holding-side__conviction">
          <span className="subtle"> conviction </span>
          <span className="tabular">{formatConviction(conviction)}</span>
        </span>
      </div>
      <DeltaLines status={status} shareDeltaPct={shareDeltaPct} weightDeltaBps={weightDeltaBps} />
    </div>
  );
}

function ManagerHoldingsBody({ detail }: { detail: ManagerHoldingsDetail }) {
  const { manager, positions } = detail;
  const verified = manager.status === 'verified';
  const comparison = verified
    ? comparisonLabel(manager.priorStatus === 'verified' ? manager.priorQuarterLabel : null, manager.quarterLabel)
    : WITHHELD;
  const facts = [
    {
      label: 'Portfolio value used',
      value: verified && manager.reportedNonOptionShareValue !== null ? formatUsd(manager.reportedNonOptionShareValue) : WITHHELD,
    },
    {
      label: 'Positions',
      value: verified && manager.positionCountN !== null ? formatCount(manager.positionCountN) : WITHHELD,
    },
    {
      label: 'Unidentified weight',
      value: manager.unmappedWeightPct !== null ? formatWeight(manager.unmappedWeightPct) : WITHHELD,
    },
    { label: 'Changes compared', value: comparison },
  ];
  return (
    <>
      <header className="cluster-drawer__header">
        <div>
          <h2>{manager.managerName}</h2>
          <div className="subtle mono">CIK {manager.managerCik}</div>
        </div>
      </header>

      <div className="cluster-drawer__meta">
        <div className="cell-badges cell-badges--flush">
          <PortfolioStatusBadge manager={manager} />
        </div>
        <EdgarLink url={manager.latestSourceUrl} label="View latest 13F on SEC EDGAR ↗" />
      </div>

      <dl className="facts facts--four" data-testid="manager-facts">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt>{fact.label}</dt>
            <dd className="tabular">{fact.value}</dd>
          </div>
        ))}
      </dl>

      {!verified && (
        <div className="callout callout--uncertain" role="note" data-testid="withheld-callout">
          <h3>This manager’s portfolio is withheld</h3>
          <p>
            <strong>{formatPortfolioStatusLabel(manager.status)}.</strong>{' '}
            {manager.withheldReason ?? 'The filing could not be verified for this quarter.'}
          </p>
          <p>Weights, conviction scores and overlap are not shown until the filing can be verified.</p>
        </div>
      )}
      {detail.commonStockOnly && <p className="toolbar-caption">{COMMON_STOCK_CAPTION}</p>}

      <section className="cluster-drawer__section" aria-labelledby="manager-positions-title">
        <h3 id="manager-positions-title">Holdings ({formatCount(positions.length)})</h3>
        <p>Share Δ is split-adjusted; Weight Δ is the change in portfolio weight ({comparison}). {CONVICTION_NOTE}</p>
        {positions.length > 0 ? (
          <div className="table-frame" role="region" aria-label="Manager holdings" tabIndex={0}>
            <table className="evidence-table audit-trades-table overlap-holdings-table" aria-label="Manager holdings">
              <thead>
                <tr>
                  <th scope="col" className="num">
                    Rank
                  </th>
                  <th scope="col">Holding</th>
                  <th scope="col" className="num">
                    Weight
                  </th>
                  <th scope="col" className="num">
                    Conviction
                  </th>
                  <th scope="col">Change</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((position) => (
                  <PositionRow key={position.positionKey} position={position} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="subtle">No holdings are reported for this quarter.</p>
        )}
      </section>

      <FilingAuditTable title="Filings" filings={detail.filings} />
    </>
  );
}

function PositionRow({ position }: { position: Form13fPosition }) {
  return (
    <tr data-testid="position-row" data-ticker={position.ticker ?? ''} data-delta-status={position.deltaStatus}>
      <td data-label="Rank" className="num tabular">{position.convictionRank ?? '—'}</td>
      <td data-label="Holding">
        <HoldingIdentity holding={position} />
      </td>
      <td data-label="Weight" className="num tabular">
        {position.weightPct === null ? <span className="withheld-value">{WITHHELD}</span> : formatWeight(position.weightPct)}
      </td>
      <td data-label="Conviction" className="num tabular">
        {position.convictionScoreRaw === null ? (
          <span className="withheld-value">{WITHHELD}</span>
        ) : (
          formatConviction(position.convictionScoreRaw)
        )}
      </td>
      <td data-label="Change">
        <DeltaLines
          status={position.deltaStatus}
          shareDeltaPct={position.shareDeltaPct}
          weightDeltaBps={position.weightDeltaBps}
          splitFactor={position.splitFactorApplied}
        />
      </td>
    </tr>
  );
}

function FilingAuditTable({ title, filings }: { title: string; filings: Form13fFilingAudit[] }) {
  return (
    <section className="cluster-drawer__section" aria-label={title} data-testid="filing-audit">
      <h3>
        {title} ({formatCount(filings.length)})
      </h3>
      {filings.length > 0 ? (
        <div className="table-frame" role="region" aria-label={title} tabIndex={0}>
          <table className="evidence-table audit-trades-table" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">Filing</th>
                <th scope="col">Accepted</th>
                <th scope="col">Scale check</th>
                <th scope="col">Totals check</th>
                <th scope="col">
                  <span className="visually-hidden">Source</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filings.map((filing) => (
                <tr key={filing.accessionNumber} data-testid="filing-audit-row">
                  <td data-label="Filing">
                    <div>{formatForm13fLabel(filing.formType, filing.amendmentNo)}</div>
                    <div className="subtle mono">{filing.accessionNumber}</div>
                    <div className="subtle">
                      {filing.amendmentType ? `${AMENDMENT_TYPE_LABEL[filing.amendmentType]}, ` : ''}
                      {filing.contributing ? 'Used for this quarter' : 'Superseded'}
                    </div>
                  </td>
                  <td data-label="Accepted" className="tabular">
                    {filing.timestampPrecision === 'filing_date'
                      ? <>{formatFiledDate(filing.edgarAcceptanceTime.slice(0, 10))}<div className="subtle">Filing date only</div></>
                      : formatDateTime(filing.edgarAcceptanceTime)}
                  </td>
                  <td data-label="Scale check">
                    <span
                      className={`badge ${filing.unitStatus.startsWith('withheld') ? 'badge--withheld' : 'badge--verified'}`}
                      data-testid="badge-scale-check"
                    >
                      {UNIT_STATUS_LABEL[filing.unitStatus]}
                    </span>
                  </td>
                  <td data-label="Totals check">
                    <span
                      className={`badge ${filing.denominatorStatus.startsWith('withheld') ? 'badge--withheld' : 'badge--reconciled'}`}
                      data-testid="badge-totals-check"
                    >
                      {DENOMINATOR_STATUS_LABEL[filing.denominatorStatus]}
                    </span>
                  </td>
                  <td data-label="Source" className="nowrap">
                    <EdgarLink url={filing.sourceUrl} label="SEC EDGAR ↗" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="subtle">No filings are recorded for this quarter.</p>
      )}
    </section>
  );
}
