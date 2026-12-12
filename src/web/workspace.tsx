import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import type { ApiEnvelope, OverviewData, OverviewItem, OverviewQueryOptions, Pillar } from '../shared/contracts.ts';
import { fetchOverview, type OverviewResult } from './api/client.ts';
import { DetailPanel } from './detail-panel.tsx';
import { FilterGroup, PinnedSnapshot, ResultsMeta, SearchField } from './filters.tsx';
import {
  formatCount,
  formatFiledDate,
  PILLAR_LABEL,
  shortReleaseId,
  STATUS_LABEL,
} from './format.ts';
import { Icon } from './icons.tsx';
import { pivotSearch } from './pivot-bar.tsx';
import { keepSnapshotData, usePinnedRelease, type StatusFilter, type WorkspaceSearch } from './state.ts';

const rootApi = getRouteApi('__root__');
const SEARCH_DEBOUNCE_MS = 250;

const PILLAR_COPY: Record<Pillar, { title: string; lede: string; readinessTitle: string; readiness: string }> = {
  '13d': {
    title: '13D Campaigns',
    lede: 'Activist stakes disclosed on Schedule 13D, with amendments tracked as the campaign develops.',
    readinessTitle: 'No Schedule 13D campaigns in this snapshot',
    readiness:
      'This snapshot does not include any Schedule 13D filings yet. Campaign timelines, exhibit text and amendment changes will appear here once 13D coverage is published.',
  },
  form4: {
    title: 'Form 4 Clusters',
    lede: 'Reported officer purchases (no plan indicated), grouped when several insiders buy within the same window.',
    readinessTitle: 'No Form 4 purchase clusters in this snapshot',
    readiness:
      'This snapshot does not include any Form 4 filings yet. Purchase clusters and the trades behind them will appear here once insider coverage is published.',
  },
  '13f': {
    title: '13F Overlap',
    lede: 'Quarterly holdings shared across tracked managers, with position changes between quarters.',
    readinessTitle: 'No Form 13F overlap data in this snapshot',
    readiness:
      'This snapshot does not include any 13F holdings yet. Ranked overlap between managers and quarter-over-quarter changes will appear here once holdings coverage is published.',
  },
};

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

