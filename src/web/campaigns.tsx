import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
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
import { FilterGroup, FilterSelect, PinnedSnapshot, ResultsMeta, SearchField, NoReleaseCard, ReplacedCard, NO_FILINGS } from './filters.tsx';
import { Icon } from './icons.tsx';
import { Item4DiffView, diffSelection } from './diff-view.tsx';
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
  paragraphStateLabel,
  PRE_XML_LEGACY_LABEL,
  shortManagerName,
  shortReleaseId,
  UNCERTAINTY_LABEL,
  plural,
} from './format.ts';
import { PivotIssuerButton, TickerPivotBar, tickerPivotQuery } from './pivot-bar.tsx';
import { useSearchDraft, useSetSearch } from './search.ts';
import { ServerError, snapshotQuery, useSnapshotList, type ViewLoader } from './snapshot.tsx';
import { usePinnedRelease, type DetailTab, type ExhibitWarningFilter, type WorkspaceSearch } from './state.ts';
import { EdgarLink } from './ui/edgar-link.tsx';
import { FilterChipBar } from './ui/filter-chip-bar.tsx';
import { LoadingTable } from './ui/loading-table.tsx';
import { StatCard } from './ui/metrics.tsx';
import { ParagraphText } from './ui/paragraph-text.tsx';

const rootApi = getRouteApi('__root__');

const UNCERTAINTY_OPTIONS: { value: CampaignUncertaintyState | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'certain', label: 'Item 4 complete' },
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

const COLUMNS = ['Latest filed', 'Issuer', 'Lead activist', 'Filings', 'Evidence scope', 'Exhibits', 'Thesis'];

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

const campaignsParams = (search: WorkspaceSearch, releaseId: string | undefined): CampaignsQueryOptions => ({
  releaseId,
  q: search.q,
  uncertaintyState: search.uncertainty,
  hasExhibitWarning: search.exhibitWarning,
  extractionStatus: search.thesis,
  issuer: search.issuer,
});

const campaignsQuery = (params: CampaignsQueryOptions) =>
  snapshotQuery<CampaignsResult>(params.releaseId, ['campaigns', params], (signal) => fetchCampaigns(params, signal));

const campaignQuery = (campaignKey: string, releaseId: string) =>
  snapshotQuery(releaseId, ['campaign', campaignKey, releaseId], (signal) => fetchCampaignDetail(campaignKey, { releaseId }, signal));

/** The campaign whose thesis is summarized under the list: the chosen one if it has a verified thesis, or the first that does. */
function previewCampaign(rows: CampaignsListData['campaigns'], chosenKey: string | undefined) {
  const verified = rows.filter((row) => row.extractionStatus === 'citations_valid' && row.catalystCount > 0);
  return verified.find((row) => row.campaignKey === chosenKey) ?? verified[0];
}

/** Drops a citation or a comparison that this version of the campaign no longer has. */
function keepSelections(search: WorkspaceSearch, { extraction, filings, historyParagraphs, currentActiveEvidence }: CampaignDetail): WorkspaceSearch {
  const has = (accession?: string) => filings.some((filing) => filing.accession === accession);
  const cited = extraction.catalysts.some(({ paragraphIds }) => paragraphIds.includes(search.citation!))
    && [...historyParagraphs, ...currentActiveEvidence].some(({ id }) => id === search.citation);
  const next = { ...search };
  if (!cited) delete next.citation;
  if (!has(search.base) || !has(search.compare)) {
    delete next.base;
    delete next.compare;
  }
  return Object.keys(next).length === Object.keys(search).length ? search : next;
}

export const loadCampaigns: ViewLoader = async (search, releaseId, read) => {
  const [list, detail] = await Promise.all([
    read(campaignsQuery(campaignsParams(search, releaseId))),
    search.campaign && read(campaignQuery(search.campaign, releaseId)),
    search.issuer && read(tickerPivotQuery(search.issuer, releaseId)),
  ]);
  const next = !detail ? search : detail.kind === 'not_found' ? { ...search, campaign: undefined } : keepSelections(search, detail.envelope.data);
  const preview = previewCampaign(list.envelope.data.campaigns, next.campaign);
  if (preview && preview.campaignKey !== next.campaign) await read(campaignQuery(preview.campaignKey, releaseId));
  return next;
};

