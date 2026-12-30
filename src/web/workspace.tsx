import { useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import type { OverviewData, OverviewItem, OverviewQueryOptions, Pillar } from '../shared/contracts.ts';
import { fetchOverview, type OverviewResult } from './api/client.ts';
import { DetailPanel } from './detail-panel.tsx';
import { FilterGroup, PinnedSnapshot, ResultsMeta, SearchField, NoReleaseCard, ReplacedCard } from './filters.tsx';
import { FilterChipBar } from './ui/filter-chip-bar.tsx';
import {
  formatCount,
  formatFiledDate,
  PILLAR_LABEL,
  shortReleaseId,
  STATUS_LABEL,
  plural,
} from './format.ts';
import { Icon } from './icons.tsx';
import { buildReturnToPath, pivotSearch } from './pivot-bar.tsx';
import { useSearchDraft, useSetSearch } from './search.ts';
import { ServerError, snapshotQuery, useSnapshotList, type ViewLoader } from './snapshot.tsx';
import { usePinnedRelease, type StatusFilter, type WorkspaceSearch } from './state.ts';
import { EdgarLink } from './ui/edgar-link.tsx';
import { LoadingTable } from './ui/loading-table.tsx';
import { CompactBreakdown } from './ui/metrics.tsx';
import { useNarrow } from './ui/use-narrow.ts';

const rootApi = getRouteApi('__root__');
/** Rows loaded at first. Search, filters and the summary still cover every filing. */
const FIRST_PAGE = 100;

const SCOPE_NOTE = 'Status applies to each result. For 13D campaigns it covers Item 4 and exhibit readability, separate from thesis citations. For 13F results, the evidence date is the acceptance date when known, otherwise the filing date.';
const COLUMNS = ['Date', 'Issuer or manager', 'Type', 'Evidence', 'Status'];

const statusCounts = ({ totalItems, verifiedCount, withheldCount }: OverviewData['summary']) =>
  `${plural(totalItems, 'result', 'results')}, ${formatCount(verifiedCount)} verified, ${formatCount(withheldCount)} withheld`;

/** Stored headlines write quarters as 2026Q3; show them like every other quarter. */
const readableQuarters = (text: string) => text.replace(/\b(\d{4})Q([1-4])\b/g, '$1 Q$2');

const PILLAR_OPTIONS: { value: Pillar | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: '13d', label: '13D' },
  { value: 'form4', label: 'Form 4' },
  { value: '13f', label: '13F' },
];

const STATUS_OPTIONS: { value: StatusFilter | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'verified', label: 'Verified' },
  { value: 'withheld', label: 'Withheld' },
];

const overviewParams = (search: WorkspaceSearch, releaseId: string | undefined, all = false): OverviewQueryOptions => ({
  releaseId,
  q: search.q,
  pillar: search.pillar,
  status: search.status,
  limit: all ? undefined : FIRST_PAGE,
});

const overviewQuery = (params: OverviewQueryOptions) =>
  snapshotQuery<OverviewResult>(params.releaseId, ['overview', params], (signal) => fetchOverview(params, signal));

const hasFiling = (result: Extract<OverviewResult, { kind: 'ok' }>, id: string) => result.envelope.data.items.some((item) => item.id === id);

/** A linked filing can sit past the first page. */
const needsAllRows = (firstPage: OverviewResult | undefined, selected: string | undefined) =>
  selected !== undefined && firstPage?.kind === 'ok' && firstPage.hasMore && !hasFiling(firstPage, selected);

export const loadOverview: ViewLoader = async (search, releaseId, read) => {
  let result = await read(overviewQuery(overviewParams(search, releaseId)));
  if (needsAllRows(result, search.selected)) result = await read(overviewQuery(overviewParams(search, releaseId, true)));
  return search.selected && !hasFiling(result, search.selected) ? { ...search, selected: undefined } : search;
};

