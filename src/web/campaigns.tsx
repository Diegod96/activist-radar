import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import type {
  ApiEnvelope,
  CampaignDetail,
  CampaignExtractionStatus,
  CampaignFiling,
  CampaignParagraph,
  CampaignsListData,
  CampaignsQueryOptions,
  CampaignSummary,
  CampaignUncertaintyState,
  ExhibitParseQuality,
  FilingExhibit,
  ThesisCatalyst,
} from '../shared/contracts.ts';
import { fetchCampaignDetail, fetchCampaigns, type CampaignsResult } from './api/client.ts';
import { DetailPanel } from './detail-panel.tsx';
import { FilterSelect, PinnedSnapshot, ResultsMeta, SearchField } from './filters.tsx';
import { Item4DiffView } from './diff-view.tsx';
import {
  ACTION_STANCE_LABEL,
  AMENDMENT_BRANCH_LABEL,
  CATALYST_TYPE_LABEL,
  EXHIBIT_QUALITY_LABEL,
  EXHIBIT_QUALITY_TONE,
  EXTRACTION_STATUS_LABEL,
  EXTRACTION_STATUS_TONE,
  EXTRACTION_WITHHELD_FALLBACK,
  formatCount,
  formatDateTime,
  formatFiledDate,
  formatFormLabel,
  formatPages,
  formatParagraphCitation,
  formatPercent,
  formatShares,
  isCleanExhibitQuality,
  PARAGRAPH_SOURCE_LABEL,
  paragraphStateLabel,
  PRE_XML_LEGACY_LABEL,
  shortManagerName,
  shortReleaseId,
  UNCERTAINTY_LABEL,
} from './format.ts';
import { PivotIssuerButton, TickerPivotBar } from './pivot-bar.tsx';
import { keepSnapshotData, usePinnedRelease, type ExhibitWarningFilter, type WorkspaceSearch } from './state.ts';
import { FilterChipBar } from './ui/filter-chip-bar.tsx';
import { StatCard } from './ui/metrics.tsx';

const rootApi = getRouteApi('__root__');
const SEARCH_DEBOUNCE_MS = 250;

const UNCERTAINTY_OPTIONS: { value: CampaignUncertaintyState | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'certain', label: 'Complete state' },
  { value: 'uncertain_amendment_target', label: 'Incremental only' },
];

const EXHIBIT_WARNING_OPTIONS: { value: ExhibitWarningFilter | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'true', label: 'With warnings' },
  { value: 'false', label: 'Clean exhibits' },
];

const EXHIBIT_WARNING_LABEL: Record<ExhibitWarningFilter, string> = {
  true: 'With warnings',
  false: 'Clean exhibits',
};

/** Filter options name each withheld reason, since the list filter matches one status at a time. */
const THESIS_FILTER_LABEL: Record<CampaignExtractionStatus, string> = {
  citations_valid: 'Verified',
  pending_extraction: 'Pending review',
  withheld_extraction_failed: 'Withheld: unverified',
  withheld_input_too_large: 'Withheld: too long',
  skipped_empty_scope: 'No text in scope',
};

const THESIS_OPTIONS: { value: CampaignExtractionStatus | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  ...(Object.keys(THESIS_FILTER_LABEL) as CampaignExtractionStatus[]).map((value) => ({
    value,
    label: THESIS_FILTER_LABEL[value],
  })),
];

