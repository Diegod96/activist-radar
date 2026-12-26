import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import type { OverviewData, OverviewItem, OverviewQueryOptions, Pillar } from '../shared/contracts.ts';
import { fetchOverview, type OverviewResult } from './api/client.ts';
import { DetailPanel } from './detail-panel.tsx';
import { FilterGroup, PinnedSnapshot, ResultsMeta, SearchField } from './filters.tsx';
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
import { keepSnapshotData, usePinnedRelease, type StatusFilter, type WorkspaceSearch } from './state.ts';
import { EdgarLink } from './ui/edgar-link.tsx';
import { CompactBreakdown, StatCard } from './ui/metrics.tsx';

const rootApi = getRouteApi('__root__');
const SEARCH_DEBOUNCE_MS = 250;
/** Rows loaded at first. Search, filters and the summary still cover every filing. */
const FIRST_PAGE = 100;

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

export function Workspace(): ReactElement {
  // Annotated: the root search schema is WorkspaceSearch (validateWorkspaceSearch).
  const search: WorkspaceSearch = rootApi.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { capturedReleaseId, setCapturedReleaseId } = usePinnedRelease();

  const setSearch = (patch: Partial<WorkspaceSearch>) =>
    void navigate({ to: '.', search: (prev: WorkspaceSearch) => ({ ...prev, ...patch }), replace: true, resetScroll: false });

  // --- Search box: local draft, debounced into the URL ------------------------
  const [draft, setDraft] = useState(search.q ?? '');
  const pushedQ = useRef(search.q);
  useEffect(() => {
    // External URL changes (back/forward, shared links) update the box; our own pushes don't.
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
  }, [draft, search.q]);

  // --- Overview query against the pinned snapshot -----------------------------
  const urlReleaseId = search.releaseId;
  const releaseId = urlReleaseId ?? capturedReleaseId ?? undefined;
  // "Show all" applies to one snapshot and set of filters; any change goes back to the first page.
  const view = JSON.stringify([releaseId, search.q, search.pillar, search.status]);
  const [expandedView, setExpandedView] = useState<string | null>(null);
  const showAll = expandedView === view;
  useEffect(() => {
    setExpandedView((expanded) => expanded === view ? expanded : null);
  }, [view]);
  const params: OverviewQueryOptions = {
    releaseId,
    q: search.q,
    pillar: search.pillar,
    status: search.status,
    limit: showAll ? undefined : FIRST_PAGE,
  };
  const overview = useQuery<OverviewResult>({
    queryKey: ['overview', params],
    queryFn: ({ signal }) => fetchOverview(params, signal),
    placeholderData: (previous) => keepSnapshotData(previous, params.releaseId),
    // While nothing is published, keep checking so the first snapshot appears on its own.
    refetchInterval: (query) => (query.state.data?.kind === 'no_release' ? 30_000 : false),
  });
  const result: OverviewResult | undefined = overview.data;

  const [lastOk, setLastOk] = useState<Extract<OverviewResult, { kind: 'ok' }> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || overview.isPlaceholderData) return;
    setLastOk(result);
    if (!urlReleaseId && capturedReleaseId === null) {
      // Pin the first snapshot we read so later filters and drill-downs stay consistent.
      queryClient.setQueryData(['overview', { ...params, releaseId: result.envelope.releaseId }], result);
      setCapturedReleaseId(result.envelope.releaseId);
    }
  }, [result, overview.isPlaceholderData, urlReleaseId, capturedReleaseId]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const shown = result?.kind === 'ok'
    ? result
    : conflict && lastOk?.envelope.releaseId === params.releaseId && params.releaseId === conflict.requestedReleaseId ? lastOk : null;
  const envelope = shown?.envelope;
  const hasMore = shown?.hasMore ?? false;

  const isRefreshingLatest = !urlReleaseId && capturedReleaseId === null && overview.isFetching;

  const refreshToLatest = () => {
    if (isRefreshingLatest) return;
    queryClient.removeQueries({
      queryKey: ['overview'],
      predicate: (query) => (query.queryKey[1] as OverviewQueryOptions | undefined)?.releaseId === undefined,
    });
    setCapturedReleaseId(null);
    if (urlReleaseId) setSearch({ releaseId: undefined });
    void queryClient.invalidateQueries({ queryKey: ['release', 'current'] });
  };

  const hasFilters = Boolean(search.q || search.status || search.pillar);
  const resetFilters = () => {
    setDraft('');
    pushedQ.current = undefined;
    setSearch({ q: undefined, status: undefined, pillar: undefined });
  };

  // A linked filing can sit past the first page.
  const selectionMissing = Boolean(
    search.selected && hasMore && !conflict && !overview.isPlaceholderData && !envelope?.data.items.some((item) => item.id === search.selected),
  );
  useEffect(() => {
    if (selectionMissing) setExpandedView(view);
  }, [selectionMissing, view]);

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

  // --- Render ------------------------------------------------------------------
  if (result?.kind === 'no_release') return <NoReleaseCard />;

  const items = envelope?.data.items ?? [];
  const selectedItem = search.selected ? items.find((item) => item.id === search.selected) : undefined;

  return (
    <div className="workspace overview">
      <div className="workspace__primary" ref={primaryRef}>
        <section className="page-heading">
          <h1>Filing overview</h1>
          <p>Track activist campaigns, officer purchases and shared holdings.</p>
        </section>

        {conflict && (
          <div className="banner banner--warning" role="alert" data-testid="banner-release-expired">
            <div>
              <strong>This snapshot has been replaced.</strong>{' '}
              Snapshot {shortReleaseId(conflict.requestedReleaseId)} is no longer
              available
              {conflict.currentReleaseId ? (
                <>
                  ; the latest is {shortReleaseId(conflict.currentReleaseId)}
                </>
              ) : null}
              . Your search, filters and selection are kept.
            </div>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        )}

        {envelope && <KpiStrip summary={envelope.data.summary} />}

        <div className="toolbar" role="search">
          <SearchField
            label="Search results"
            placeholder="Issuer, ticker, CIK or headline"
            value={draft}
            onChange={setDraft}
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
          <PinnedSnapshot onReturn={refreshToLatest} />
        </div>

        <p className="subtle overview-scope">
          Status applies to each result. For 13D campaigns it covers Item 4 and exhibit readability, separate from thesis citations.
          For 13F results, the evidence date is the acceptance date when known, otherwise the filing date.
        </p>
        {search.selected && result?.kind === 'ok' && !selectedItem && !hasMore &&
          !overview.isPlaceholderData && !overview.isFetching && !overview.isError && (
          <section className="banner banner--warning" role="status">
            <strong>Result unavailable in this view</strong>
            <button type="button" className="button" onClick={() => {
              setSearch({ selected: undefined });
              primaryRef.current?.querySelector<HTMLElement>('input[type="search"]')?.focus();
            }}>Clear selection</button>
          </section>
        )}
        {shown && envelope ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={overview.isFetching}
              onReset={hasFilters && items.length > 0 ? resetFilters : undefined}
            >
              {!hasMore
                ? `${plural(items.length, 'result', 'results')} shown`
                : shown.total === null
                  ? `First ${formatCount(items.length)} matching results shown`
                  : `First ${formatCount(items.length)} of ${plural(shown.total, 'result', 'results')} shown`}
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
              <NoMatches search={search} onReset={resetFilters} />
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
            <p>{overview.error.message}</p>
            <button type="button" className="button" onClick={() => void overview.refetch()}>
              Try again
            </button>
          </div>
        ) : conflict ? (
          <div className="empty-card" data-testid="empty-release-expired">
            <h2>Snapshot no longer available</h2>
            <p>
              Snapshot {shortReleaseId(conflict.requestedReleaseId)} is no longer retained.
              Load the latest snapshot to view current results with your filters kept.
            </p>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        ) : overview.isPending ? (
          <div className="empty-card empty-card--loading" role="status" aria-busy="true">
            Loading results…
          </div>
        ) : null}
      </div>

      {selectedItem && <EvidenceDrawer item={selectedItem} onLoadLatest={refreshToLatest} onClose={() => setSearch({ selected: undefined })} />}
    </div>
  );
}