export function Workspace(): ReactElement {
  // Annotated: the root search schema is WorkspaceSearch (validateWorkspaceSearch).
  const search: WorkspaceSearch = rootApi.useSearch();
  const queryClient = useQueryClient();
  const { latest, withheld } = usePinnedRelease();
  const { loading: isRefreshingLatest, load: refreshToLatest } = latest;

  const setSearch = useSetSearch();

  const { draft, type, clear } = useSearchDraft(search.q, setSearch);

  // --- Overview query against the pinned snapshot -----------------------------
  const releaseId = latest.shown;
  // "Show all" applies to one load of a snapshot and set of filters; any change goes back to the first page.
  const view = JSON.stringify([latest.reloads, releaseId, search.q, search.pillar, search.status]);
  const [expandedView, setExpandedView] = useState<string | null>(null);
  const firstPage = queryClient.getQueryData<OverviewResult>(overviewQuery(overviewParams(search, releaseId)).queryKey);
  const showAll = expandedView === view || needsAllRows(firstPage, search.selected);
  useEffect(() => {
    // Keep the rows once they are in, also after the selection that needed them is closed.
    setExpandedView((expanded) => showAll || expanded === view ? view : null);
  }, [view, showAll]);
  const overview = useSnapshotList((releaseId) => overviewQuery(overviewParams(search, releaseId, showAll)));
  const { result } = overview;

  const [lastOk, setLastOk] = useState<Extract<OverviewResult, { kind: 'ok' }> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || overview.isPlaceholderData) return;
    setLastOk(result);
  }, [result, overview.isPlaceholderData]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const shown = result?.kind === 'ok'
    ? result
    : conflict && lastOk?.envelope.releaseId === releaseId && releaseId === conflict.requestedReleaseId ? lastOk : null;
  const envelope = shown?.envelope;
  const hasMore = shown?.hasMore ?? false;

  const hasFilters = Boolean(search.q || search.status || search.pillar);
  const resetFilters = () => {
    clear();
    setSearch({ q: undefined, status: undefined, pillar: undefined });
  };

  // The button goes away once every row is in, so move focus to the first new row, unless the user has moved on.
  const primaryRef = useRef<HTMLDivElement>(null);
  /** The view whose new rows should take focus. */
  const focusNewRows = useRef<string | null>(null);
  useEffect(() => {
    if (conflict || focusNewRows.current !== view) focusNewRows.current = null;
    if (focusNewRows.current === null || hasMore || overview.isPlaceholderData) return;
    focusNewRows.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    primaryRef.current?.querySelectorAll<HTMLElement>('.evidence-table tbody tr')[FIRST_PAGE]?.focus({ preventScroll: true });
  }, [view, conflict, hasMore, overview.isPlaceholderData]);

  const filters = [
    { label: 'Search', value: search.q && `“${search.q}”`, remove: () => { clear(); setSearch({ q: undefined }); } },
    { label: 'Filing type', value: search.pillar && PILLAR_LABEL[search.pillar], remove: () => setSearch({ pillar: undefined }) },
    { label: 'Status', value: search.status && STATUS_LABEL[search.status], remove: () => setSearch({ status: undefined }) },
  ];

  // --- Render ------------------------------------------------------------------
  const narrow = useNarrow();

  if (withheld || result?.kind === 'no_release') return <NoReleaseCard />;

  const items = envelope?.data.items ?? [];
  const selectedItem = search.selected ? items.find((item) => item.id === search.selected) : undefined;

  return (
    <div className="workspace overview">
      <div className="workspace__primary" ref={primaryRef}>
        <section className="page-heading">
          <h1>Filing overview</h1>
          <p>Track activist campaigns, officer purchases and shared holdings.</p>
        </section>

        {conflict && <ReplacedCard loading={isRefreshingLatest} onLoad={refreshToLatest} />}

        {!narrow && (envelope ? <KpiStrip summary={envelope.data.summary} />
          : overview.isPending && <div className="snapshot-summary loading-summary" aria-hidden="true" />)}

        <div className="toolbar" role="search">
          <SearchField
            label="Search results"
            placeholder="Issuer, ticker, CIK or headline"
            value={draft}
            onChange={type}
          />
          <FilterGroup
            label="Filing type"
            options={PILLAR_OPTIONS}
            value={search.pillar}
            onChange={(value) => setSearch({ pillar: value, selected: undefined })}
          />
          <FilterGroup
            label="Evidence status"
            options={STATUS_OPTIONS}
            value={search.status}
            onChange={(value) => setSearch({ status: value })}
          />
          {!conflict && <PinnedSnapshot />}
        </div>

        {narrow ? (
          <details className="overview-scope">
            <summary>What status and dates mean</summary>
            <p>{SCOPE_NOTE}</p>
          </details>
        ) : <p className="subtle overview-scope">{SCOPE_NOTE}</p>}
        {search.selected && result?.kind === 'ok' && !selectedItem && !hasMore &&
          !overview.isPlaceholderData && !overview.isFetching && !overview.isError && (
          <section className="banner banner--warning" role="status">
            <strong>Result unavailable in this view</strong>
            <button type="button" className="button" onClick={() => {
              setSearch({ selected: undefined }, { replace: true });
              primaryRef.current?.querySelector<HTMLElement>('input[type="search"]')?.focus();
            }}>Clear selection</button>
          </section>
        )}
        {hasFilters && (envelope?.data.items.length ?? 0) > 0 && <FilterChipBar filters={filters} onClear={resetFilters} />}

        {shown && envelope ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={overview.isFetching}
            >
              {!hasMore
                ? hasFilters ? `${plural(items.length, 'result', 'results')} shown` : statusCounts(envelope.data.summary)
                : shown.total === null
                  ? `First ${formatCount(items.length)} matching results shown`
                  : `First ${formatCount(items.length)} of ${plural(shown.total, 'result', 'results')} shown`}
              {hasMore && !hasFilters && <span>. In all, {formatCount(envelope.data.summary.verifiedCount)} verified and {formatCount(envelope.data.summary.withheldCount)} withheld</span>}
            </ResultsMeta>
            {items.length > 0 ? (
              <>
                <EvidenceTable items={items} selectedId={search.selected} onSelect={(id) => setSearch({ selected: id })} />
                {hasMore && !conflict && (
                  <button
                    type="button"
                    className="button show-all"
                    aria-disabled={showAll}
                    onClick={() => {
                      if (showAll) return;
                      focusNewRows.current = view;
                      setExpandedView(view);
                    }}
                    // React doesn't call this when the button itself goes away, only when the user leaves it.
                    onBlur={() => { focusNewRows.current = null; }}
                  >
                    {showAll ? 'Loading all results…' : 'Show all results'}
                  </button>
                )}
              </>
            ) : hasFilters ? (
              <FilterChipBar filters={filters} onClear={resetFilters} emptyTitle="No results match these filters" />
            ) : (
              <div className="empty-card" data-testid="empty-snapshot">
                <h2>This snapshot has no results yet</h2>
                <p>There are no analytical results in this snapshot.</p>
              </div>
            )}
          </>
        ) : overview.isError ? (
          <div className="empty-card" role="alert">
            <h2>Results could not be loaded</h2>
            <ServerError retry={() => void overview.refetch()} />
          </div>
        ) : conflict ? null : overview.isPending ? (
          <>
            <div className="results-meta" aria-hidden="true">&nbsp;</div>
            <LoadingTable label="Loading results…" columns={COLUMNS} />
          </>
        ) : null}
        {narrow && envelope && <KpiStrip summary={envelope.data.summary} />}
      </div>

      {selectedItem && <EvidenceDrawer item={selectedItem} onClose={() => setSearch({ selected: undefined })} />}
    </div>
  );
}