export function CampaignsWorkspace(): ReactElement {
  const search: WorkspaceSearch = rootApi.useSearch();
  const setSearch = useSetSearch();
  const { latest, withheld } = usePinnedRelease();
  const { loading: isRefreshingLatest, load: refreshToLatest } = latest;

  const [highlighted, setHighlighted] = useState<{ releaseId: string | undefined; campaignKey: string }>();
  const { draft, type, clear } = useSearchDraft(search.q, setSearch);

  // --- Campaign list against the pinned snapshot ------------------------------
  const campaigns = useSnapshotList((releaseId) => campaignsQuery(campaignsParams(search, releaseId)));
  const { result } = campaigns;

  const [lastOk, setLastOk] = useState<ApiEnvelope<CampaignsListData> | null>(null);
  useEffect(() => {
    if (result?.kind !== 'ok' || campaigns.isPlaceholderData) return;
    setLastOk(result.envelope);
  }, [result, campaigns.isPlaceholderData]);

  const conflict = result?.kind === 'evicted' ? result.conflict : null;
  const envelope = result?.kind === 'ok'
    ? result.envelope
    : conflict && lastOk?.releaseId === latest.shown && latest.shown === conflict.requestedReleaseId ? lastOk : null;

  const filters = [
    { label: 'Search', value: search.q && `“${search.q}”`, remove: () => { clear(); setSearch({ q: undefined }); } },
    { label: 'Evidence scope', value: search.uncertainty && scopeLabel(search.uncertainty), remove: () => setSearch({ uncertainty: undefined }) },
    { label: 'Exhibits', value: search.exhibitWarning && EXHIBIT_WARNING_LABEL[search.exhibitWarning], remove: () => setSearch({ exhibitWarning: undefined }) },
    { label: 'Thesis', value: search.thesis && THESIS_FILTER_LABEL[search.thesis], remove: () => setSearch({ thesis: undefined }) },
  ];
  const hasFilters = filters.some(({ value }) => value);
  const resetFilters = () => {
    clear();
    setSearch({ q: undefined, uncertainty: undefined, exhibitWarning: undefined, thesis: undefined });
  };

  // --- Render ------------------------------------------------------------------
  if (withheld || result?.kind === 'no_release') return <NoReleaseCard />;

  const rows = envelope?.data.campaigns ?? [];
  const preview = previewCampaign(rows, search.campaign ?? (highlighted?.releaseId === latest.shown ? highlighted?.campaignKey : undefined));

  return (
    <div className="workspace campaigns">
      <div className="workspace__primary">
        <section className="page-heading">
          <h1>13D campaigns</h1>
          <p>
            Track activist stakes, changes in purpose and evidence across Schedule 13D amendments.
          </p>
        </section>

        {search.issuer && (
          <TickerPivotBar
            issuerCik={search.issuer}
            activePillar="13d"
            releaseId={envelope?.releaseId ?? latest.shown}
            returnTo={search.returnTo}
            onClear={() => setSearch({ issuer: undefined, returnTo: undefined, campaign: undefined })}
          />
        )}

        {conflict && <ReplacedCard loading={isRefreshingLatest} onLoad={refreshToLatest} />}

        {envelope ? <CampaignKpis summary={envelope.data.summary} />
          : campaigns.isPending && <details className="campaign-summary" aria-hidden="true"><summary>&nbsp;</summary></details>}

        <div className="toolbar" role="search">
          <SearchField
            label="Search campaigns"
            placeholder="Issuer, ticker, CIK or activist"
            value={draft}
            onChange={type}
          />
          <FilterGroup
            label="Evidence scope"
            options={UNCERTAINTY_OPTIONS}
            value={search.uncertainty}
            onChange={(value) => setSearch({ uncertainty: value })}
          />
          <FilterGroup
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
          {!conflict && <PinnedSnapshot />}
        </div>

        {hasFilters && rows.length > 0 && <FilterChipBar filters={filters} onClear={resetFilters} />}

        {envelope ? (
          <>
            <ResultsMeta
              builtAt={envelope.builtAt}
              updating={campaigns.isFetching}
            >
              {plural(rows.length, 'campaign', 'campaigns')} shown
            </ResultsMeta>
            {rows.length > 0 ? (
              <CampaignTable
                campaigns={rows}
                selectedKey={search.campaign}
                onSelect={(campaignKey) => {
                  setHighlighted({ releaseId: latest.shown, campaignKey });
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
            <ServerError retry={() => void campaigns.refetch()} />
          </div>
        ) : conflict ? null : campaigns.isPending ? (
          <>
            <div className="results-meta" aria-hidden="true">&nbsp;</div>
            <LoadingTable label="Loading campaigns…" columns={COLUMNS} />
          </>
        ) : null}

        {preview && envelope && !conflict && (
          <ThesisPreview
            campaignKey={preview.campaignKey}
            releaseId={envelope.releaseId}
            label={search.campaign || highlighted ? undefined
              : preview === rows[0] ? 'Latest campaign' : 'Latest campaign with a verified thesis'}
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

function ExhibitQualityBadge({ quality }: { quality: ExhibitParseQuality }) {
  const { sourceMode } = usePinnedRelease();
  const sampleLabel = quality === 'unresolved_scanned_page' ? 'Scanned page'
    : quality === 'unresolved_image_only_exhibit' ? 'Image-only exhibit' : undefined;
  return (
    <span
      className={`badge badge--quality badge--quality-${EXHIBIT_QUALITY_TONE[quality]}`}
      data-exhibit-quality={quality}
    >
      {sourceMode === 'sample_fixtures' && sampleLabel ? sampleLabel : EXHIBIT_QUALITY_LABEL[quality]}
    </span>
  );
}

function scopeLabel(state: CampaignUncertaintyState) {
  return state === 'certain' ? 'Item 4 complete' : UNCERTAINTY_LABEL[state];
}

function ScopeBadge({ state }: { state: CampaignUncertaintyState }) {
  return (
    <span className={`badge badge--scope badge--scope-${state}`} data-testid="badge-scope">
      {scopeLabel(state)}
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
  const { sourceMode } = usePinnedRelease();
  const verified = sourceMode === 'sample_fixtures' ? 'Verified sample citations' : 'Verified citations';
  return (
    <span
      className={`badge badge--extraction badge--extraction-${EXTRACTION_STATUS_TONE[status]}`}
      data-testid="badge-thesis"
      data-extraction-status={status}
    >
      {status === 'citations_valid' ? verified : EXTRACTION_STATUS_LABEL[status]}
    </span>
  );
}

function catalystCountLabel(count: number): string {
  if (count === 0) return 'No catalysts stated';
  return plural(count, 'catalyst', 'catalysts');
}

function CampaignKpis({ summary }: { summary: CampaignsListData['summary'] }) {
  const cells = [
    { label: 'Total campaigns', value: summary.totalCampaigns },
    { label: 'Item 4 complete', value: summary.certainCount },
    { label: 'Incremental / uncertain', value: summary.uncertainCount },
    { label: 'Pre-XML legacy', value: summary.preXmlLegacyCount },
    { label: '13G → 13D switches', value: summary.switchFrom13gCount },
    { label: 'Exhibit warnings', value: summary.withExhibitWarningsCount },
  ];
  return (
    <details className="campaign-summary">
      <summary>
        All issuers: {plural(summary.totalCampaigns, 'campaign', 'campaigns')}, {formatCount(summary.withExhibitWarningsCount)} with exhibit warnings
      </summary>
      <dl className="kpis" aria-label="Campaign summary">
        {cells.map((cell) => (
          <StatCard key={cell.label} label={cell.label} value={formatCount(cell.value)} />
        ))}
      </dl>
    </details>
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
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  onSelect(campaign.campaignKey);
                }}
                onKeyDown={(event) => onKeyDown(event, campaign.campaignKey)}
              >
                <td data-label="Latest filed" className="tabular nowrap">{formatFiledDate(campaign.latestFilingDate)}</td>
                <td>
                  <div className="issuer result-name">{campaign.issuerName}</div>
                  <div className="subtle mono">
                    {campaign.ticker ? `${campaign.ticker}, ` : ''}CIK {campaign.issuerCik}{' '}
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
                      , {plural(campaign.filingCount, 'filing', 'filings')}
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
                  <Icon name="right" size={16} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Campaign detail
// ---------------------------------------------------------------------------

function ThesisPreview({ campaignKey, releaseId, label, onOpen }: {
  campaignKey: string;
  releaseId: string;
  label: string | undefined;
  onOpen: () => void;
}) {
  const { sourceMode } = usePinnedRelease();
  const { data } = useQuery(campaignQuery(campaignKey, releaseId));
  if (data?.kind !== 'ok') return null;
  const { campaign, extraction, currentActiveEvidence, historyParagraphs } = data.envelope.data;
  const lead = extraction.catalysts[0];
  if (extraction.status !== 'citations_valid' || !lead) return null;
  const citation = lead.paragraphIds[0];
  const paragraph = currentActiveEvidence.find((p) => p.id === citation) ?? historyParagraphs.find((p) => p.id === citation);
  return (
    <section className="thesis-preview" aria-label="Thesis preview">
      {label && <p className="subtle thesis-preview__label">{label}</p>}
      <div className="thesis-panel__head">
        <h2>{shortManagerName(campaign.leadActivistName)}’s thesis for {campaign.issuerName}</h2>
        {sourceMode === 'sample_fixtures' && <span className="subtle">Sample thesis</span>}
        <span className="badge">{CATALYST_TYPE_LABEL[lead.catalystType]}</span>
        <span className="badge">{ACTION_STANCE_LABEL[lead.actionStance]}</span>
      </div>
      {campaign.extractionScope === 'incremental_amendment_only' && <p className="subtle">{INCREMENTAL_NOTE}</p>}
      <p>{lead.summary}</p>
      <footer>
        {citation && <span className="subtle">{formatParagraphCitation(paragraph, citation)}</span>}
        <button type="button" className="button" onClick={onOpen}>
          {campaign.filingCount > 1 ? 'Compare amendments' : 'View campaign'}
        </button>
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
  const detail = useQuery(campaignQuery(campaignKey, releaseId));
  const result = detail.data;

  let body: ReactElement;
  if (result?.kind === 'ok') {
    body = <CampaignDetailBody key={releaseId} detail={result.envelope.data} />;
  } else if (result?.kind === 'not_found') {
    body = (
      <DetailMessage title="This campaign is not in the current snapshot">
        <p>It may have been removed or regrouped in a newer snapshot. Choose another campaign from the list.</p>
      </DetailMessage>
    );
  } else if (result?.kind === 'evicted') {
    body = (
      <DetailMessage title="This version of the data is no longer available">
        <p>Your search and filters are kept.</p>
        <button type="button" className="button button--primary" disabled={isRefreshingLatest} onClick={onLoadLatest}>
          {isRefreshingLatest ? 'Loading latest…' : 'Load latest data'}
        </button>
      </DetailMessage>
    );
  } else if (result?.kind === 'no_release') {
    body = (
      <DetailMessage title={NO_FILINGS}>
        <p>This page checks again every 30 seconds.</p>
      </DetailMessage>
    );
  } else if (detail.isError) {
    body = (
      <DetailMessage title="This campaign could not be loaded">
        <ServerError retry={() => void detail.refetch()} />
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
      label="13D campaign"
      subject={result?.kind === 'ok' ? result.envelope.data.campaign.issuerName : undefined}
      closeLabel="Close campaign detail"
      testId="campaign-detail"
      contentClassName="campaign-detail"
      onClose={onClose}
      wide
    >
      <PinnedSnapshot />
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

type Inspection = { paragraphId: string; trigger: HTMLButtonElement; jump: boolean };
type InspectParagraph = (paragraphId: string, trigger: HTMLButtonElement) => void;

function CampaignDetailBody({ detail }: { detail: CampaignDetail }) {
  const { campaign } = detail;
  // In the release's own order, which the evidence was built from.
  const { filings } = detail;
  const exhibitCount = filings.reduce((total, filing) => total + filing.exhibits.length, 0);
  const search = rootApi.useSearch();
  // Everything chosen inside the open panel replaces, so one Back closes it.
  const changeSearch = useSetSearch();
  const setSearch = (patch: Partial<WorkspaceSearch>) => changeSearch(patch, { replace: true });
  const tab = search.tab ?? 'diff';
  const setTab = (tab: DetailTab) => setSearch({ tab });
  const comparison = diffSelection(filings, search, setSearch);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const lastJump = useRef<Inspection | null>(null);

  const inspectParagraph: InspectParagraph = (paragraphId, trigger) => {
    setInspection({ paragraphId, trigger, jump: true });
    setSearch({ tab: 'evidence', citation: paragraphId });
  };

  // Resolve links only through actual inspect buttons, including history-only citations.
  useEffect(() => {
    const paragraphId = search.citation;
    if (!paragraphId) {
      setInspection(null);
      return;
    }
    const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>('.campaign-detail [data-citation]'))
      .find((button) => button.dataset.citation === paragraphId);
    setInspection((prior) => {
      if (!trigger) return null;
      if (prior && prior.paragraphId === paragraphId && prior.trigger.isConnected) return prior;
      return { paragraphId, trigger, jump: tab === 'evidence' };
    });
  }, [search.citation, detail, tab]);

  // A fresh activation moves focus once. Restoring another tab must not steal focus later.
  useLayoutEffect(() => {
    if (!inspection || inspection === lastJump.current || inspection.paragraphId !== search.citation) return;
    if (!inspection.jump || tab !== 'evidence') return;
    lastJump.current = inspection;
    const target = document.getElementById(paragraphAnchorId(inspection.paragraphId));
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
  }, [inspection, search.citation, tab]);

  const tabs: { id: DetailTab; label: string }[] = [
    { id: 'diff', label: 'Item 4 changes' },
    {
      id: 'evidence',
      label: `Evidence (${formatCount(detail.currentActiveEvidence.length)} current, ${formatCount(detail.historyParagraphs.length)} history)`,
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
          <h2>{campaign.issuerName}</h2>
          <div className="campaign-detail__ids subtle mono">
            {campaign.ticker ? `${campaign.ticker}, ` : ''}CIK {campaign.issuerCik}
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
        {tab === 'diff' && <Item4DiffView filings={filings} {...comparison} />}
        {tab === 'evidence' && <EvidenceScope detail={detail} filings={filings} inspection={inspection} />}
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
        filing.classificationBranch === 'initial' ||
        (filing.classificationBranch === 'partial_restatement' && filing.resolvedTargetParagraphId === null),
    );
  return (
    <div className="callout callout--uncertain" role="note" data-testid="uncertainty-callout">
      <h3>Current evidence is limited to verified incremental additions</h3>
      <ul>
        {trigger && (
          <li>
            {formatFormLabel(trigger.formType, trigger.amendmentNo)}, filed {formatFiledDate(trigger.filingDate)}, leaves it
            unclear which disclosure text still applies. The reason is under Filings &amp; ownership.
          </li>
        )}
        {campaign.preXmlLegacyBase && (
          <li>
            The campaign began before December 2024, when Schedule 13D cover pages were first filed in structured form,
            so its original baseline cannot be verified line by line.
          </li>
        )}
        {!trigger && !campaign.preXmlLegacyBase && (
          <li>An earlier filing leaves it unclear which disclosure text still applies.</li>
        )}
      </ul>
      <p>
        Until the filer submits a full restatement, Current active evidence shows only paragraphs verified as new
        additions. Earlier paragraphs are preserved in Permanent history and marked as unverified prior state.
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

function ThesisPanel({ detail, onInspect }: { detail: CampaignDetail; onInspect: InspectParagraph }) {
  const { extraction, campaign } = detail;
  const { status } = extraction;
  const paragraphs = new Map<string, CampaignParagraph>();
  for (const paragraph of [...detail.historyParagraphs, ...detail.currentActiveEvidence]) paragraphs.set(paragraph.id, paragraph);

  let body: ReactNode;
  if (status === 'citations_valid') {
    body = (
      <>
        {campaign.exhibitWarnings.length > 0 && (
          <p className="thesis-panel__note">
            Citations were checked against readable text only. See Exhibits for warnings about source quality.
          </p>
        )}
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
            {extraction.extractedAt && <>, extracted {formatDateTime(extraction.extractedAt)}</>}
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
  onInspect: InspectParagraph;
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
                  data-citation={paragraphId}
                  title={`${snippet(paragraph.text)}\n\nCitation ${paragraphId}`}
                  aria-label={`Show cited text: ${label}`}
                  onClick={(event) => onInspect(paragraphId, event.currentTarget)}
                >
                  {label}
                </button>
              ) : (
                <span className="citation-chip__label" title={`Citation ${paragraphId}`}>
                  {label}, text unavailable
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

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? `${flat.slice(0, 219)}…` : flat;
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
  inspection,
}: {
  detail: CampaignDetail;
  filings: CampaignFiling[];
  inspection: Inspection | null;
}) {
  const uncertain = detail.campaign.uncertaintyState === 'uncertain_amendment_target';
  const current = sortParagraphs(detail.currentActiveEvidence, filings);
  const history = sortParagraphs(detail.historyParagraphs, filings);
  const currentIds = new Set(current.map((paragraph) => paragraph.id));

  return (
    <div className="evidence-scope" data-testid="evidence-scope-section">
      <section className="evidence-scope__panel" data-testid="current-evidence" aria-labelledby="current-evidence-title">
        <h3 id="current-evidence-title">Current active evidence ({formatCount(current.length)})</h3>
        {uncertain && (
          <p className="evidence-scope__note">
            Showing verified incremental additions only. Unverified prior base paragraphs are separated into Permanent
            history.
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
                origin={paragraph.id === inspection?.paragraphId ? inspection.trigger : null}
              />
            ))}
          </ol>
        ) : (
          <p className="subtle">No paragraphs are currently verified for this campaign.</p>
        )}
      </section>
      <section className="evidence-scope__panel" data-testid="permanent-history" aria-labelledby="permanent-history-title">
        <h3 id="permanent-history-title">Permanent history ({formatCount(history.length)})</h3>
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
                origin={paragraph.id === inspection?.paragraphId ? inspection.trigger : null}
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
  anchor,
  origin,
}: {
  paragraph: CampaignParagraph;
  showState: boolean;
  anchor: boolean;
  origin: HTMLButtonElement | null;
}) {
  const highlighted = origin !== null;
  const quoteId = useId();
  const state = paragraphStateLabel(paragraph.state, paragraph.supersededByAccession);
  const location = showState ? `Permanent history, ${state}` : 'Current evidence';
  const label = formatParagraphCitation(paragraph, paragraph.id);
  return (
    <li
      id={anchor ? paragraphAnchorId(paragraph.id) : undefined}
      tabIndex={anchor && highlighted ? -1 : undefined}
      aria-label={anchor && highlighted ? `${location}, ${label}, filing ${paragraph.filingAccession}` : undefined}
      aria-describedby={anchor && highlighted ? quoteId : undefined}
      className={`paragraph paragraph--${paragraph.state}${highlighted ? ' paragraph--highlighted' : ''}`}
      data-testid="evidence-paragraph"
      data-state={paragraph.state}
      data-highlighted={highlighted || undefined}
    >
      <div className="paragraph__meta">
        <span>{label}</span>
        <span className="mono">{paragraph.filingAccession}</span>
        {paragraph.sourceKind !== 'item4' && <span>{paragraph.sourceKind === 'exhibit_pdf' ? 'PDF' : 'HTML'}</span>}
        {showState && (
          <span className={`badge badge--state badge--state-${paragraph.state}`} data-testid="paragraph-state">
            {state}
          </span>
        )}
        {!isCleanExhibitQuality(paragraph.parseQuality) && <ExhibitQualityBadge quality={paragraph.parseQuality} />}
      </div>
      <ParagraphText id={quoteId} text={paragraph.text} />
      {paragraph.edgarUrl && <EdgarLink url={paragraph.edgarUrl} label="Source on SEC EDGAR ↗" />}
      {anchor && origin && (
        <button
          type="button"
          className="button paragraph__return"
          onClick={() => {
            origin.focus({ preventScroll: true });
            origin.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
          }}
        >
          Return to citation
        </button>
      )}
      <details className="paragraph__id subtle">
        <summary>Citation ID</summary>
        <span className="mono">{paragraph.id}</span>
      </details>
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
              <dd className="tabular">
                {/* What the parser fills in when the filing gives no time. */}
                {filing.edgarAcceptanceTime === `${filing.filingDate}T00:00:00Z` ? 'Time not known' : formatDateTime(filing.edgarAcceptanceTime)}
              </dd>
            </div>
            <div>
              <dt>Accession</dt>
              <dd className="mono">{filing.accession}</dd>
            </div>
            <div>
              <dt>Evidence scope after filing</dt>
              <dd>{scopeLabel(filing.uncertaintyStateAfter)}</dd>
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