/** Filings in disclosure order: SEC acceptance instant, then amendment number, then accession. */
export function sortFilings(filings: readonly CampaignFiling[]): CampaignFiling[] {
  return [...filings].sort((a, b) => {
    const ta = Date.parse(a.edgarAcceptanceTime);
    const tb = Date.parse(b.edgarAcceptanceTime);
    const byTime = Number.isNaN(ta) || Number.isNaN(tb) ? a.edgarAcceptanceTime.localeCompare(b.edgarAcceptanceTime) : ta - tb;
    return byTime || a.amendmentNo - b.amendmentNo || a.accession.localeCompare(b.accession);
  });
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export function CampaignsWorkspace(): ReactElement {
  const search: WorkspaceSearch = rootApi.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { capturedReleaseId, setCapturedReleaseId } = usePinnedRelease();

  const setSearch = (patch: Partial<WorkspaceSearch>) =>
    void navigate({ to: '.', search: (prev: WorkspaceSearch) => ({ ...prev, ...patch }), replace: true, resetScroll: false });

  // --- Search box: local draft, debounced into the URL ------------------------
  const [draft, setDraft] = useState(search.q ?? '');
  const [highlightedKey, setHighlightedKey] = useState<string>();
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

  // --- Campaign list against the pinned snapshot ------------------------------
  const urlReleaseId = search.releaseId;
  const params: CampaignsQueryOptions = {
    releaseId: urlReleaseId ?? capturedReleaseId ?? undefined,
    q: search.q,
    uncertaintyState: search.uncertainty,
    hasExhibitWarning: search.exhibitWarning,
    extractionStatus: search.thesis,
    issuer: search.issuer,
  };
  const campaigns = useQuery<CampaignsResult>({
    queryKey: ['campaigns', params],
    queryFn: ({ signal }) => fetchCampaigns(params, signal),
    placeholderData: (previous) => keepSnapshotData(previous, params.releaseId),
    refetchInterval: (query) => (query.state.data?.kind === 'no_release' ? 30_000 : false),
  });
  const result: CampaignsResult | undefined = campaigns.data;

  const [lastOk, setLastOk] = useState<ApiEnvelope<CampaignsListData> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || campaigns.isPlaceholderData) return;
    setLastOk(result.envelope);
    if (!urlReleaseId && capturedReleaseId === null) {
      // Pin the first snapshot we read so later filters and drill-downs stay consistent.
      queryClient.setQueryData(['campaigns', { ...params, releaseId: result.envelope.releaseId }], result);
      setCapturedReleaseId(result.envelope.releaseId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, campaigns.isPlaceholderData, urlReleaseId, capturedReleaseId]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const envelope = result?.kind === 'ok'
    ? result.envelope
    : conflict && lastOk?.releaseId === params.releaseId && params.releaseId === conflict.requestedReleaseId ? lastOk : null;

  const isRefreshingLatest = !urlReleaseId && capturedReleaseId === null && campaigns.isFetching;

  const refreshToLatest = () => {
    if (isRefreshingLatest) return;
    queryClient.removeQueries({
      queryKey: ['campaigns'],
      predicate: (query) => (query.queryKey[1] as CampaignsQueryOptions | undefined)?.releaseId === undefined,
    });
    setCapturedReleaseId(null);
    if (urlReleaseId) setSearch({ releaseId: undefined });
    void queryClient.invalidateQueries({ queryKey: ['release', 'current'] });
  };

  const filters = [
    { label: 'Search', value: search.q && `“${search.q}”`, remove: () => { setDraft(''); setSearch({ q: undefined }); } },
    { label: 'Evidence scope', value: search.uncertainty && UNCERTAINTY_LABEL[search.uncertainty], remove: () => setSearch({ uncertainty: undefined }) },
    { label: 'Exhibits', value: search.exhibitWarning && EXHIBIT_WARNING_LABEL[search.exhibitWarning], remove: () => setSearch({ exhibitWarning: undefined }) },
    { label: 'Thesis', value: search.thesis && THESIS_FILTER_LABEL[search.thesis], remove: () => setSearch({ thesis: undefined }) },
  ];
  const hasFilters = filters.some(({ value }) => value);
  const resetFilters = () => {
    setDraft('');
    pushedQ.current = undefined;
    setSearch({ q: undefined, uncertainty: undefined, exhibitWarning: undefined, thesis: undefined });
  };

  // --- Render ------------------------------------------------------------------
  if (result?.kind === 'no_release') return <NoReleaseCard />;

  const rows = envelope?.data.campaigns ?? [];
  const verified = rows.filter((row) => row.extractionStatus === 'citations_valid' && row.catalystCount > 0);
  const preview = verified.find((row) => row.campaignKey === (search.campaign ?? highlightedKey)) ?? verified[0];

  return (
    <div className="workspace campaigns">
      <div className="workspace__primary">
        <section className="page-heading">
          <h1>13D Campaigns</h1>
          <p>
            Track activist stakes, changes in purpose and evidence across Schedule 13D amendments.
          </p>
        </section>

        {search.issuer && (
          <TickerPivotBar
            issuerCik={search.issuer}
            activePillar="13d"
            releaseId={envelope?.releaseId ?? params.releaseId}
            returnTo={search.returnTo}
            onClear={() => setSearch({ issuer: undefined, returnTo: undefined, campaign: undefined })}
          />
        )}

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
              . Your search, filters and selected campaign are kept.
            </div>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        )}

        {envelope && <CampaignKpis summary={envelope.data.summary} />}

        <div className="toolbar" role="search">
          <SearchField
            label="Search campaigns"
            placeholder="Issuer, ticker, CIK or activist"
            value={draft}
            onChange={setDraft}
          />
          <FilterSelect
            label="Evidence scope"
            options={UNCERTAINTY_OPTIONS}
            value={search.uncertainty}
            onChange={(value) => setSearch({ uncertainty: value })}
          />
          <FilterSelect
            label="Exhibit warnings"
            options={EXHIBIT_WARNING_OPTIONS}
            value={search.exhibitWarning}
            onChange={(value) => setSearch({ exhibitWarning: value })}
          />
          <FilterSelect
            label="Thesis"
            options={THESIS_OPTIONS}
            value={search.thesis}
            onChange={(value) => setSearch({ thesis: value })}
          />
          <PinnedSnapshot onReturn={refreshToLatest} />
        </div>

        {hasFilters && rows.length > 0 && <FilterChipBar filters={filters} onClear={resetFilters} />}

        {envelope ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={campaigns.isFetching}
            >
              {formatCount(rows.length)} {rows.length === 1 ? 'campaign' : 'campaigns'} shown
            </ResultsMeta>
            {rows.length > 0 ? (
              <CampaignTable
                campaigns={rows}
                selectedKey={search.campaign ?? preview?.campaignKey}
                onSelect={(campaignKey) => {
                  setHighlightedKey(campaignKey);
                  setSearch({ campaign: campaignKey });
                }}
              />
            ) : hasFilters ? (
              <FilterChipBar filters={filters} onClear={resetFilters} emptyTitle="No campaigns match these filters" />
            ) : search.issuer ? (
              <div className="empty-card" data-testid="empty-issuer">
                <h2>No Schedule 13D campaigns for this issuer</h2>
                <p>
                  This snapshot has no Schedule 13D filings from the tracked activists for this issuer. Try another pillar
                  above.
                </p>
              </div>
            ) : (
              <div className="empty-card" data-testid="empty-no-campaigns">
                <h2>No Schedule 13D campaigns in this snapshot</h2>
                <p>
                  This snapshot does not include any Schedule 13D filings from the tracked activists yet. Campaign
                  timelines, ownership and amendment changes will appear here once 13D coverage is published.
                </p>
              </div>
            )}
          </>
        ) : campaigns.isError ? (
          <div className="empty-card" role="alert">
            <h2>Campaigns could not be loaded</h2>
            <p>{campaigns.error.message}</p>
            <button type="button" className="button" onClick={() => void campaigns.refetch()}>
              Try again
            </button>
          </div>
        ) : conflict ? (
          <div className="empty-card" data-testid="empty-release-expired">
            <h2>Snapshot no longer available</h2>
            <p>
              Snapshot {shortReleaseId(conflict.requestedReleaseId)} is no longer retained.
              Load the latest snapshot to view current campaigns with your filters kept.
            </p>
            <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={refreshToLatest}>
              {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
            </button>
          </div>
        ) : campaigns.isPending ? (
          <div className="empty-card empty-card--loading" role="status" aria-busy="true">
            Loading campaigns…
          </div>
        ) : null}

        {preview && envelope && !conflict && (
          <ThesisPreview
            campaignKey={preview.campaignKey}
            releaseId={envelope.releaseId}
            onOpen={() => setSearch({ campaign: preview.campaignKey })}
          />
        )}

        {search.campaign && envelope && (
          <CampaignDetailPanel
            key={search.campaign}
            campaignKey={search.campaign}
            releaseId={envelope.releaseId}
            isRefreshingLatest={isRefreshingLatest}
            onLoadLatest={refreshToLatest}
            onClose={() => setSearch({ campaign: undefined })}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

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

function ExhibitQualityBadge({ quality }: { quality: ExhibitParseQuality }) {
  return (
    <span
      className={`badge badge--quality badge--quality-${EXHIBIT_QUALITY_TONE[quality]}`}
      data-exhibit-quality={quality}
    >
      {EXHIBIT_QUALITY_LABEL[quality]}
    </span>
  );
}

function ScopeBadge({ state }: { state: CampaignUncertaintyState }) {
  return (
    <span className={`badge badge--scope badge--scope-${state}`} data-testid="badge-scope">
      {UNCERTAINTY_LABEL[state]}
    </span>
  );
}

function LegacyBadge() {
  return (
    <span className="badge badge--legacy" data-testid="badge-pre-xml-legacy">
      {PRE_XML_LEGACY_LABEL}
    </span>
  );
}

function SwitchBadge({ children = '13G → 13D' }: { children?: ReactNode }) {
  return (
    <span className="badge badge--switch" data-testid="badge-13g-switch">
      {children}
    </span>
  );
}

function ExtractionStatusBadge({ status }: { status: CampaignExtractionStatus }) {
  return (
    <span
      className={`badge badge--extraction badge--extraction-${EXTRACTION_STATUS_TONE[status]}`}
      data-testid="badge-thesis"
      data-extraction-status={status}
    >
      {EXTRACTION_STATUS_LABEL[status]}
    </span>
  );
}

function catalystCountLabel(count: number): string {
  if (count === 0) return 'No catalysts stated';
  return `${formatCount(count)} ${count === 1 ? 'catalyst' : 'catalysts'}`;
}

function CampaignKpis({ summary }: { summary: CampaignsListData['summary'] }) {
  const cells = [
    { label: 'Total campaigns', value: summary.totalCampaigns },
    { label: 'Complete state', value: summary.certainCount },
    { label: 'Incremental / uncertain', value: summary.uncertainCount },
    { label: 'Pre-XML legacy', value: summary.preXmlLegacyCount },
    { label: '13G → 13D switches', value: summary.switchFrom13gCount },
    { label: 'Exhibit warnings', value: summary.withExhibitWarningsCount },
  ];
  return (
    <dl className="kpis" aria-label="Campaign summary">
      {cells.map((cell) => (
        <StatCard key={cell.label} label={cell.label} value={formatCount(cell.value)} />
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Campaign list
// ---------------------------------------------------------------------------

function CampaignTable({
  campaigns,
  selectedKey,
  onSelect,
}: {
  campaigns: CampaignSummary[];
  selectedKey: string | undefined;
  onSelect: (campaignKey: string) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, campaignKey: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(campaignKey);
    }
  };
  return (
    <div className="table-frame">
      <table className="evidence-table campaign-table">
        <thead>
          <tr>
            <th scope="col">Latest filed</th>
            <th scope="col">Issuer</th>
            <th scope="col">Lead activist</th>
            <th scope="col">Filings</th>
            <th scope="col">Evidence scope</th>
            <th scope="col">Exhibits</th>
            <th scope="col">Thesis</th>
            <th scope="col">
              <span className="visually-hidden">Source</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map((campaign) => {
            const selected = campaign.campaignKey === selectedKey;
            const warnings = [...new Set(campaign.exhibitWarnings)];
            return (
              <tr
                key={campaign.campaignKey}
                data-testid="campaign-row"
                tabIndex={0}
                aria-haspopup="dialog"
                aria-selected={selected}
                className={selected ? 'is-selected' : undefined}
                onClick={() => onSelect(campaign.campaignKey)}
                onKeyDown={(event) => onKeyDown(event, campaign.campaignKey)}
              >
                <td data-label="Latest filed" className="tabular nowrap">{formatFiledDate(campaign.latestFilingDate)}</td>
                <td>
                  <div className="issuer">{campaign.issuerName}</div>
                  <div className="subtle mono">
                    {campaign.ticker ? `${campaign.ticker} · ` : ''}CIK {campaign.issuerCik}{' '}
                    <PivotIssuerButton
                      pathname="/campaigns"
                      issuerCik={campaign.issuerCik}
                      label={campaign.ticker ?? campaign.issuerName}
                    />
                  </div>
                </td>
                <td data-label="Lead activist">{campaign.leadActivistName}</td>
                <td data-label="Filings">
                  <div className="nowrap">
                    <span>{formatFormLabel(campaign.latestFormType, campaign.latestAmendmentNo)}</span>
                    <span className="subtle">
                      {' '}
                      · {formatCount(campaign.filingCount)} {campaign.filingCount === 1 ? 'filing' : 'filings'}
                    </span>
                  </div>
                  {campaign.has13gSwitch && (
                    <div className="cell-badges">
                      <SwitchBadge />
                    </div>
                  )}
                </td>
                <td data-label="Evidence scope">
                  <div className="cell-badges">
                    <ScopeBadge state={campaign.uncertaintyState} />
                    {campaign.preXmlLegacyBase && <LegacyBadge />}
                  </div>
                </td>
                <td data-label="Exhibits">
                  <div className="tabular">{formatCount(campaign.exhibitCount)}</div>
                  {warnings.length > 0 && (
                    <div className="cell-badges">
                      {warnings.map((quality) => (
                        <ExhibitQualityBadge key={quality} quality={quality} />
                      ))}
                    </div>
                  )}
                </td>
                <td data-label="Thesis" data-testid="campaign-thesis-cell">
                  <ExtractionStatusBadge status={campaign.extractionStatus} />
                  {campaign.extractionStatus === 'citations_valid' && (
                    <div className="subtle nowrap catalyst-count">{catalystCountLabel(campaign.catalystCount)}</div>
                  )}
                </td>
                <td className="nowrap">
                  <EdgarLink url={campaign.latestEdgarUrl} label="SEC EDGAR ↗" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NoReleaseCard() {
  return (
    <div className="onboarding" data-testid="empty-no-release">
      <h1>No filing snapshot has been published yet</h1>
      <p>
        13D campaigns are read from a published snapshot of SEC filings. Once one is built, campaigns, amendment
        changes and ownership will appear here automatically.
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
// Campaign detail
// ---------------------------------------------------------------------------

type DetailTab = 'diff' | 'evidence' | 'filings' | 'exhibits';

function useCampaignDetail(campaignKey: string, releaseId: string) {
  return useQuery({
    queryKey: ['campaign', campaignKey, releaseId],
    queryFn: ({ signal }) => fetchCampaignDetail(campaignKey, { releaseId }, signal),
  });
}

function ThesisPreview({ campaignKey, releaseId, onOpen }: {
  campaignKey: string;
  releaseId: string;
  onOpen: () => void;
}) {
  const { data } = useCampaignDetail(campaignKey, releaseId);
  if (data?.kind !== 'ok') return null;
  const { campaign, extraction, currentActiveEvidence, historyParagraphs } = data.envelope.data;
  const lead = extraction.catalysts[0];
  if (extraction.status !== 'citations_valid' || !lead) return null;
  const citation = lead.paragraphIds[0];
  const paragraph = currentActiveEvidence.find((p) => p.id === citation) ?? historyParagraphs.find((p) => p.id === citation);
  return (
    <section className="thesis-preview" aria-label="Thesis preview">
      <div className="thesis-panel__head">
        <h2>{shortManagerName(campaign.leadActivistName)}’s thesis</h2>
        <span className="badge">{CATALYST_TYPE_LABEL[lead.catalystType]}</span>
        <span className="badge">{ACTION_STANCE_LABEL[lead.actionStance]}</span>
      </div>
      <p>{lead.summary}</p>
      <footer>
        {citation && <span className="subtle">{formatParagraphCitation(paragraph, citation)}</span>}
        <button type="button" className="button" onClick={onOpen}>Compare amendments →</button>
      </footer>
    </section>
  );
}

function CampaignDetailPanel({
  campaignKey,
  releaseId,
  isRefreshingLatest,
  onLoadLatest,
  onClose,
}: {
  campaignKey: string;
  releaseId: string;
  isRefreshingLatest: boolean;
  onLoadLatest: () => void;
  onClose: () => void;
}) {
  const detail = useCampaignDetail(campaignKey, releaseId);
  const result = detail.data;

  let body: ReactElement;
  if (result?.kind === 'ok') {
    body = <CampaignDetailBody detail={result.envelope.data} />;
  } else if (result?.kind === 'not_found') {
    body = (
      <DetailMessage title="This campaign is not in the current snapshot">
        <p>It may have been removed or regrouped in a newer snapshot. Choose another campaign from the list.</p>
      </DetailMessage>
    );
  } else if (result?.kind === 'evicted') {
    body = (
      <DetailMessage title="Snapshot no longer available">
        <p>The snapshot this campaign was read from has been replaced. Load the latest snapshot to continue.</p>
        <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={onLoadLatest}>
          {isRefreshingLatest ? 'Loading latest…' : 'Load latest snapshot'}
        </button>
      </DetailMessage>
    );
  } else if (result?.kind === 'no_release') {
    body = (
      <DetailMessage title="No snapshot published">
        <p>{result.message}</p>
      </DetailMessage>
    );
  } else if (detail.isError) {
    body = (
      <DetailMessage title="This campaign could not be loaded">
        <p>{detail.error.message}</p>
        <button type="button" className="button" onClick={() => void detail.refetch()}>
          Try again
        </button>
      </DetailMessage>
    );
  } else {
    body = (
      <div className="empty-card empty-card--loading" role="status" aria-busy="true">
        Loading campaign…
      </div>
    );
  }

  return (
    <DetailPanel
      label="Campaign detail"
      closeLabel="Close campaign detail"
      testId="campaign-detail"
      contentClassName="campaign-detail"
      onClose={onClose}
      wide
    >
      <PinnedSnapshot onReturn={onLoadLatest} />
      {body}
    </DetailPanel>
  );
}

function DetailMessage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="campaign-detail__message" role="status">
      <div className="campaign-detail__message-head">
        <h2>{title}</h2>
      </div>
      {children}
    </div>
  );
}

function CampaignDetailBody({ detail }: { detail: CampaignDetail }) {
  const { campaign } = detail;
  const filings = sortFilings(detail.filings);
  const exhibitCount = filings.reduce((total, filing) => total + filing.exhibits.length, 0);
  const [tab, setTab] = useState<DetailTab>('diff');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const inspectParagraph = (paragraphId: string) => {
    setHighlightedId(paragraphId);
    setTab('evidence');
  };

  const tabs: { id: DetailTab; label: string }[] = [
    { id: 'diff', label: 'Item 4 changes' },
    {
      id: 'evidence',
      label: `Evidence (${formatCount(detail.currentActiveEvidence.length)} current · ${formatCount(detail.historyParagraphs.length)} history)`,
    },
    { id: 'filings', label: `Filings & ownership (${formatCount(filings.length)})` },
    { id: 'exhibits', label: `Exhibits (${formatCount(exhibitCount)})` },
  ];

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = tabs.findIndex((item) => item.id === tab);
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
    setTab(next.id);
    document.getElementById(`campaign-tab-${next.id}`)?.focus();
  };

  return (
    <>
      <header className="campaign-detail__header">
        <div>
          <div className="drawer__eyebrow">Schedule 13D campaign</div>
          <h2>{campaign.issuerName}</h2>
          <div className="campaign-detail__ids subtle mono">
            {campaign.ticker ? `${campaign.ticker} · ` : ''}CIK {campaign.issuerCik}
          </div>
          <div className="campaign-detail__activist">
            Lead activist: <strong>{campaign.leadActivistName}</strong>
          </div>
          <div className="cell-badges">
            <ScopeBadge state={campaign.uncertaintyState} />
            {campaign.has13gSwitch && <SwitchBadge>13G → 13D switch</SwitchBadge>}
            {campaign.preXmlLegacyBase && <LegacyBadge />}
          </div>
        </div>
        <div className="campaign-detail__actions">
          <EdgarLink url={campaign.latestEdgarUrl} label="View latest filing on SEC EDGAR ↗" />
        </div>
      </header>

      {campaign.uncertaintyState === 'uncertain_amendment_target' && (
        <UncertaintyCallout campaign={campaign} filings={filings} />
      )}

      <ThesisPanel detail={detail} onInspect={inspectParagraph} />

      <div className="detail-tabs" role="tablist" aria-label="Campaign sections">
        {tabs.map((item) => (
          <button
            key={item.id}
            id={`campaign-tab-${item.id}`}
            type="button"
            role="tab"
            className="detail-tabs__tab"
            aria-selected={tab === item.id}
            aria-controls={`campaign-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
            onKeyDown={onTabKeyDown}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div
        className="detail-panel"
        role="tabpanel"
        id={`campaign-panel-${tab}`}
        aria-labelledby={`campaign-tab-${tab}`}
      >
        {tab === 'diff' && <Item4DiffView filings={filings} />}
        {tab === 'evidence' && <EvidenceScope detail={detail} filings={filings} highlightedId={highlightedId} />}
        {tab === 'filings' && <FilingTimeline filings={filings} />}
        {tab === 'exhibits' && <ExhibitList filings={filings} />}
      </div>
    </>
  );
}

function UncertaintyCallout({ campaign, filings }: { campaign: CampaignSummary; filings: CampaignFiling[] }) {
  let lastCertainIndex = -1;
  for (let i = 0; i < filings.length; i++) {
    if (filings[i]?.uncertaintyStateAfter === 'certain') lastCertainIndex = i;
  }
  const trigger = filings
    .slice(lastCertainIndex + 1)
    .find(
      (filing) =>
        filing.classificationBranch === 'indeterminate' ||
        (filing.classificationBranch === 'partial_restatement' && filing.resolvedTargetParagraphId === null),
    );
  return (
    <div className="callout callout--uncertain" role="note" data-testid="uncertainty-callout">
      <h3>Current evidence is limited to verified incremental additions</h3>
      <ul>
        {trigger && (
          <li>
            {formatFormLabel(trigger.formType, trigger.amendmentNo)}, filed {formatFiledDate(trigger.filingDate)}, changed
            earlier disclosure text, but the paragraph it replaced could not be identified with certainty.
          </li>
        )}
        {campaign.preXmlLegacyBase && (
          <li>
            The campaign began before December 2024, when Schedule 13D cover pages were first filed in structured form,
            so its original baseline cannot be verified line by line.
          </li>
        )}
        {!trigger && !campaign.preXmlLegacyBase && (
          <li>An earlier amendment's target paragraph could not be determined with certainty.</li>
        )}
      </ul>
      <p>
        Until the filer submits a full restatement, Current Active Evidence shows only paragraphs verified as new
        additions. Earlier paragraphs are preserved in Permanent History and marked as unverified prior state.
      </p>
    </div>
  );
}

// --- Extracted thesis ------------------------------------------------------------

const EMPTY_SCOPE_MESSAGE = 'No verified Item 4 or exhibit text was available to summarize for this campaign.';
const PENDING_MESSAGE =
  'Automated catalyst extraction has not been run for this campaign yet. Review Item 4 changes and filing evidence below.';
const NO_CATALYSTS_MESSAGE = 'No specific activist catalysts or proposals were stated in the verified filing text.';
const INCREMENTAL_NOTE =
  'Extracted strictly from verified incremental amendment text; unverified prior baseline paragraphs were excluded.';

function ThesisPanel({ detail, onInspect }: { detail: CampaignDetail; onInspect: (paragraphId: string) => void }) {
  const { extraction, campaign } = detail;
  const { status } = extraction;
  const paragraphs = new Map<string, CampaignParagraph>();
  for (const paragraph of [...detail.historyParagraphs, ...detail.currentActiveEvidence]) paragraphs.set(paragraph.id, paragraph);

  let body: ReactNode;
  if (status === 'citations_valid') {
    body = (
      <>
        {campaign.extractionScope === 'incremental_amendment_only' && (
          <p className="thesis-panel__note" data-testid="thesis-incremental-note">
            {INCREMENTAL_NOTE}
          </p>
        )}
        {extraction.catalysts.length > 0 ? (
          <ol className="catalyst-list">
            {extraction.catalysts.map((catalyst, index) => (
              <CatalystCard key={index} catalyst={catalyst} paragraphs={paragraphs} onInspect={onInspect} />
            ))}
          </ol>
        ) : (
          <p className="thesis-panel__message">{NO_CATALYSTS_MESSAGE}</p>
        )}
      </>
    );
  } else if (status === 'pending_extraction') {
    body = <p className="thesis-panel__message">{PENDING_MESSAGE}</p>;
  } else if (status === 'skipped_empty_scope') {
    body = <p className="thesis-panel__message">{EMPTY_SCOPE_MESSAGE}</p>;
  } else {
    body = (
      <p className="thesis-panel__message">{extraction.withheldReason?.trim() || EXTRACTION_WITHHELD_FALLBACK[status]}</p>
    );
  }

  return (
    <section
      className={`thesis-panel thesis-panel--${EXTRACTION_STATUS_TONE[status]}`}
      aria-labelledby="thesis-panel-title"
      data-testid="campaign-thesis"
    >
      <div className="thesis-panel__head">
        <h3 id="thesis-panel-title">Thesis &amp; catalysts</h3>
        <ExtractionStatusBadge status={status} />
        {status === 'citations_valid' && (
          <span className="thesis-panel__meta subtle">
            {catalystCountLabel(extraction.catalysts.length)}
            {extraction.extractedAt && <> · Extracted {formatDateTime(extraction.extractedAt)}</>}
          </span>
        )}
      </div>
      {body}
    </section>
  );
}

function CatalystCard({
  catalyst,
  paragraphs,
  onInspect,
}: {
  catalyst: ThesisCatalyst;
  paragraphs: ReadonlyMap<string, CampaignParagraph>;
  onInspect: (paragraphId: string) => void;
}) {
  return (
    <li className="catalyst-card" data-testid="catalyst-card">
      <div className="catalyst-card__labels">
        <span className="badge badge--catalyst" data-testid="catalyst-type">
          {CATALYST_TYPE_LABEL[catalyst.catalystType]}
        </span>
        <span className={`badge badge--stance badge--stance-${catalyst.actionStance}`} data-testid="catalyst-stance">
          {ACTION_STANCE_LABEL[catalyst.actionStance]}
        </span>
      </div>
      <p className="catalyst-card__summary">{catalyst.summary}</p>
      <ul className="citation-chips" aria-label="Cited filing text">
        {catalyst.paragraphIds.map((paragraphId) => {
          const paragraph = paragraphs.get(paragraphId);
          const label = formatParagraphCitation(paragraph, paragraphId);
          return (
            <li key={paragraphId} className="citation-chip" data-testid="catalyst-citation">
              {paragraph ? (
                <button
                  type="button"
                  className="citation-chip__inspect"
                  title={`${snippet(paragraph.text)}\n\nCitation ${paragraphId}`}
                  aria-label={`Show cited text: ${label}`}
                  onClick={() => onInspect(paragraphId)}
                >
                  {label}
                </button>
              ) : (
                <span className="citation-chip__label" title={`Citation ${paragraphId}`}>
                  {label}
                </span>
              )}
              {paragraph?.edgarUrl && <EdgarLink url={paragraph.edgarUrl} label="SEC EDGAR ↗" />}
            </li>
          );
        })}
      </ul>
    </li>
  );
}

function snippet(text: string, max = 220): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// --- Evidence: current vs history -------------------------------------------

function sortParagraphs(paragraphs: readonly CampaignParagraph[], filings: CampaignFiling[]): CampaignParagraph[] {
  const rank = new Map(filings.map((filing, index) => [filing.accession, index]));
  return [...paragraphs].sort(
    (a, b) =>
      (rank.get(a.filingAccession) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.filingAccession) ?? Number.MAX_SAFE_INTEGER) ||
      (a.sourceKind === 'item4' ? 0 : 1) - (b.sourceKind === 'item4' ? 0 : 1) ||
      a.exhibitSeq.localeCompare(b.exhibitSeq, 'en', { numeric: true }) ||
      a.pageNum - b.pageNum ||
      a.blockIndex - b.blockIndex,
  );
}

function EvidenceScope({
  detail,
  filings,
  highlightedId,
}: {
  detail: CampaignDetail;
  filings: CampaignFiling[];
  highlightedId: string | null;
}) {
  const uncertain = detail.campaign.uncertaintyState === 'uncertain_amendment_target';
  const current = sortParagraphs(detail.currentActiveEvidence, filings);
  const history = sortParagraphs(detail.historyParagraphs, filings);
  const currentIds = new Set(current.map((paragraph) => paragraph.id));

  useEffect(() => {
    if (!highlightedId) return;
    document.getElementById(paragraphAnchorId(highlightedId))?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [highlightedId]);
  return (
    <div className="evidence-scope" data-testid="evidence-scope-section">
      <section className="evidence-scope__panel" data-testid="current-evidence" aria-labelledby="current-evidence-title">
        <h3 id="current-evidence-title">Current Active Evidence ({formatCount(current.length)})</h3>
        {uncertain && (
          <p className="evidence-scope__note">
            Showing verified incremental additions only — unverified prior base paragraphs are separated into Permanent
            History.
          </p>
        )}
        {current.length > 0 ? (
          <ol className="paragraph-list">
            {current.map((paragraph) => (
              <ParagraphCard
                key={paragraph.id}
                paragraph={paragraph}
                showState={false}
                anchor
                highlighted={paragraph.id === highlightedId}
              />
            ))}
          </ol>
        ) : (
          <p className="subtle">No paragraphs are currently verified for this campaign.</p>
        )}
      </section>
      <section className="evidence-scope__panel" data-testid="permanent-history" aria-labelledby="permanent-history-title">
        <h3 id="permanent-history-title">Permanent History ({formatCount(history.length)})</h3>
        <p className="evidence-scope__note evidence-scope__note--plain">
          Every paragraph ever disclosed in this campaign, oldest first. Nothing is deleted when an amendment replaces it.
        </p>
        {history.length > 0 ? (
          <ol className="paragraph-list">
            {history.map((paragraph) => (
              <ParagraphCard
                key={paragraph.id}
                paragraph={paragraph}
                showState
                anchor={!currentIds.has(paragraph.id)}
                highlighted={paragraph.id === highlightedId}
              />
            ))}
          </ol>
        ) : (
          <p className="subtle">No paragraphs recorded yet.</p>
        )}
      </section>
    </div>
  );
}

/** DOM id of a paragraph card; a paragraph listed twice is anchored once (current evidence first). */
function paragraphAnchorId(paragraphId: string): string {
  return `evidence-para-${paragraphId}`;
}

function ParagraphCard({
  paragraph,
  showState,
  anchor = false,
  highlighted = false,
}: {
  paragraph: CampaignParagraph;
  showState: boolean;
  anchor?: boolean;
  highlighted?: boolean;
}) {
  return (
    <li
      id={anchor ? paragraphAnchorId(paragraph.id) : undefined}
      className={`paragraph paragraph--${paragraph.state}${highlighted ? ' paragraph--highlighted' : ''}`}
      data-testid="evidence-paragraph"
      data-state={paragraph.state}
      data-highlighted={highlighted || undefined}
    >
      <div className="paragraph__meta">
        <span title="Citation ID">
          {paragraph.id}
        </span>
        <span className="mono">{paragraph.filingAccession}</span>
        <span>{PARAGRAPH_SOURCE_LABEL[paragraph.sourceKind]}</span>
        <span>p{paragraph.pageNum}</span>
        {showState && (
          <span className={`badge badge--state badge--state-${paragraph.state}`} data-testid="paragraph-state">
            {paragraphStateLabel(paragraph.state, paragraph.supersededByAccession)}
          </span>
        )}
        {!isCleanExhibitQuality(paragraph.parseQuality) && <ExhibitQualityBadge quality={paragraph.parseQuality} />}
      </div>
      <p className="paragraph__text">{paragraph.text}</p>
      {paragraph.edgarUrl && <EdgarLink url={paragraph.edgarUrl} label="Source on SEC EDGAR ↗" />}
    </li>
  );
}

// --- Filing timeline & ownership ----------------------------------------------

function FilingTimeline({ filings }: { filings: CampaignFiling[] }) {
  return (
    <ol className="timeline" data-testid="filing-timeline">
      {filings.map((filing) => (
        <li key={filing.accession} className="timeline__item" data-testid="timeline-filing">
          <div className="timeline__head">
            <div>
              <span className="timeline__form">{formatFormLabel(filing.formType, filing.amendmentNo)}</span>{' '}
              <span className={`badge badge--branch badge--branch-${filing.classificationBranch}`}>
                {AMENDMENT_BRANCH_LABEL[filing.classificationBranch]}
              </span>
            </div>
            <EdgarLink url={filing.edgarUrl} />
          </div>
          <dl className="timeline__facts">
            <div>
              <dt>Filed</dt>
              <dd className="tabular">{formatFiledDate(filing.filingDate)}</dd>
            </div>
            <div>
              <dt>Accepted by SEC</dt>
              <dd className="tabular">{formatDateTime(filing.edgarAcceptanceTime)}</dd>
            </div>
            <div>
              <dt>Accession</dt>
              <dd className="mono">{filing.accession}</dd>
            </div>
            <div>
              <dt>Evidence scope after filing</dt>
              <dd>{UNCERTAINTY_LABEL[filing.uncertaintyStateAfter]}</dd>
            </div>
          </dl>
          {filing.classificationReason && (
            <p className="timeline__note">
              <span className="subtle">Classification note: </span>
              {filing.classificationReason}
            </p>
          )}
          <OwnershipTable filing={filing} />
        </li>
      ))}
    </ol>
  );
}

function OwnershipTable({ filing }: { filing: CampaignFiling }) {
  if (filing.reportingPersons.length === 0) {
    return <p className="subtle">No reporting persons are listed on this filing's cover pages.</p>;
  }
  return (
    <div className="ownership">
      <div className="table-frame" role="region" aria-label="Reporting persons" tabIndex={0}>
        <table className="evidence-table ownership-table" aria-label={`Reporting persons, ${formatFormLabel(filing.formType, filing.amendmentNo)}`}>
          <thead>
            <tr>
              <th scope="col">Reporting person</th>
              <th scope="col">CIK</th>
              <th scope="col" className="num">
                Shares beneficially owned
              </th>
              <th scope="col" className="num">
                % of class
              </th>
              <th scope="col" className="num">
                Sole voting
              </th>
              <th scope="col" className="num">
                Shared voting
              </th>
            </tr>
          </thead>
          <tbody>
            {filing.reportingPersons.map((person, index) => (
              <tr key={`${person.cik ?? person.name}-${index}`} data-testid="reporting-person-row">
                <td data-label="Reporting person">{person.name}</td>
                <td data-label="CIK" className="mono">{person.cik ?? '—'}</td>
                <td data-label="Shares beneficially owned" className="num tabular">{formatShares(person.aggregateAmountBeneficiallyOwned)}</td>
                <td data-label="% of class" className="num tabular">{formatPercent(person.percentOfClass)}</td>
                <td data-label="Sole voting" className="num tabular">{formatShares(person.soleVotingPower)}</td>
                <td data-label="Shared voting" className="num tabular">{formatShares(person.sharedVotingPower)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="ownership__note subtle">Reported per filing entity; joint holdings may overlap and are not summed.</p>
    </div>
  );
}

// --- Exhibits -------------------------------------------------------------------

function exhibitQualities(exhibit: FilingExhibit): { quality: ExhibitParseQuality; pages: number[] }[] {
  const out: { quality: ExhibitParseQuality; pages: number[] }[] = [];
  const pagesFor = (quality: ExhibitParseQuality): number[] =>
    quality === 'unresolved_scanned_page'
      ? exhibit.unresolvedScannedPages
      : quality === 'local_complex_layout_fallback'
        ? exhibit.complexFallbackPages
        : [];
  out.push({ quality: exhibit.parseQuality, pages: pagesFor(exhibit.parseQuality) });
  // Page-level issues can sit under a different overall grade; surface them explicitly too.
  for (const quality of ['unresolved_scanned_page', 'local_complex_layout_fallback'] as const) {
    if (quality !== exhibit.parseQuality && pagesFor(quality).length > 0) out.push({ quality, pages: pagesFor(quality) });
  }
  return out;
}

function ExhibitList({ filings }: { filings: CampaignFiling[] }) {
  const exhibits = filings.flatMap((filing) => filing.exhibits.map((exhibit) => ({ filing, exhibit })));
  if (exhibits.length === 0) {
    return (
      <div data-testid="campaign-exhibits">
        <p className="subtle">No exhibits were attached to this campaign's filings.</p>
      </div>
    );
  }
  return (
    <div className="table-frame" role="region" aria-label="Campaign exhibits" tabIndex={0} data-testid="campaign-exhibits">
      <table className="evidence-table exhibit-table">
        <thead>
          <tr>
            <th scope="col">Filing</th>
            <th scope="col">Exhibit</th>
            <th scope="col" className="num">
              Pages
            </th>
            <th scope="col">Text quality</th>
            <th scope="col">
              <span className="visually-hidden">Source</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {exhibits.map(({ filing, exhibit }) => (
            <tr key={`${exhibit.accession}-${exhibit.sequence}`} data-testid="exhibit-row">
              <td data-label="Filing" className="nowrap">
                <div>{formatFormLabel(filing.formType, filing.amendmentNo)}</div>
                <div className="subtle tabular">{formatFiledDate(filing.filingDate)}</div>
              </td>
              <td data-label="Exhibit">
                <div>
                  <span className="exhibit-doctype">{exhibit.docType}</span>{' '}
                  <span className="subtle">{exhibit.filename}</span>
                </div>
                {exhibit.description && <div>{exhibit.description}</div>}
              </td>
              <td data-label="Pages" className="num tabular">{exhibit.totalPages === null ? '—' : formatCount(exhibit.totalPages)}</td>
              <td data-label="Text quality">
                <div className="quality-stack">
                  {exhibitQualities(exhibit).map(({ quality, pages }) => (
                    <div key={quality} className="quality-stack__item">
                      <ExhibitQualityBadge quality={quality} />
                      {pages.length > 0 && <span className="page-note tabular">{formatPages(pages)}</span>}
                    </div>
                  ))}
                </div>
              </td>
              <td data-label="Source" className="nowrap">
                <EdgarLink url={exhibit.edgarUrl} label="View exhibit on SEC EDGAR ↗" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