function KpiStrip({ summary }: { summary: OverviewData['summary'] }) {
  const { releaseId } = rootApi.useSearch();
  const { filingCoverage } = usePinnedRelease();
  const pillars = [
    { label: '13D Campaigns', value: summary.pillars.d13, to: '/campaigns', latest: filingCoverage?.schedule13d?.latest },
    { label: 'Form 4 Clusters', value: summary.pillars.form4, to: '/clusters', latest: filingCoverage?.form4?.latest },
    { label: '13F results', value: summary.pillars.f13, to: '/overlap', latest: filingCoverage?.form13f?.latest },
  ] as const;
  return (
    <section className="snapshot-summary tabular" aria-label="Snapshot summary">
      <dl className="summary-total">
        <StatCard label="Snapshot results" value={formatCount(summary.totalItems)}>
          <div className="summary-status">
            <span className="verified">Verified <b>{formatCount(summary.verifiedCount)}</b></span>
            <span className="withheld">Withheld <b>{formatCount(summary.withheldCount)}</b></span>
          </div>
        </StatCard>
      </dl>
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
            <th scope="col">Date</th>
            <th scope="col">Issuer or manager</th>
            <th scope="col">Type</th>
            <th scope="col">Evidence</th>
            <th scope="col">Status</th>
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
                <div>{item.headline}</div>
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

function EvidenceDrawer({ item, onClose, onLoadLatest }: { item: OverviewItem; onClose: () => void; onLoadLatest: () => void }) {
  const { manager, pair, identity } = overviewIdentity(item);
  const { sourceMode } = usePinnedRelease();
  return (
    <DetailPanel
      label="Filing detail"
      closeLabel="Close filing detail"
      testId="evidence-drawer"
      contentClassName="drawer"
      onClose={onClose}
    >
      <PinnedSnapshot onReturn={onLoadLatest} />
      <div className="drawer__header">
        <div>
          <div className="drawer__eyebrow">{PILLAR_LABEL[item.pillar]} {manager ? 'manager' : pair ? 'manager pair' : 'result'}</div>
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
        <p>{item.headline}</p>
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
  const { capturedReleaseId } = usePinnedRelease();
  const to = { '13d': '/campaigns', form4: '/clusters', '13f': '/overlap' } as const;
  const { issuer, pair, manager } = overviewIdentity(item);
  const releaseId = search.releaseId ?? capturedReleaseId ?? undefined;
  const [, , key, scope] = item.id.split(':');
  const quarter = pair ? key : scope;
  return (
    <>
      {(pair || manager) && quarter && /^\d{4}Q[1-4]$/.test(quarter) && (
        <Link to="/overlap" className="issuer-link" search={{
          releaseId, quarter, returnTo: buildReturnToPath('/', search), ...(pair ? { edge: item.id.slice('13f:edge:'.length) } : { manager: key }),
        }}>
          {pair ? 'Open pair audit and both managers’ sources' : 'Open manager audit'} <Icon name="arrow" />
        </Link>
      )}
      {issuer && (
        <Link
          to={to[item.pillar]}
          search={pivotSearch('/', search, item.issuerCik, releaseId)}
          className="issuer-link"
        >
          Explore {item.ticker ?? item.issuerName} across filings <Icon name="arrow" />
        </Link>
      )}
    </>
  );
}

function NoMatches({ search, onReset }: { search: WorkspaceSearch; onReset: () => void }) {
  const active: string[] = [];
  if (search.q) active.push(`Search “${search.q}”`);
  if (search.pillar) active.push(`Filing type: ${PILLAR_LABEL[search.pillar]}`);
  if (search.status) active.push(`Status: ${STATUS_LABEL[search.status]}`);
  return (
    <div className="empty-card" data-testid="empty-no-matches">
      <h2>No results match these filters</h2>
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
        The workspace reads from a published snapshot of SEC filings. Once one is built, filings, evidence status
        and summary counts will appear here automatically.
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
