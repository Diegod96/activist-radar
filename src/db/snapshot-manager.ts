/**
 * Read side of the release pipeline backed by Postgres (`pg.Pool`) or local PGlite.
 *
 * Every table is explicitly qualified as `activist_radar.<table>`. Every read is one SQL statement:
 * a statement sees a single snapshot, so concurrent publishes and pruning never tear it, and it costs
 * one network round trip where a transaction with several queries costs one per step.
 */
import {
  AmendmentTransitionSchema,
  CampaignDetailSchema,
  CampaignExtractionSchema,
  CampaignParagraphSchema,
  CampaignSummarySchema,
  CampaignsListDataSchema,
  ClusterOfficerSummarySchema,
  ClustersListDataSchema,
  FilingExhibitSchema,
  Form4AttributedTradeSchema,
  Form4ClusterDetailSchema,
  Form4ClusterSummarySchema,
  Form4ReconciliationRecordSchema,
  Form13fFilingAuditSchema,
  Form13fManagerSummarySchema,
  Form13fOverlapEdgeSummarySchema,
  Form13fPositionSchema,
  ManagerHoldingsDetailSchema,
  NoReleasePublishedError,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  OverviewItemSchema,
  ReportingPersonSchema,
  ReleaseEvictedError,
  TickerPivot13fHolderSchema,
  TickerPivotDataSchema,
  type AmendmentTransition,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignExtraction,
  type CampaignFiling,
  type CampaignParagraph,
  type CampaignSummary,
  type CampaignDetailQueryOptions,
  type CampaignsListData,
  type CampaignsQueryOptions,
  type ClusterDetailQueryOptions,
  type ClusterWindow,
  type ClustersListData,
  type ClusterOfficerSummary,
  type ClustersQueryOptions,
  type FilingExhibit,
  type Form4AttributedTrade,
  type Form4ClusterDetail,
  type Form4ClusterSummary,
  type Form4ReconciliationRecord,
  type Form13fFilingAudit,
  type Form13fManagerSummary,
  type Form13fOverlapEdgeSummary,
  type Form13fPosition,
  type ManagerHoldingsDetail,
  type ManagerHoldingsQueryOptions,
  type OverlapEdgeDetail,
  type OverlapEdgeDetailQueryOptions,
  type OverlapListData,
  type OverlapQueryOptions,
  type OverviewData,
  type OverviewItem,
  type OverviewQueryOptions,
  type ReportingPerson,
  type SnapshotReaderInterface,
  type TickerPivot13fHolder,
  type TickerPivotData,
  type TickerPivotQueryOptions,
} from '../shared/contracts.ts';
import { GuestReleaseSchema, RestoreIdSchema, type GuestRelease } from '../shared/publication.ts';
import { openDatabase, type DatabaseHandle } from './pg-client.ts';

interface SnapshotManagerOptions {
  releasesDir?: string;
  databaseUrl?: string;
  /**
   * Set: protected reads, only through `guest_releases`. Omitted: a local or sample database that never admitted a
   * baseline. Empty or malformed: refused. Chosen once here, and neither path falls back to the other. See the reader
   * boundary in publication.ts.
   */
  restoreId?: string;
  /** Kept for compatibility with existing callers; Postgres reads are always live. */
  pollIntervalMs?: number;
}

type Row = Record<string, unknown>;

/**
 * Resolves the releases a guest may read and the selected one: `$1` when it is among them, or the current one when null.
 * `source` is the only place a release ID may come from. Without a current release nothing is selected.
 */
const selectedReleaseCtes = (source: string) => `
  permitted AS (SELECT * FROM ${source}),
  pointer AS (
    SELECT c.release_id AS current_release_id, prev.release_id AS previous_release_id
    FROM permitted c LEFT JOIN permitted prev ON prev.slot = 'previous' AND prev.release_id <> c.release_id
    WHERE c.slot = 'current'
  ),
  selected AS (
    SELECT r.* FROM pointer p JOIN permitted r ON r.release_id = coalesce($1::TEXT, p.current_release_id)
    LIMIT 1
  )`;

/** The selected release's ID, for use inside a `ReadPlan`. */
const RELEASE = '(SELECT release_id FROM selected)';

/** Adds a parameter to the statement and returns its placeholder. */
type AddParam = (value: unknown) => string;

/** Result sets to read together, keyed by name. */
interface ReadPlan<K extends string> {
  /** Lookups that several sets share. */
  ctes?: string;
  sets: Record<K, string>;
  /** A set that can reach megabytes. It streams as ordinary rows, which is faster than one large JSON value. */
  streamed?: K;
}

type ResultSets<K extends string> = Record<K, Row[]>;

/**
 * Combines a plan into one statement. The first row carries the release and every other set as a JSON
 * array; the streamed set's rows follow. Each set keeps the order of its own query: the streamed set is
 * numbered straight over its ordered subquery, so don't join anything at that level. No set is read when
 * the requested release is gone.
 */
function buildReadSql<K extends string>(source: string, { ctes, sets, streamed }: ReadPlan<K>): string {
  const columns = Object.entries<string>(sets)
    .filter(([name]) => name !== streamed)
    .map(([name, sql]) => `CASE WHEN s.release_id IS NOT NULL THEN (SELECT json_agg(result_row) FROM (${sql}) result_row) END AS "set_${name}"`);
  const header = `
    SELECT ${[
      'p.current_release_id AS header_current_id',
      'p.previous_release_id AS header_previous_id',
      's.release_id AS header_release_id',
      's.built_at AS header_built_at',
      's.source_mode AS header_source_mode',
      's.filing_coverage AS header_filing_coverage',
      's.served_sequence AS header_served_sequence',
      ...columns,
    ].join(',\n')}
    FROM pointer p LEFT JOIN selected s ON TRUE`;
  const withSql = `WITH ${selectedReleaseCtes(source)}${ctes ? `, ${ctes}` : ''}`;
  if (!streamed) return `${withSql} ${header}`;
  return `${withSql}
    SELECT * FROM (${header}) header
    FULL JOIN (
      SELECT row_number() OVER () AS streamed_order, ordered.* FROM (${sets[streamed]}) ordered
      WHERE EXISTS (SELECT 1 FROM selected)
    ) streamed ON FALSE
    ORDER BY streamed_order ASC NULLS FIRST`;
}

const SUMMARY_SQL = `
  SELECT
    COUNT(*)::INTEGER AS total_items,
    (COUNT(*) FILTER (WHERE status = 'verified'))::INTEGER AS verified_count,
    (COUNT(*) FILTER (WHERE status = 'withheld'))::INTEGER AS withheld_count,
    (COUNT(*) FILTER (WHERE pillar = '13d'))::INTEGER AS d13,
    (COUNT(*) FILTER (WHERE pillar = 'form4'))::INTEGER AS form4,
    (COUNT(*) FILTER (WHERE pillar = '13f'))::INTEGER AS f13
  FROM activist_radar.overview_items
  WHERE release_id = ${RELEASE}`;