function KpiStrip({ summary }: { summary: OverviewData['summary'] }) {
  const { releaseId } = rootApi.useSearch();
  const { filingCoverage } = usePinnedRelease();
  const pillars = [
    { label: '13D campaigns', value: summary.pillars.d13, to: '/campaigns', latest: filingCoverage?.schedule13d?.latest },
    { label: 'Form 4 clusters', value: summary.pillars.form4, to: '/clusters', latest: filingCoverage?.form4?.latest },
    { label: '13F results', value: summary.pillars.f13, to: '/overlap', latest: filingCoverage?.form13f?.latest },
  ] as const;
  return (
    <section className="snapshot-summary tabular" aria-label="Snapshot summary">
      <CompactBreakdown
        title="Results by type"
        rows={[...pillars].sort((a, b) => b.value - a.value).map(({ label, value, to, latest }) => ({
          id: to, value, label, display: formatCount(value),
          detail: (
            <>
              {latest && (
                <time dateTime={latest} title="Latest filing">
                  <span className="visually-hidden">Latest filing </span>{formatFiledDate(latest)}
                </time>
              )}
              <Icon name="arrow" size={15} />
            </>
          ),
          link: (content) => <Link to={to} search={{ releaseId }}>{content}</Link>,
        }))}
      />
    </section>
  );
}