export function Workspace({ scope }: { scope: Pillar | null }): ReactElement {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, search.q]);

  // --- Overview query against the pinned snapshot -----------------------------
  const urlReleaseId = search.releaseId;
  const pillar = scope ?? search.pillar;
  const params: OverviewQueryOptions = {
    releaseId: urlReleaseId ?? capturedReleaseId ?? undefined,
    q: search.q,
    pillar,
    status: search.status,
  };
  const overview = useQuery<OverviewResult>({
    queryKey: ['overview', params],
    queryFn: ({ signal }) => fetchOverview(params, signal),
    placeholderData: (previous) => keepSnapshotData(previous, params.releaseId),
    // While nothing is published, keep checking so the first snapshot appears on its own.
    refetchInterval: (query) => (query.state.data?.kind === 'no_release' ? 30_000 : false),
  });
  const result: OverviewResult | undefined = overview.data;

  const [lastOk, setLastOk] = useState<ApiEnvelope<OverviewData> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || overview.isPlaceholderData) return;
    setLastOk(result.envelope);
    if (!urlReleaseId && capturedReleaseId === null) {
      // Pin the first snapshot we read so later filters and drill-downs stay consistent.
      queryClient.setQueryData(['overview', { ...params, releaseId: result.envelope.releaseId }], result);
      setCapturedReleaseId(result.envelope.releaseId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, overview.isPlaceholderData, urlReleaseId, capturedReleaseId]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const envelope = result?.kind === 'ok'
    ? result.envelope
    : conflict && lastOk?.releaseId === params.releaseId && params.releaseId === conflict.requestedReleaseId ? lastOk : null;

  const clearUnpinnedOverviewCache = () => {
    queryClient.removeQueries({
      queryKey: ['overview'],
      predicate: (query) => (query.queryKey[1] as OverviewQueryOptions | undefined)?.releaseId === undefined,
    });
  };

  const isRefreshingLatest = !urlReleaseId && capturedReleaseId === null && overview.isFetching;

  const refreshToLatest = () => {
    if (isRefreshingLatest) return;
    clearUnpinnedOverviewCache();
    setCapturedReleaseId(null);
    if (urlReleaseId) setSearch({ releaseId: undefined });
    void queryClient.invalidateQueries({ queryKey: ['release', 'current'] });
  };

  const loadLatest = refreshToLatest;
  const returnToLatest = refreshToLatest;

  const hasFilters = Boolean(search.q || search.status || (scope === null && search.pillar));
  const resetFilters = () => {
    setDraft('');
    pushedQ.current = undefined;
    setSearch({ q: undefined, status: undefined, pillar: undefined });
  };

  // --- Render ------------------------------------------------------------------
  if (result?.kind === 'no_release') return <NoReleaseCard />;

  const copy = scope ? PILLAR_COPY[scope] : null;
  const items = envelope?.data.items ?? [];
  const selectedItem = search.selected ? items.find((item) => item.id === search.selected) : undefined;

  return (
    <div className="workspace overview">
      <div className="workspace__primary">
        <section className="page-heading">
          <h1>{copy ? copy.title : 'Filing overview'}</h1>
          <p>
            {copy
              ? copy.lede
              : 'Track activist campaigns, officer purchases and shared holdings.'}
          </p>
        </section>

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
              . Your search, filters and selection are kept.
            </div>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={loadLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        )}

        {envelope && <KpiStrip summary={envelope.data.summary} />}

        <div className="toolbar" role="search">
          <SearchField
            label="Search filings"
            placeholder="Issuer, ticker, CIK or headline"
            value={draft}
            onChange={setDraft}
          />
          {scope === null && (
            <FilterGroup
              label="Filing type"
              options={PILLAR_OPTIONS}
              value={search.pillar}
              onChange={(value) => setSearch({ pillar: value, selected: undefined })}
            />
          )}
          <FilterGroup
            label="Evidence status"
            options={STATUS_OPTIONS}
            value={search.status}
            onChange={(value) => setSearch({ status: value })}
          />
          <PinnedSnapshot onReturn={returnToLatest} />
        </div>

        {envelope ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={overview.isFetching}
              onReset={hasFilters && items.length > 0 ? resetFilters : undefined}
            >
              {formatCount(items.length)} {items.length === 1 ? 'filing' : 'filings'} shown
            </ResultsMeta>
            {items.length > 0 ? (
              <EvidenceTable items={items} selectedId={search.selected} onSelect={(id) => setSearch({ selected: id })} />
            ) : hasFilters ? (
              <NoMatches search={search} scope={scope} onReset={resetFilters} />
            ) : copy ? (
              <div className="empty-card" data-testid="empty-pillar-pending">
                <h2>{copy.readinessTitle}</h2>
                <p>{copy.readiness}</p>
              </div>
            ) : (
              <div className="empty-card" data-testid="empty-snapshot">
                <h2>This snapshot has no filings yet</h2>
                <p>The published snapshot is live but does not contain any filings. Run a new build after ingesting filings.</p>
              </div>
            )}
          </>
        ) : overview.isError ? (
          <div className="empty-card" role="alert">
            <h2>Filings could not be loaded</h2>
            <p>{overview.error.message}</p>
            <button type="button" className="button" onClick={() => void overview.refetch()}>
              Try again
            </button>
          </div>
        ) : conflict ? (
          <div className="empty-card" data-testid="empty-release-expired">
            <h2>Snapshot no longer available</h2>
            <p>
              Snapshot <span className="mono">{shortReleaseId(conflict.requestedReleaseId)}</span> is no longer retained.
              Load the latest snapshot to view current filings with your filters kept.
            </p>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={loadLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        ) : overview.isPending ? (
          <div className="empty-card empty-card--loading" role="status" aria-busy="true">
            Loading filings…
          </div>
        ) : null}
      </div>

      {selectedItem && <EvidenceDrawer item={selectedItem} onLoadLatest={returnToLatest} onClose={() => setSearch({ selected: undefined })} />}
    </div>
  );
}