const ITEM_COLUMNS =
  'id, issuer_cik, ticker, issuer_name, pillar, headline, filed_at, status, withheld_reason, edgar_url';

export class SnapshotManager implements SnapshotReaderInterface {
  private readonly options: SnapshotManagerOptions;
  private db: DatabaseHandle | null = null;
  private openPromise: Promise<DatabaseHandle> | null = null;
  private cachedRetainedIds: string[] = [];
  private closed = false;

  constructor(options: SnapshotManagerOptions) {
    RestoreIdSchema.optional().parse(options.restoreId);
    // A copy, so nobody can switch the path after it was validated.
    this.options = { ...options };
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    await this.ensureDb();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    await this.readRow(null, () => ({ sets: {} }));
  }

  async getCurrentInfo(): Promise<GuestRelease | null> {
    return this.closed ? null : this.readInfo(null);
  }

  async getReleaseInfo(releaseId: string): Promise<GuestRelease | null> {
    return this.closed ? null : this.readInfo(releaseId);
  }

  getRetainedReleaseIds(): string[] {
    return [...this.cachedRetainedIds];
  }

  async getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>> {
    return this.read(options?.releaseId, (param) => overviewPlan(param, options), toOverview);
  }

  async getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>> {
    return this.read(options?.releaseId, (param) => campaignsPlan(param, options), toCampaigns);
  }

  async getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null> {
    return found(await this.read(options?.releaseId, (param) => campaignDetailPlan(param, campaignKey), toCampaignDetail));
  }

  async getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>> {
    const window = options?.window ?? '14d';
    return this.read(options?.releaseId, (param) => clustersPlan(param, window, options), (sets) => toClusters(sets, window));
  }

  async getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null> {
    return found(await this.read(options?.releaseId, (param) => clusterDetailPlan(param, clusterId), toClusterDetail));
  }

  async getOverlap(options?: OverlapQueryOptions): Promise<ApiEnvelope<OverlapListData>> {
    return this.read(options?.releaseId, (param) => overlapPlan(param, options), (sets) => toOverlap(sets, options));
  }

  async getOverlapEdgeDetail(
    edgeId: string,
    options?: OverlapEdgeDetailQueryOptions,
  ): Promise<ApiEnvelope<OverlapEdgeDetail> | null> {
    const commonStockOnly = Boolean(options?.commonStockOnly);
    return found(
      await this.read(options?.releaseId, (param) => overlapEdgeDetailPlan(param, edgeId, commonStockOnly), toOverlapEdgeDetail),
    );
  }

  async getManagerHoldings(
    managerCik: string,
    options?: ManagerHoldingsQueryOptions,
  ): Promise<ApiEnvelope<ManagerHoldingsDetail> | null> {
    return found(
      await this.read(
        options?.releaseId,
        (param) => managerHoldingsPlan(param, managerCik, options),
        (sets) => toManagerHoldings(sets, Boolean(options?.commonStockOnly)),
      ),
    );
  }

  async getTickerPivot(
    issuerCik: string,
    options?: TickerPivotQueryOptions,
  ): Promise<ApiEnvelope<TickerPivotData> | null> {
    return found(
      await this.read(
        options?.releaseId,
        (param) => tickerPivotPlan(param, issuerCik, options),
        (sets) => toTickerPivot(sets, issuerCik),
      ),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const db = this.db ?? (this.openPromise ? await this.openPromise.catch(() => null) : null);
    this.db = null;
    this.openPromise = null;
    await db?.close();
  }

  private async ensureDb(): Promise<DatabaseHandle> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    if (this.db) return this.db;
    if (!this.openPromise) {
      this.openPromise = openDatabase({
        databaseUrl: this.options.databaseUrl,
        releasesDir: this.options.releasesDir,
      }).then((handle) => {
        if (this.closed) {
          void handle.close();
          throw new Error('SnapshotManager is closed');
        }
        this.db = handle;
        return handle;
      });
    }
    return this.openPromise;
  }

  /** Runs one statement; null when no release may be read, `release: null` when the requested one may not. */
  private async readRow<K extends string>(
    requestedReleaseId: string | null,
    buildPlan: (param: AddParam) => ReadPlan<K>,
  ): Promise<{ currentReleaseId: string; release: GuestRelease | null; sets: ResultSets<K> } | null> {
    const params: unknown[] = [requestedReleaseId];
    const param: AddParam = (value) => `$${params.push(value)}`;
    const { restoreId } = this.options;
    const source = restoreId === undefined
      ? 'activist_radar.unprotected_legacy_releases'
      : `activist_radar.guest_releases(${param(restoreId)})`;
    const plan = buildPlan(param);
    const db = await this.ensureDb();
    const [header, ...streamedRows] = await db.withConnection((conn) => conn.query(buildReadSql(source, plan), params));
    if (!header) {
      this.cachedRetainedIds = [];
      return null;
    }
    const currentReleaseId = String(header.header_current_id);
    const previousReleaseId = header.header_previous_id;
    this.cachedRetainedIds = previousReleaseId === null ? [currentReleaseId] : [currentReleaseId, String(previousReleaseId)];
    return {
      currentReleaseId,
      release:
        header.header_release_id === null
          ? null
          : GuestReleaseSchema.parse({
              releaseId: header.header_release_id,
              builtAt: header.header_built_at,
              sourceMode: header.header_source_mode,
              filingCoverage: header.header_filing_coverage,
              servedSequence: header.header_served_sequence,
            }),
      sets: Object.fromEntries(
        Object.keys(plan.sets).map((name) => [
          name,
          name === plan.streamed ? streamedRows : jsonArray(header[`set_${name}`]),
        ]),
      ) as ResultSets<K>,
    };
  }

  private async readInfo(releaseId: string | null): Promise<GuestRelease | null> {
    return (await this.readRow(releaseId, () => ({ sets: {} })))?.release ?? null;
  }