function StatusBadge({ status }: { status: OverviewItem['status'] }) {
  return (
    <span
      className={`badge badge--${status}`}
      data-testid={status === 'withheld' ? 'badge-withheld' : undefined}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

const PILLAR_ICON = { '13d': 'campaign', form4: 'cluster', '13f': 'overlap' } as const;

// Keep the initial bundle free of runtime schema imports. Older snapshots store
// a manager CIK and a single manager URL as fallbacks on unmapped pairs.
function overviewIdentity(item: OverviewItem) {
  const pair = item.pillar === '13f' && item.id.startsWith('13f:edge:');
  const manager = item.pillar === '13f' && item.id.startsWith('13f:manager:');
  const issuer = !manager && !(pair && item.id.split(':').includes(item.issuerCik)) && Boolean(item.issuerCik);
  const identity = manager ? `Manager CIK ${item.issuerCik}` : issuer ? `CIK ${item.issuerCik}` : 'Issuer CIK unavailable';
  return { pair, manager, issuer, identity };
}

function EvidenceTable({
  items,
  selectedId,
  onSelect,
}: {
  items: OverviewItem[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, id: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(id);
    }
  };
  return (
    <div className="table-frame">
      <table className="evidence-table overview-table" aria-label="Snapshot results">
        <thead>
          <tr>
            {COLUMNS.map((column) => <th key={column} scope="col">{column}</th>)}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr
              key={item.id}
              data-testid="evidence-row"
              tabIndex={0}
              aria-haspopup="dialog"
              aria-selected={item.id === selectedId}
              className={item.id === selectedId ? 'is-selected' : undefined}
              onClick={() => onSelect(item.id)}
              onKeyDown={(event) => onKeyDown(event, item.id)}
            >
              <td className="tabular nowrap">
                {formatFiledDate(item.filedAt)}
                {item.pillar === '13f' && <div className="subtle">13F evidence date</div>}
              </td>
              <td>
                <button type="button" tabIndex={-1} className="issuer result-name" aria-haspopup="dialog">{item.issuerName}</button>
                <div className="subtle mono">{item.ticker ?? overviewIdentity(item).identity}</div>
              </td>
              <td>
                <span className={`filing-type type--${PILLAR_ICON[item.pillar]}`}>
                  <Icon name={PILLAR_ICON[item.pillar]} size={15} /> {PILLAR_LABEL[item.pillar]}
                </span>
              </td>
              <td>
                <div>{readableQuarters(item.headline)}</div>
                {item.status === 'withheld' && (
                  <div className="withheld-note">
                    {item.withheldReason ?? 'This figure was withheld because it could not be verified.'}
                    {item.edgarUrl && !overviewIdentity(item).pair && (
                      <>
                        {' '}
                        <EdgarLink url={item.edgarUrl} label="SEC EDGAR ↗" />
                      </>
                    )}
                  </div>
                )}
              </td>
              <td>
                <StatusBadge status={item.status} />
                <Icon name="right" size={16} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EvidenceDrawer({ item, onClose }: { item: OverviewItem; onClose: () => void }) {
  const { manager, pair, identity } = overviewIdentity(item);
  const { sourceMode } = usePinnedRelease();
  return (
    <DetailPanel
      label={manager ? '13F manager' : pair ? '13F manager pair' : `${PILLAR_LABEL[item.pillar]} result`}
      subject={item.issuerName}
      closeLabel="Close filing detail"
      testId="evidence-drawer"
      contentClassName="drawer"
      onClose={onClose}
    >
      <PinnedSnapshot />
      <div className="drawer__header">
        <div>
          <h2>{item.issuerName}</h2>
        </div>
      </div>
      <dl className="facts">
        {!manager && (
          <div>
            <dt>Ticker</dt>
            <dd className="mono">{item.ticker ?? 'Unavailable'}</dd>
          </div>
        )}
        <div>
          <dt>{manager ? 'Manager' : 'Issuer'}</dt>
          <dd className="mono">{identity}</dd>
        </div>
        <div>
          <dt>{item.pillar === '13f' ? '13F evidence date' : 'Latest filing'}</dt>
          <dd className="tabular">{formatFiledDate(item.filedAt)}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={item.status} />
          </dd>
        </div>
      </dl>
      <section className="drawer__section">
        <h3>Headline</h3>
        <p>{readableQuarters(item.headline)}</p>
      </section>
      {item.status === 'withheld' && (
        <section className="drawer__section drawer__section--withheld">
          <h3>Why this is withheld</h3>
          <p>{item.withheldReason ?? 'This figure was withheld because it could not be verified against the filing.'}</p>
        </section>
      )}
      <IssuerLink item={item} />
      {pair && sourceMode === 'sample_fixtures' && <span className="source-note">Sample evidence</span>}
      {!pair && <EdgarLink url={item.edgarUrl} />}
    </DetailPanel>
  );
}

function IssuerLink({ item }: { item: OverviewItem }) {
  const search = rootApi.useSearch();
  const { shown: releaseId } = usePinnedRelease().latest;
  const to = { '13d': '/campaigns', form4: '/clusters', '13f': '/overlap' } as const;
  const { issuer, pair, manager } = overviewIdentity(item);
  const [, , key, scope] = item.id.split(':');
  const quarter = pair ? key : scope;
  return (
    <>
      {(pair || manager) && quarter && /^\d{4}Q[1-4]$/.test(quarter) && (
        <Link to="/overlap" className="issuer-link" search={{
          releaseId, quarter, returnTo: buildReturnToPath('/', search), ...(pair ? { edge: item.id.slice('13f:edge:'.length) } : { manager: key }),
        }}>
          {pair ? 'Open pair audit and both managers’ sources' : 'Open manager audit'}
        </Link>
      )}
      {issuer && (
        <Link
          to={to[item.pillar]}
          search={pivotSearch('/', search, item.issuerCik, releaseId)}
          className="issuer-link"
        >
          See {item.ticker ?? item.issuerName} in all filings
        </Link>
      )}
    </>
  );
}