function KpiStrip({ summary }: { summary: OverviewData['summary'] }) {
  const { releaseId } = rootApi.useSearch();
  const { filingCoverage } = usePinnedRelease();
  const pillars = [
    { label: '13D Campaigns', icon: 'campaign', value: summary.pillars.d13, to: '/campaigns', latest: filingCoverage?.schedule13d?.latest },
    { label: 'Form 4 Clusters', icon: 'cluster', value: summary.pillars.form4, to: '/clusters', latest: filingCoverage?.form4?.latest },
    { label: '13F results', icon: 'overlap', value: summary.pillars.f13, to: '/overlap', latest: filingCoverage?.form13f?.latest },
  ] as const;
  return (
    <section className="snapshot-summary tabular" aria-label="Snapshot summary">
      <div className="summary-total">
        <div><strong>{formatCount(summary.totalItems)}</strong> Total filings</div>
        <div className="summary-status">
          <span className="verified">{formatCount(summary.verifiedCount)} verified</span>
          <span className="withheld">{formatCount(summary.withheldCount)} withheld</span>
        </div>
      </div>
      {pillars.map(({ label, icon, value, to, latest }) => (
        <Link key={to} to={to} search={{ releaseId }} className={`summary-link type--${icon}`}>
          <span className="summary-icon"><Icon name={icon} size={22} /></span>
          <span className="summary-link__label">{label}</span>
          <strong>{formatCount(value)}</strong>
          <Icon name="arrow" />
          {latest && (
            <time dateTime={latest} title="Latest filing">
              <span className="visually-hidden">Latest filing </span>{formatFiledDate(latest)}
            </time>
          )}
        </Link>
      ))}
    </section>
  );
}

function StatusBadge({ status }: { status: OverviewItem['status'] }) {
  return (
    <span
      className={`badge badge--${status}`}
      data-testid={status === 'withheld' ? 'badge-withheld' : undefined}
    >
      {status !== 'pending_extraction' && <Icon name={status === 'verified' ? 'check' : 'pause'} size={14} />}
      {STATUS_LABEL[status]}
    </span>
  );
}

function EdgarLink({ url, compact = false }: { url: string; compact?: boolean }) {
  return (
    <a
      className="edgar-link"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => event.stopPropagation()}
    >
      {compact ? 'SEC EDGAR ↗' : 'View on SEC EDGAR ↗'}
    </a>
  );
}

const PILLAR_ICON = { '13d': 'campaign', form4: 'cluster', '13f': 'overlap' } as const;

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
      <table className="evidence-table overview-table" aria-label="Filings">
        <thead>
          <tr>
            <th scope="col">Filed</th>
            <th scope="col">Issuer</th>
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
              <td className="tabular nowrap">{formatFiledDate(item.filedAt)}</td>
              <td>
                <div className="issuer">{item.issuerName}</div>
                <div className="subtle mono">{item.ticker ?? `CIK ${item.issuerCik}`}</div>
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
                    {item.edgarUrl && (
                      <>
                        {' '}
                        <EdgarLink url={item.edgarUrl} compact />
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
          <div className="drawer__eyebrow">{PILLAR_LABEL[item.pillar]} filing</div>
          <h2>{item.issuerName}</h2>
        </div>
      </div>
      <dl className="facts">
        <div>
          <dt>Ticker</dt>
          <dd className="mono">{item.ticker ?? 'Not listed'}</dd>
        </div>
        <div>
          <dt>CIK</dt>
          <dd className="mono">{item.issuerCik}</dd>
        </div>
        <div>
          <dt>Filing type</dt>
          <dd>{PILLAR_LABEL[item.pillar]}</dd>
        </div>
        <div>
          <dt>Filed</dt>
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
      {item.edgarUrl ? (
        <EdgarLink url={item.edgarUrl} />
      ) : (
        <p className="subtle">No SEC EDGAR link is available for this filing.</p>
      )}
    </DetailPanel>
  );
}

function IssuerLink({ item }: { item: OverviewItem }) {
  const search = rootApi.useSearch();
  const { capturedReleaseId } = usePinnedRelease();
  const to = { '13d': '/campaigns', form4: '/clusters', '13f': '/overlap' } as const;
  // Withheld 13F managers and unmapped shared holdings use a manager CIK as a fallback.
  if (item.pillar === '13f' && (item.id.startsWith('13f:manager:') || item.id.split(':').includes(item.issuerCik))) {
    return null;
  }
  return (
    <Link
      to={to[item.pillar]}
      search={pivotSearch('/', search, item.issuerCik, search.releaseId ?? capturedReleaseId ?? undefined)}
      className="issuer-link"
    >
      Explore {item.ticker ?? item.issuerName} across filings <Icon name="arrow" />
    </Link>
  );
}

function NoMatches({ search, scope, onReset }: { search: WorkspaceSearch; scope: Pillar | null; onReset: () => void }) {
  const active: string[] = [];
  if (search.q) active.push(`Search “${search.q}”`);
  if (scope === null && search.pillar) active.push(`Filing type: ${PILLAR_LABEL[search.pillar]}`);
  if (search.status) active.push(`Status: ${STATUS_LABEL[search.status]}`);
  return (
    <div className="empty-card" data-testid="empty-no-matches">
      <h2>No filings match these filters</h2>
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