  private async read<K extends string, T>(
    requestedReleaseId: string | undefined,
    buildPlan: (param: AddParam) => ReadPlan<K>,
    toData: (sets: ResultSets<K>) => T,
  ): Promise<ApiEnvelope<T>> {
    const result = await this.readRow(requestedReleaseId || null, buildPlan);
    if (!result) throw new NoReleasePublishedError();
    if (!result.release) throw new ReleaseEvictedError(requestedReleaseId!, result.currentReleaseId);
    const { releaseId, builtAt } = result.release;
    return { releaseId, builtAt, data: toData(result.sets) };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Turns an envelope around missing data into the null that routes answer with 404. */
function found<T>(envelope: ApiEnvelope<T | null>): ApiEnvelope<T> | null {
  return envelope.data === null ? null : { ...envelope, data: envelope.data };
}

function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  const parsed: unknown = JSON.parse(String(value));
  return Array.isArray(parsed) ? parsed : [];
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function groupBy<T>(entries: ReadonlyArray<readonly [string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, value] of entries) {
    const list = out.get(key);
    if (list) list.push(value);
    else out.set(key, [value]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase 0: Overview
// ---------------------------------------------------------------------------

function overviewPlan(param: AddParam, options: OverviewQueryOptions | undefined): ReadPlan<'summary' | 'items'> {
  const where: string[] = [`release_id = ${RELEASE}`];

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = param(q);
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0 OR strpos(lower(headline), ${p}) > 0)`,
    );
  }
  if (options?.pillar) {
    where.push(`pillar = ${param(options.pillar)}`);
  }
  if (options?.status) {
    where.push(`status = ${param(options.status)}`);
  }

  return {
    streamed: 'items',
    sets: {
      summary: SUMMARY_SQL,
      items: `SELECT ${ITEM_COLUMNS} FROM activist_radar.overview_items WHERE ${where.join(' AND ')} ORDER BY filed_at DESC, id ASC${options?.limit !== undefined ? ` LIMIT ${param(options.limit)}` : ''}`,
    },
  };
}

function toOverview(sets: ResultSets<'summary' | 'items'>): OverviewData {
  const summaryRow = sets.summary[0] ?? {};
  return {
    summary: {
      totalItems: Number(summaryRow.total_items ?? 0),
      verifiedCount: Number(summaryRow.verified_count ?? 0),
      withheldCount: Number(summaryRow.withheld_count ?? 0),
      pillars: {
        d13: Number(summaryRow.d13 ?? 0),
        form4: Number(summaryRow.form4 ?? 0),
        f13: Number(summaryRow.f13 ?? 0),
      },
    },
    items: sets.items.map(rowToItem),
  };
}

function rowToItem(row: Row): OverviewItem {
  return OverviewItemSchema.parse({
    id: row.id,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    pillar: row.pillar,
    headline: row.headline,
    filedAt: row.filed_at,
    status: row.status,
    withheldReason: row.withheld_reason,
    edgarUrl: row.edgar_url,
  });
}

// ---------------------------------------------------------------------------
// Phase 1 & 2: Schedule 13D campaigns
// ---------------------------------------------------------------------------

const HAS_EXHIBIT_WARNING_SQL = `(exhibit_warnings_json <> '[]'::jsonb)`;

const CAMPAIGNS_SUMMARY_SQL = `
  SELECT
    COUNT(*)::INTEGER AS total_campaigns,
    (COUNT(*) FILTER (WHERE uncertainty_state = 'certain'))::INTEGER AS certain_count,
    (COUNT(*) FILTER (WHERE uncertainty_state = 'uncertain_amendment_target'))::INTEGER AS uncertain_count,
    (COUNT(*) FILTER (WHERE pre_xml_legacy_base))::INTEGER AS pre_xml_legacy_count,
    (COUNT(*) FILTER (WHERE ${HAS_EXHIBIT_WARNING_SQL}))::INTEGER AS with_exhibit_warnings_count,
    (COUNT(*) FILTER (WHERE has_13g_switch))::INTEGER AS switch_from_13g_count
  FROM activist_radar.campaigns_13d
  WHERE release_id = ${RELEASE}`;

const CAMPAIGN_COLUMNS = `campaign_key, issuer_cik, ticker, issuer_name, lead_reporting_group_key, lead_activist_name,
  latest_form_type, latest_amendment_no, latest_filing_date, latest_acceptance_time, filing_count, exhibit_count,
  has_13g_switch, pre_xml_legacy_base, uncertainty_state, extraction_scope, exhibit_warnings_json,
  resolved_exhibits_digest, latest_edgar_url, extraction_status, catalyst_count`;

function campaignsPlan(param: AddParam, options: CampaignsQueryOptions | undefined): ReadPlan<'summary' | 'campaigns'> {
  const where: string[] = [`release_id = ${RELEASE}`];

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = param(q);
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0` +
        ` OR strpos(lower(lead_activist_name), ${p}) > 0 OR strpos(lower(campaign_key), ${p}) > 0)`,
    );
  }
  if (options?.uncertaintyState) {
    where.push(`uncertainty_state = ${param(options.uncertaintyState)}`);
  }
  if (options?.hasExhibitWarning === 'true') where.push(HAS_EXHIBIT_WARNING_SQL);
  if (options?.hasExhibitWarning === 'false') where.push(`NOT ${HAS_EXHIBIT_WARNING_SQL}`);
  if (options?.extractionStatus) {
    where.push(`extraction_status = ${param(options.extractionStatus)}`);
  }
  if (options?.issuer) {
    where.push(`issuer_cik = ${param(options.issuer)}`);
  }

  return {
    streamed: 'campaigns',
    sets: {
      summary: CAMPAIGNS_SUMMARY_SQL,
      campaigns: `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d WHERE ${where.join(' AND ')}
        ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`,
    },
  };
}

function toCampaigns(sets: ResultSets<'summary' | 'campaigns'>): CampaignsListData {
  const s = sets.summary[0] ?? {};
  return CampaignsListDataSchema.parse({
    summary: {
      totalCampaigns: Number(s.total_campaigns ?? 0),
      certainCount: Number(s.certain_count ?? 0),
      uncertainCount: Number(s.uncertain_count ?? 0),
      preXmlLegacyCount: Number(s.pre_xml_legacy_count ?? 0),
      withExhibitWarningsCount: Number(s.with_exhibit_warnings_count ?? 0),
      switchFrom13gCount: Number(s.switch_from_13g_count ?? 0),
    },
    campaigns: sets.campaigns.map(rowToCampaignSummary),
  });
}

type CampaignDetailSet = 'campaign' | 'filings' | 'persons' | 'exhibits' | 'paragraphs' | 'transitions' | 'extraction';

function campaignDetailPlan(param: AddParam, campaignKey: string): ReadPlan<CampaignDetailSet> {
  const match = `WHERE release_id = ${RELEASE} AND campaign_key = ${param(campaignKey)}`;
  return {
    sets: {
      campaign: `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d ${match}`,
      filings: `SELECT * FROM activist_radar.campaign_filings_13d ${match} ORDER BY filing_order ASC`,
      persons: `SELECT * FROM activist_radar.campaign_reporting_persons_13d ${match} ORDER BY accession ASC, row_index ASC`,
      exhibits: `SELECT * FROM activist_radar.campaign_exhibits_13d ${match} ORDER BY accession ASC, exhibit_index ASC`,
      paragraphs: `SELECT * FROM activist_radar.campaign_paragraphs_13d ${match} ORDER BY history_order ASC`,
      transitions: `SELECT * FROM activist_radar.campaign_transitions_13d ${match} ORDER BY transition_order ASC`,
      extraction: `SELECT status, extracted_at, catalysts_json, withheld_reason FROM activist_radar.campaign_extractions_13d ${match}`,
    },
  };
}

function toCampaignDetail(sets: ResultSets<CampaignDetailSet>): CampaignDetail | null {
  const campaignRow = sets.campaign[0];
  if (!campaignRow) return null;
  const campaign = rowToCampaignSummary(campaignRow);
  const extractionRow = sets.extraction[0];

  const personsByAccession = groupBy(sets.persons.map((r) => [String(r.accession), rowToReportingPerson(r)] as const));
  const exhibitsByAccession = groupBy(sets.exhibits.map((r) => [String(r.accession), rowToExhibit(r)] as const));
  const filings = sets.filings.map((r) =>
    rowToFiling(r, personsByAccession.get(String(r.accession)) ?? [], exhibitsByAccession.get(String(r.accession)) ?? []),
  );
  const historyParagraphs = sets.paragraphs.map(rowToParagraph);
  const currentState = campaign.uncertaintyState === 'certain' ? 'active' : 'verified_incremental';

  return CampaignDetailSchema.parse({
    campaign,
    resolvedExhibitsDigest: campaignRow.resolved_exhibits_digest,
    filings,
    currentActiveEvidence: historyParagraphs.filter((p) => p.state === currentState),
    historyParagraphs,
    transitions: sets.transitions.map(rowToTransition),
    ...(extractionRow && { extraction: rowToExtraction(extractionRow) }),
  });
}

/** The profile and cache key name a private build input, so guests get null. The database keeps them for audits. */
function rowToExtraction(row: Row): CampaignExtraction {
  return CampaignExtractionSchema.parse({
    status: row.status,
    cacheKey: null,
    aiProfile: null,
    provider: null,
    modelId: null,
    extractedAt: row.extracted_at,
    catalysts: jsonArray(row.catalysts_json),
    withheldReason: row.withheld_reason,
  });
}

function rowToCampaignSummary(row: Row): CampaignSummary {
  return CampaignSummarySchema.parse({
    campaignKey: row.campaign_key,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    leadReportingGroupKey: row.lead_reporting_group_key,
    leadActivistName: row.lead_activist_name,
    latestFormType: row.latest_form_type,
    latestAmendmentNo: Number(row.latest_amendment_no),
    latestFilingDate: row.latest_filing_date,
    latestAcceptanceTime: row.latest_acceptance_time,
    filingCount: Number(row.filing_count),
    exhibitCount: Number(row.exhibit_count),
    has13gSwitch: row.has_13g_switch,
    preXmlLegacyBase: row.pre_xml_legacy_base,
    uncertaintyState: row.uncertainty_state,
    extractionScope: row.extraction_scope,
    exhibitWarnings: jsonArray(row.exhibit_warnings_json),
    latestEdgarUrl: row.latest_edgar_url,
    extractionStatus: row.extraction_status,
    catalystCount: Number(row.catalyst_count),
  });
}

function rowToReportingPerson(row: Row): ReportingPerson {
  return ReportingPersonSchema.parse({
    name: row.name,
    cik: row.cik,
    aggregateAmountBeneficiallyOwned: nullableNumber(row.aggregate_amount_beneficially_owned),
    percentOfClass: nullableNumber(row.percent_of_class),
    soleVotingPower: nullableNumber(row.sole_voting_power),
    sharedVotingPower: nullableNumber(row.shared_voting_power),
    soleDispositivePower: nullableNumber(row.sole_dispositive_power),
    sharedDispositivePower: nullableNumber(row.shared_dispositive_power),
    typeOfReportingPerson: jsonArray(row.type_of_reporting_person_json),
  });
}

/** The build stores the text of a failed parser or cloud client. It can name a path or a service, so guests get null. */
function rowToExhibit(row: Row): FilingExhibit {
  return FilingExhibitSchema.parse({
    accession: row.accession,
    sequence: row.sequence,
    docType: row.doc_type,
    filename: row.filename,
    description: row.description,
    edgarUrl: row.edgar_url,
    kind: row.kind,
    parseQuality: row.parse_quality,
    parseState: row.parse_state,
    totalPages: nullableNumber(row.total_pages),
    unresolvedScannedPages: jsonArray(row.unresolved_scanned_pages_json),
    complexFallbackPages: jsonArray(row.complex_fallback_pages_json),
    blockCount: Number(row.block_count),
    errorMessage: null,
  });
}

function rowToFiling(row: Row, reportingPersons: ReportingPerson[], exhibits: FilingExhibit[]): CampaignFiling {
  return {
    accession: String(row.accession),
    formType: row.form_type as CampaignFiling['formType'],
    amendmentNo: Number(row.amendment_no),
    filingDate: String(row.filing_date),
    edgarAcceptanceTime: String(row.edgar_acceptance_time),
    previouslyFiledFlag: Boolean(row.previously_filed_flag),
    item4Text: String(row.item4_text),
    classificationBranch: row.classification_branch as CampaignFiling['classificationBranch'],
    classificationReason: String(row.classification_reason),
    resolvedTargetParagraphId: (row.resolved_target_paragraph_id as string | null) ?? null,
    uncertaintyStateAfter: row.uncertainty_state_after as CampaignFiling['uncertaintyStateAfter'],
    extractionScopeAfter: row.extraction_scope_after as CampaignFiling['extractionScopeAfter'],
    reportingPersons,
    exhibits,
    edgarUrl: String(row.edgar_url),
  };
}

function rowToParagraph(row: Row): CampaignParagraph {
  return CampaignParagraphSchema.parse({
    id: row.id,
    campaignKey: row.campaign_key,
    filingAccession: row.filing_accession,
    exhibitSeq: row.exhibit_seq,
    pageNum: Number(row.page_num),
    blockIndex: Number(row.block_index),
    sourceKind: row.source_kind,
    text: row.text,
    textSha256: row.text_sha256,
    state: row.state,
    supersededByAccession: row.superseded_by_accession,
    parseQuality: row.parse_quality,
    edgarUrl: row.edgar_url,
  });
}

function rowToTransition(row: Row): AmendmentTransition {
  return AmendmentTransitionSchema.parse({
    accession: row.accession,
    formType: row.form_type,
    amendmentNo: Number(row.amendment_no),
    filingDate: row.filing_date,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    classificationBranch: row.classification_branch,
    classificationReason: row.classification_reason,
    resolvedTargetParagraphId: row.resolved_target_paragraph_id,
    uncertaintyStateBefore: row.uncertainty_state_before,
    uncertaintyStateAfter: row.uncertainty_state_after,
    extractionScopeAfter: row.extraction_scope_after,
    addedParagraphIds: jsonArray(row.added_paragraph_ids_json),
    supersededParagraphIds: jsonArray(row.superseded_paragraph_ids_json),
  });
}

// ---------------------------------------------------------------------------
// Phase 3: Form 4 officer purchase clusters
// ---------------------------------------------------------------------------

const CLUSTER_COLUMNS = `cluster_id, issuer_cik, ticker, issuer_name, window_key, window_start_date, window_end_date,
  as_of_acceptance_time, status, distinct_officer_count, total_purchase_count, total_shares, total_usd,
  officer_titles_json, footnote_verified_open_market, open_market_verified_count, withheld_trade_count,
  withheld_reasons_json, amendment_reconciled_count, latest_filing_date, latest_acceptance_time, latest_edgar_url`;

const clustersSummarySql = (windowParam: string) => `
  SELECT
    COUNT(*)::INTEGER AS total_clusters,
    (COUNT(*) FILTER (WHERE status = 'verified'))::INTEGER AS verified_clusters,
    (COUNT(*) FILTER (WHERE status = 'withheld'))::INTEGER AS withheld_clusters,
    (COALESCE(SUM(distinct_officer_count) FILTER (WHERE status = 'verified'), 0))::INTEGER AS total_officers,
    ROUND(COALESCE(SUM(total_usd) FILTER (WHERE status = 'verified'), 0)::NUMERIC, 2)::DOUBLE PRECISION AS total_usd,
    (COUNT(*) FILTER (WHERE status = 'verified' AND footnote_verified_open_market))::INTEGER AS open_market_verified_clusters
  FROM activist_radar.form4_clusters
  WHERE release_id = ${RELEASE} AND window_key = ${windowParam}`;

const availableTitlesSql = (windowParam: string) => `
  SELECT DISTINCT trim(t.val) AS title
  FROM activist_radar.form4_clusters c,
    jsonb_array_elements_text(c.officer_titles_json) AS t(val)
  WHERE c.release_id = ${RELEASE} AND c.window_key = ${windowParam} AND trim(t.val) <> ''
  ORDER BY title ASC`;

function clustersPlan(
  param: AddParam,
  window: ClusterWindow,
  options: ClustersQueryOptions | undefined,
): ReadPlan<'summary' | 'titles' | 'clusters'> {
  const windowParam = param(window);
  const where: string[] = [`release_id = ${RELEASE}`, `window_key = ${windowParam}`];

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = param(q);
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0` +
        ` OR strpos(lower(officer_titles_json::TEXT), ${p}) > 0 OR strpos(lower(cluster_id), ${p}) > 0)`,
    );
  }
  if (options?.status) {
    where.push(`status = ${param(options.status)}`);
  }
  if (options?.issuer) {
    where.push(`issuer_cik = ${param(options.issuer)}`);
  }
  const title = options?.title?.trim().toLowerCase();
  if (title) {
    where.push(
      `EXISTS (SELECT 1 FROM jsonb_array_elements_text(officer_titles_json) AS t(val) WHERE lower(trim(t.val)) = ${param(title)})`,
    );
  }

  return {
    streamed: 'clusters',
    sets: {
      summary: clustersSummarySql(windowParam),
      titles: availableTitlesSql(windowParam),
      clusters: `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE ${where.join(' AND ')}
        ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC,
          CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, cluster_id ASC`,
    },
  };
}

function toClusters(sets: ResultSets<'summary' | 'titles' | 'clusters'>, window: ClusterWindow): ClustersListData {
  const s = sets.summary[0] ?? {};
  return ClustersListDataSchema.parse({
    window,
    summary: {
      totalClusters: Number(s.total_clusters ?? 0),
      verifiedClusters: Number(s.verified_clusters ?? 0),
      withheldClusters: Number(s.withheld_clusters ?? 0),
      totalOfficers: Number(s.total_officers ?? 0),
      totalUsd: Number(s.total_usd ?? 0),
      openMarketVerifiedClusters: Number(s.open_market_verified_clusters ?? 0),
    },
    availableTitles: sets.titles.map((r) => String(r.title)),
    clusters: sets.clusters.map(rowToClusterSummary),
  });
}

type ClusterDetailSet = 'cluster' | 'officers' | 'trades' | 'reconciliations';

function clusterDetailPlan(param: AddParam, clusterId: string): ReadPlan<ClusterDetailSet> {
  const id = param(clusterId);
  return {
    sets: {
      cluster: `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE release_id = ${RELEASE} AND cluster_id = ${id}`,
      officers: `SELECT * FROM activist_radar.form4_cluster_officers
        WHERE release_id = ${RELEASE} AND cluster_id = ${id} ORDER BY officer_order ASC`,
      trades: `SELECT t.* FROM activist_radar.form4_cluster_trades ct
        JOIN activist_radar.form4_trades t ON t.release_id = ct.release_id AND t.trade_id = ct.trade_id
        WHERE ct.release_id = ${RELEASE} AND ct.cluster_id = ${id} ORDER BY ct.trade_order ASC`,
      reconciliations: `SELECT r.* FROM activist_radar.form4_cluster_reconciliations cr
        JOIN activist_radar.form4_reconciliations r ON r.release_id = cr.release_id AND r.id = cr.reconciliation_id
        WHERE cr.release_id = ${RELEASE} AND cr.cluster_id = ${id} ORDER BY cr.rec_order ASC`,
    },
  };
}

function toClusterDetail(sets: ResultSets<ClusterDetailSet>): Form4ClusterDetail | null {
  const clusterRow = sets.cluster[0];
  if (!clusterRow) return null;
  return Form4ClusterDetailSchema.parse({
    cluster: rowToClusterSummary(clusterRow),
    officers: sets.officers.map(rowToClusterOfficer),
    trades: sets.trades.map(rowToForm4Trade),
    reconciliations: sets.reconciliations.map(rowToReconciliation),
  });
}

function rowToClusterSummary(row: Row): Form4ClusterSummary {
  return Form4ClusterSummarySchema.parse({
    clusterId: row.cluster_id,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    window: row.window_key,
    windowStartDate: row.window_start_date,
    windowEndDate: row.window_end_date,
    asOfAcceptanceTime: row.as_of_acceptance_time,
    status: row.status,
    distinctOfficerCount: Number(row.distinct_officer_count),
    totalPurchaseCount: Number(row.total_purchase_count),
    totalShares: Number(row.total_shares),
    totalUsd: Number(row.total_usd),
    officerTitles: jsonArray(row.officer_titles_json),
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    openMarketVerifiedCount: Number(row.open_market_verified_count),
    withheldTradeCount: Number(row.withheld_trade_count),
    withheldReasons: jsonArray(row.withheld_reasons_json),
    amendmentReconciledCount: Number(row.amendment_reconciled_count),
    latestFilingDate: row.latest_filing_date,
    latestAcceptanceTime: row.latest_acceptance_time,
    latestEdgarUrl: row.latest_edgar_url,
  });
}

function rowToClusterOfficer(row: Row): ClusterOfficerSummary {
  return ClusterOfficerSummarySchema.parse({
    officerCik: row.officer_cik,
    officerName: row.officer_name,
    officerRelationships: jsonArray(row.officer_relationships_json),
    officerTitle: row.officer_title,
    tradeCount: Number(row.trade_count),
    totalShares: Number(row.total_shares),
    totalUsd: Number(row.total_usd),
    avgPricePerShare: nullableNumber(row.avg_price_per_share),
    firstTransDate: row.first_trans_date,
    lastTransDate: row.last_trans_date,
    meetsBuyerThreshold: row.meets_buyer_threshold,
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    latestEdgarUrl: row.latest_edgar_url,
  });
}

function rowToForm4Trade(row: Row): Form4AttributedTrade {
  return Form4AttributedTradeSchema.parse({
    tradeId: row.trade_id,
    accession: row.accession,
    formType: row.form_type,
    issuerCik: row.issuer_cik,
    issuerName: row.issuer_name,
    ticker: row.ticker,
    filingDate: row.filing_date,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    timestampPrecision: row.timestamp_precision,
    transDate: row.trans_date,
    transCode: row.trans_code,
    shares: Number(row.shares),
    pricePerShare: nullableNumber(row.price_per_share),
    totalUsd: Number(row.total_usd),
    planStatus: row.plan_status,
    tradeStatus: row.trade_status,
    statusReason: row.status_reason,
    officerCik: row.officer_cik,
    officerName: row.officer_name,
    officerRelationships: jsonArray(row.officer_relationships_json),
    officerTitle: row.officer_title,
    isJointFiling: row.is_joint_filing,
    directOrIndirect: row.direct_or_indirect,
    natureOfOwnership: row.nature_of_ownership,
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    openMarketEvidence: row.open_market_evidence,
    reconciliationAction: row.reconciliation_action,
    reconciliationNote: row.reconciliation_note,
    supersededByAccession: row.superseded_by_accession,
    edgarUrl: row.edgar_url,
  });
}

function rowToReconciliation(row: Row): Form4ReconciliationRecord {
  return Form4ReconciliationRecordSchema.parse({
    id: row.id,
    amendmentAccession: row.amendment_accession,
    originalAccession: row.original_accession,
    issuerCik: row.issuer_cik,
    dateOfOrigSub: row.date_of_orig_sub,
    ownerSetKey: row.owner_set_key,
    amendmentLineId: row.amendment_line_id,
    targetLineId: row.target_line_id,
    action: row.action,
    evidenceText: row.evidence_text,
    reason: row.reason,
  });
}

// ---------------------------------------------------------------------------
// Phase 4: Form 13F holdings, conviction and manager overlap
// ---------------------------------------------------------------------------

function rowToManagerSummary(row: Row): Form13fManagerSummary {
  return Form13fManagerSummarySchema.parse({
    managerCik: row.manager_cik,
    managerName: row.manager_name,
    periodOfReport: row.period_of_report,
    quarterLabel: row.quarter_label,
    status: row.status,
    coverageStatus: row.coverage_status,
    sequenceStatus: row.sequence_status,
    reportedNonOptionShareValue: nullableNumber(row.reported_non_option_share_value),
    positionCountN: nullableNumber(row.position_count_n),
    mappedPositionCount: Number(row.mapped_position_count),
    unmappedWeightPct: nullableNumber(row.unmapped_weight_pct),
    latestAcceptanceTime: row.latest_acceptance_time,
    latestSourceUrl: row.latest_source_url,
    priorQuarterLabel: row.prior_quarter_label,
    priorStatus: row.prior_status,
    withheldReason: row.withheld_reason,
  });
}

function rowToFilingAudit(row: Row): Form13fFilingAudit {
  return Form13fFilingAuditSchema.parse({
    accessionNumber: row.accession_number,
    formType: row.form_type,
    reportType: row.report_type,
    amendmentNo: nullableNumber(row.amendment_no),
    amendmentType: row.amendment_type,
    isConfidentialOmitted: row.is_confidential_omitted,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    timestampPrecision: row.timestamp_precision,
    unitStatus: row.unit_status,
    unitMultiplier: nullableNumber(row.unit_multiplier),
    denominatorStatus: row.denominator_status,
    tableEntryTotal: nullableNumber(row.table_entry_total),
    tableValueTotal: nullableNumber(row.table_value_total),
    rowCount: Number(row.row_count),
    contributing: row.contributing,
    sourceUrl: row.source_url,
  });
}

function rowToPosition(row: Row): Form13fPosition {
  return Form13fPositionSchema.parse({
    positionKey: row.position_key,
    securityId: row.security_id,
    mapped: row.mapped,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    securityType: row.security_type,
    shares: nullableNumber(row.shares),
    normalizedValueUsd: nullableNumber(row.normalized_value_usd),
    weightPct: nullableNumber(row.weight_pct),
    pinnedDenominatorUsd: nullableNumber(row.pinned_denominator_usd),
    pinnedPositionCountN: nullableNumber(row.pinned_position_count_n),
    convictionScoreRaw: nullableNumber(row.conviction_score_raw),
    convictionRank: nullableNumber(row.conviction_rank),
    deltaStatus: row.delta_status,
    shareDeltaPct: nullableNumber(row.share_delta_pct),
    weightDeltaBps: nullableNumber(row.weight_delta_bps),
    splitFactorApplied: nullableNumber(row.split_factor_applied),
    comparisonPriorQuarter: row.comparison_prior_quarter,
    latestSourceUrl: row.latest_source_url,
  });
}

function rowToOverlapEdge(row: Row): Form13fOverlapEdgeSummary {
  return Form13fOverlapEdgeSummarySchema.parse({
    edgeId: row.edge_id,
    periodOfReport: row.period_of_report,
    quarterLabel: row.quarter_label,
    managerACik: row.manager_a_cik,
    managerAName: row.manager_a_name,
    managerBCik: row.manager_b_cik,
    managerBName: row.manager_b_name,
    overlapPct: Number(row.overlap_pct),
    sharedHoldingCount: Number(row.shared_holding_count),
    sharedHoldings: jsonArray(row.shared_holdings_json),
    managerADenominatorUsd: Number(row.manager_a_denominator_usd),
    managerBDenominatorUsd: Number(row.manager_b_denominator_usd),
    managerAPositionCountN: Number(row.manager_a_position_count_n),
    managerBPositionCountN: Number(row.manager_b_position_count_n),
    managerASourceUrl: row.manager_a_source_url,
    managerBSourceUrl: row.manager_b_source_url,
  });
}

const MANAGER_ORDER_SQL = `ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, manager_name ASC, manager_cik ASC`;

type OverlapSet = 'quarters' | 'chosen' | 'edges' | 'pairManagers' | 'shared' | 'managers' | 'queryHolders' | 'issuerHolders';

/** One manager of each pair in `pairs`, with what its other pairs repeat. */
const pairManagerSql = (side: 'a' | 'b') => `
  SELECT manager_${side}_cik AS manager_cik, manager_${side}_name AS manager_name, manager_${side}_denominator_usd AS denominator_usd,
    manager_${side}_position_count_n AS position_count_n, manager_${side}_source_url AS source_url FROM pairs`;

/** The shared holdings are most of a release. They are filtered, counted and cut to what the list shows here, and never sent. */
function overlapPlan(param: AddParam, options: OverlapQueryOptions | undefined): ReadPlan<OverlapSet> {
  const commonStockOnly = Boolean(options?.commonStockOnly);
  const quarter = '(SELECT quarter_label FROM chosen)';
  /** Managers with a current position that matches; no rows when that filter is off. */
  const holders = (predicate: string | null) =>
    predicate === null
      ? 'SELECT NULL AS manager_cik WHERE FALSE'
      : `SELECT DISTINCT manager_cik FROM activist_radar.form13f_positions
         WHERE release_id = ${RELEASE} AND quarter_label = ${quarter} AND delta_status <> 'exited'${commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
           AND ${predicate}`;
  const pairs = [`release_id = ${RELEASE}`, `quarter_label = ${quarter}`, `common_stock_only = ${param(commonStockOnly)}`];
  const q = options?.q?.trim().toLowerCase();
  const qParam = q && param(q);
  const matchesQuery = (columns: string[]) => `(${columns.map((column) => `strpos(lower(coalesce(${column}, '')), ${qParam}) > 0`).join(' OR ')})`;
  if (qParam) {
    pairs.push(`(${matchesQuery(['manager_a_name', 'manager_a_cik', 'manager_b_name', 'manager_b_cik'])} OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(shared_holdings_json) h WHERE ${matchesQuery([`h ->> 'ticker'`, `h ->> 'issuerName'`, `h ->> 'issuerCik'`])}))`);
  }
  const issuerParam = options?.issuer && param(options.issuer);
  if (issuerParam) pairs.push(`shared_holdings_json @> jsonb_build_array(jsonb_build_object('issuerCik', ${issuerParam}::TEXT))`);
  return {
    ctes: `chosen AS (
      SELECT coalesce(${param(options?.quarter ?? null)}::TEXT, (
        SELECT max(quarter_label) FROM activist_radar.form13f_managers WHERE release_id = ${RELEASE}
      )) AS quarter_label
    ), pairs AS (SELECT * FROM activist_radar.form13f_overlap_edges WHERE ${pairs.join(' AND ')})`,
    streamed: 'edges',
    sets: {
      quarters: `SELECT DISTINCT quarter_label FROM activist_radar.form13f_managers WHERE release_id = ${RELEASE} ORDER BY quarter_label DESC`,
      chosen: 'SELECT quarter_label FROM chosen',
      edges: `SELECT edge_id, manager_a_cik, manager_b_cik, overlap_pct, shared_holding_count, (
          SELECT json_agg(json_build_object('issuerCik', h -> 'issuerCik', 'ticker', h -> 'ticker', 'issuerName', h -> 'issuerName', 'minWeightPct', h -> 'minWeightPct') ORDER BY i)
          FROM (VALUES (0, shared_holdings_json -> 0), (1, shared_holdings_json -> 1)) AS top(i, h) WHERE h IS NOT NULL
        ) AS top_holdings_json FROM pairs ORDER BY edge_order ASC`,
      pairManagers: `${pairManagerSql('a')} UNION ${pairManagerSql('b')}`,
      // Not count(DISTINCT ...), which sorts every holding on disk.
      shared: `SELECT count(*)::INTEGER AS securities FROM (SELECT DISTINCT h ->> 'securityId' FROM pairs, jsonb_array_elements(shared_holdings_json) h) s`,
      managers: `SELECT * FROM activist_radar.form13f_managers WHERE release_id = ${RELEASE} AND quarter_label = ${quarter} ${MANAGER_ORDER_SQL}`,
      queryHolders: holders(qParam ? matchesQuery(['ticker', 'issuer_name', 'issuer_cik']) : null),
      issuerHolders: holders(issuerParam ? `issuer_cik = ${issuerParam}` : null),
    },
  };
}

function toOverlap(sets: ResultSets<OverlapSet>, options: OverlapQueryOptions | undefined): OverlapListData {
  const managerCiks = (rows: Row[]) => new Set(rows.map((r) => String(r.manager_cik)));
  let managers = sets.managers.map(rowToManagerSummary);

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const holders = managerCiks(sets.queryHolders);
    managers = managers.filter((m) => m.managerName.toLowerCase().includes(q) || m.managerCik.includes(q) || holders.has(m.managerCik));
  }
  if (options?.issuer) {
    const holders = managerCiks(sets.issuerHolders);
    managers = managers.filter((m) => holders.has(m.managerCik));
  }

  const verifiedManagers = managers.filter((m) => m.status === 'verified').length;
  return OverlapListDataSchema.parse({
    quarter: sets.chosen[0]?.quarter_label ?? null,
    availableQuarters: sets.quarters.map((r) => String(r.quarter_label)),
    commonStockOnly: Boolean(options?.commonStockOnly),
    summary: {
      verifiedManagers,
      withheldManagers: managers.length - verifiedManagers,
      overlapPairs: sets.edges.length,
      maxOverlapPct: sets.edges.length > 0 ? Math.max(...sets.edges.map((e) => Number(e.overlap_pct))) : null,
      uniqueSharedSecurities: Number(sets.shared[0]?.securities ?? 0),
    },
    edges: sets.edges.map((e) => ({
      edgeId: e.edge_id, managerACik: e.manager_a_cik, managerBCik: e.manager_b_cik, overlapPct: Number(e.overlap_pct),
      sharedHoldingCount: Number(e.shared_holding_count), topHoldings: jsonArray(e.top_holdings_json),
    })),
    pairManagers: sets.pairManagers.map((m) => ({
      managerCik: m.manager_cik, managerName: m.manager_name, denominatorUsd: Number(m.denominator_usd),
      positionCountN: Number(m.position_count_n), sourceUrl: m.source_url,
    })).sort((a, b) => (String(a.managerCik) < String(b.managerCik) ? -1 : 1)),
    managers,
  });
}

const managerSql = (cik: string, quarter: string) =>
  `SELECT * FROM activist_radar.form13f_managers WHERE release_id = ${RELEASE} AND manager_cik = ${cik} AND quarter_label = ${quarter}`;

const filingAuditsSql = (cik: string, quarter: string) =>
  `SELECT * FROM activist_radar.form13f_filings
   WHERE release_id = ${RELEASE} AND manager_cik = ${cik} AND quarter_label = ${quarter} ORDER BY filing_order ASC`;

type OverlapEdgeDetailSet = 'edge' | 'managerA' | 'managerB' | 'managerAFilings' | 'managerBFilings';

function overlapEdgeDetailPlan(param: AddParam, edgeId: string, commonStockOnly: boolean): ReadPlan<OverlapEdgeDetailSet> {
  const [cikA, cikB, quarter] = ['manager_a_cik', 'manager_b_cik', 'quarter_label'].map((column) => `(SELECT ${column} FROM edge)`) as [string, string, string];
  return {
    ctes: `edge AS (
      SELECT * FROM activist_radar.form13f_overlap_edges
      WHERE release_id = ${RELEASE} AND edge_id = ${param(edgeId)} AND common_stock_only = ${param(commonStockOnly)}
    )`,
    sets: {
      edge: 'SELECT * FROM edge',
      managerA: managerSql(cikA, quarter),
      managerB: managerSql(cikB, quarter),
      managerAFilings: filingAuditsSql(cikA, quarter),
      managerBFilings: filingAuditsSql(cikB, quarter),
    },
  };
}

function toOverlapEdgeDetail(sets: ResultSets<OverlapEdgeDetailSet>): OverlapEdgeDetail | null {
  const row = sets.edge[0];
  if (!row) return null;
  const edge = rowToOverlapEdge(row);
  const managerA = sets.managerA.map(rowToManagerSummary)[0];
  const managerB = sets.managerB.map(rowToManagerSummary)[0];
  if (!managerA || !managerB) {
    throw new Error(`13F edge ${edge.edgeId} references a manager-quarter missing from the release`);
  }
  const comparisonPriorQuarter =
    managerA.priorStatus === 'verified' && managerB.priorStatus === 'verified' ? managerA.priorQuarterLabel : null;
  return OverlapEdgeDetailSchema.parse({
    edge,
    managerA,
    managerB,
    managerAFilings: sets.managerAFilings.map(rowToFilingAudit),
    managerBFilings: sets.managerBFilings.map(rowToFilingAudit),
    comparisonPriorQuarter,
  });
}

type ManagerHoldingsSet = 'manager' | 'positions' | 'filings';

function managerHoldingsPlan(
  param: AddParam,
  managerCik: string,
  options: ManagerHoldingsQueryOptions | undefined,
): ReadPlan<ManagerHoldingsSet> {
  const cik = param(managerCik);
  const quarter = '(SELECT quarter_label FROM chosen)';
  return {
    ctes: `chosen AS (
      SELECT coalesce(${param(options?.quarter ?? null)}::TEXT, (
        SELECT max(quarter_label) FROM activist_radar.form13f_managers WHERE release_id = ${RELEASE} AND manager_cik = ${cik}
      )) AS quarter_label
    )`,
    streamed: 'positions',
    sets: {
      manager: managerSql(cik, quarter),
      positions: `SELECT * FROM activist_radar.form13f_positions
        WHERE release_id = ${RELEASE} AND manager_cik = ${cik} AND quarter_label = ${quarter}${options?.commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
        ORDER BY CASE WHEN delta_status = 'exited' THEN 1 ELSE 0 END ASC,
          CASE WHEN delta_status = 'exited' THEN NULL ELSE conviction_rank END ASC NULLS LAST,
          CASE WHEN delta_status = 'exited' THEN NULL ELSE normalized_value_usd END DESC NULLS LAST,
          CASE WHEN delta_status = 'exited' THEN weight_delta_bps ELSE NULL END ASC NULLS LAST,
          security_id ASC`,
      filings: filingAuditsSql(cik, quarter),
    },
  };
}

function toManagerHoldings(sets: ResultSets<ManagerHoldingsSet>, commonStockOnly: boolean): ManagerHoldingsDetail | null {
  const manager = sets.manager.map(rowToManagerSummary)[0];
  if (!manager) return null;
  return ManagerHoldingsDetailSchema.parse({
    manager,
    commonStockOnly,
    positions: sets.positions.map(rowToPosition),
    filings: sets.filings.map(rowToFilingAudit),
  });
}

type TickerPivotSet = 'holders' | 'clusters' | 'campaigns';

function tickerPivotPlan(
  param: AddParam,
  issuerCik: string,
  options: TickerPivotQueryOptions | undefined,
): ReadPlan<TickerPivotSet> {
  const issuer = param(issuerCik);
  return {
    ctes: `chosen AS (
      SELECT coalesce(${param(options?.quarter ?? null)}::TEXT, (
        SELECT coalesce(max(quarter_label) FILTER (WHERE delta_status <> 'exited'), max(quarter_label))
        FROM activist_radar.form13f_positions WHERE release_id = ${RELEASE} AND issuer_cik = ${issuer}
      )) AS quarter_label
    )`,
    sets: {
      holders: `SELECT p.*, m.manager_name, m.period_of_report, m.status
        FROM activist_radar.form13f_positions p
        JOIN activist_radar.form13f_managers m
          ON m.release_id = p.release_id AND m.manager_cik = p.manager_cik AND m.quarter_label = p.quarter_label
        WHERE p.release_id = ${RELEASE} AND p.issuer_cik = ${issuer} AND p.quarter_label = (SELECT quarter_label FROM chosen)
        ORDER BY CASE WHEN p.delta_status = 'exited' THEN 1 ELSE 0 END ASC, p.weight_pct DESC NULLS LAST,
          m.manager_name ASC, p.manager_cik ASC, p.security_id ASC`,
      clusters: `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE release_id = ${RELEASE} AND issuer_cik = ${issuer}
        ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC, window_key ASC, cluster_id ASC`,
      campaigns: `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d WHERE release_id = ${RELEASE} AND issuer_cik = ${issuer}
        ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`,
    },
  };
}

function toTickerPivot(sets: ResultSets<TickerPivotSet>, issuerCik: string): TickerPivotData | null {
  const f13Holders = sets.holders.map((r) =>
    TickerPivot13fHolderSchema.parse({
      managerCik: r.manager_cik,
      managerName: r.manager_name,
      periodOfReport: r.period_of_report,
      quarterLabel: r.quarter_label,
      status: r.status,
      weightPct: nullableNumber(r.weight_pct),
      convictionScoreRaw: nullableNumber(r.conviction_score_raw),
      deltaStatus: r.delta_status,
      shareDeltaPct: nullableNumber(r.share_delta_pct),
      weightDeltaBps: nullableNumber(r.weight_delta_bps),
      comparisonPriorQuarter: r.comparison_prior_quarter,
      latestSourceUrl: r.latest_source_url,
    }),
  );
  const f13Issuer = {
    issuerName: sets.holders[0]?.issuer_name as string | null | undefined,
    ticker: sets.holders.find((r) => r.ticker !== null)?.ticker as string | undefined,
  };
  const form4Clusters = sets.clusters.map(rowToClusterSummary);
  const campaigns13d = sets.campaigns.map(rowToCampaignSummary);

  if (f13Holders.length === 0 && form4Clusters.length === 0 && campaigns13d.length === 0) return null;
  const pick = (...values: Array<string | null | undefined>) => values.find((v): v is string => typeof v === 'string') ?? null;
  return TickerPivotDataSchema.parse({
    issuerCik,
    issuerName: pick(campaigns13d[0]?.issuerName, form4Clusters[0]?.issuerName, f13Issuer.issuerName),
    ticker: pick(
      ...campaigns13d.map((c) => c.ticker),
      ...form4Clusters.map((c) => c.ticker),
      f13Issuer.ticker,
    ),
    f13Holders,
    form4Clusters,
    campaigns13d,
  });
}
