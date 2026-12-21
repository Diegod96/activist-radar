/**
 * Read side of the release pipeline backed by Postgres (`pg.Pool`) or local PGlite.
 *
 * Every table is explicitly qualified as `activist_radar.<table>`, and every query method
 * executes inside a `REPEATABLE READ READ ONLY` transaction so concurrent publishes and
 * pruning never tear an in-flight read.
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
  ReleaseManifestSchema,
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
  type ReleaseManifest,
  type ReportingPerson,
  type SnapshotHandleInfo,
  type SnapshotReaderInterface,
  type TickerPivot13fHolder,
  type TickerPivotData,
  type TickerPivotQueryOptions,
} from '../shared/contracts.ts';
import { openDatabase, type DatabaseHandle, type SqlExecutor } from './pg-client.ts';

export interface SnapshotManagerOptions {
  releasesDir?: string;
  databaseUrl?: string;
  /** Kept for compatibility with existing callers; Postgres reads are always live. */
  pollIntervalMs?: number;
  onBeforeQuery?: (releaseId: string) => Promise<void> | void;
}

type Row = Record<string, unknown>;

interface PointerState {
  current: SnapshotHandleInfo;
  previous: SnapshotHandleInfo | null;
  retained: SnapshotHandleInfo[];
}

function parseManifest(raw: unknown): ReleaseManifest {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return ReleaseManifestSchema.parse(value);
}

async function readPointerState(conn: SqlExecutor): Promise<PointerState | null> {
  const pointerRows = await conn.query<{
    current_release_id: string;
    previous_release_id: string | null;
  }>('SELECT current_release_id, previous_release_id FROM activist_radar.release_pointer WHERE id = TRUE');
  const ptr = pointerRows[0];
  if (!ptr) return null;

  const ids =
    ptr.previous_release_id && ptr.previous_release_id !== ptr.current_release_id
      ? [ptr.current_release_id, ptr.previous_release_id]
      : [ptr.current_release_id];

  const releaseRows =
    ids.length === 2
      ? await conn.query<{ release_id: string; built_at: string; manifest_json: unknown }>(
          'SELECT release_id, built_at, manifest_json FROM activist_radar.releases WHERE release_id IN ($1, $2)',
          ids,
        )
      : await conn.query<{ release_id: string; built_at: string; manifest_json: unknown }>(
          'SELECT release_id, built_at, manifest_json FROM activist_radar.releases WHERE release_id = $1',
          [ids[0]],
        );

  const byId = new Map<string, SnapshotHandleInfo>();
  for (const row of releaseRows) {
    byId.set(row.release_id, {
      releaseId: row.release_id,
      builtAt: row.built_at,
      manifest: parseManifest(row.manifest_json),
    });
  }

  const current = byId.get(ptr.current_release_id);
  if (!current) return null;
  const previous = ptr.previous_release_id && ptr.previous_release_id !== ptr.current_release_id
    ? (byId.get(ptr.previous_release_id) ?? null)
    : null;
  const retained = previous ? [current, previous] : [current];
  return { current, previous, retained };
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
  WHERE release_id = $1`;

const ITEM_COLUMNS =
  'id, issuer_cik, ticker, issuer_name, pillar, headline, filed_at, status, withheld_reason, edgar_url';

export class SnapshotManager implements SnapshotReaderInterface {
  private readonly options: SnapshotManagerOptions;
  private readonly onBeforeQuery: SnapshotManagerOptions['onBeforeQuery'];
  private db: DatabaseHandle | null = null;
  private openPromise: Promise<DatabaseHandle> | null = null;
  private cachedRetainedIds: string[] = [];
  private closed = false;

  constructor(options: SnapshotManagerOptions) {
    this.options = options;
    this.onBeforeQuery = options.onBeforeQuery;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    await this.ensureDb();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    const db = await this.ensureDb();
    const state = await db.withConnection((conn) => readPointerState(conn));
    this.cachedRetainedIds = state ? state.retained.map((h) => h.releaseId) : [];
  }

  async getCurrentInfo(): Promise<SnapshotHandleInfo | null> {
    if (this.closed) return null;
    const db = await this.ensureDb();
    const state = await db.withConnection((conn) => readPointerState(conn));
    this.cachedRetainedIds = state ? state.retained.map((h) => h.releaseId) : [];
    return state?.current ?? null;
  }

  async getReleaseInfo(releaseId: string): Promise<SnapshotHandleInfo | null> {
    if (this.closed) return null;
    const db = await this.ensureDb();
    const state = await db.withConnection((conn) => readPointerState(conn));
    this.cachedRetainedIds = state ? state.retained.map((h) => h.releaseId) : [];
    return state?.retained.find((candidate) => candidate.releaseId === releaseId) ?? null;
  }

  getRetainedReleaseIds(): string[] {
    return [...this.cachedRetainedIds];
  }

  async getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => ({
      releaseId: info.releaseId,
      builtAt: info.builtAt,
      data: await queryOverview(conn, info.releaseId, options),
    }));
  }

  async getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => ({
      releaseId: info.releaseId,
      builtAt: info.builtAt,
      data: await queryCampaigns(conn, info.releaseId, options),
    }));
  }

  async getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => {
      const data = await queryCampaignDetail(conn, info.releaseId, campaignKey);
      return data ? { releaseId: info.releaseId, builtAt: info.builtAt, data } : null;
    });
  }

  async getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => ({
      releaseId: info.releaseId,
      builtAt: info.builtAt,
      data: await queryClusters(conn, info.releaseId, options),
    }));
  }

  async getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => {
      const data = await queryClusterDetail(conn, info.releaseId, clusterId);
      return data ? { releaseId: info.releaseId, builtAt: info.builtAt, data } : null;
    });
  }

  async getOverlap(options?: OverlapQueryOptions): Promise<ApiEnvelope<OverlapListData>> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => ({
      releaseId: info.releaseId,
      builtAt: info.builtAt,
      data: await queryOverlap(conn, info.releaseId, options),
    }));
  }

  async getOverlapEdgeDetail(
    edgeId: string,
    options?: OverlapEdgeDetailQueryOptions,
  ): Promise<ApiEnvelope<OverlapEdgeDetail> | null> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => {
      const data = await queryOverlapEdgeDetail(conn, info.releaseId, edgeId, Boolean(options?.commonStockOnly));
      return data ? { releaseId: info.releaseId, builtAt: info.builtAt, data } : null;
    });
  }

  async getManagerHoldings(
    managerCik: string,
    options?: ManagerHoldingsQueryOptions,
  ): Promise<ApiEnvelope<ManagerHoldingsDetail> | null> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => {
      const data = await queryManagerHoldings(conn, info.releaseId, managerCik, options);
      return data ? { releaseId: info.releaseId, builtAt: info.builtAt, data } : null;
    });
  }

  async getTickerPivot(
    issuerCik: string,
    options?: TickerPivotQueryOptions,
  ): Promise<ApiEnvelope<TickerPivotData> | null> {
    return this.withSelectedRelease(options?.releaseId, async (conn, info) => {
      const data = await queryTickerPivot(conn, info.releaseId, issuerCik, options);
      return data ? { releaseId: info.releaseId, builtAt: info.builtAt, data } : null;
    });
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

  private async withSelectedRelease<T>(
    requestedReleaseId: string | undefined,
    run: (conn: SqlExecutor, info: SnapshotHandleInfo) => Promise<T>,
  ): Promise<T> {
    const db = await this.ensureDb();
    return db.withReadTransaction(async (conn) => {
      const state = await readPointerState(conn);
      if (!state) {
        this.cachedRetainedIds = [];
        throw new NoReleasePublishedError();
      }
      this.cachedRetainedIds = state.retained.map((h) => h.releaseId);
      const selected = requestedReleaseId
        ? state.retained.find((h) => h.releaseId === requestedReleaseId)
        : state.current;
      if (!selected) {
        throw new ReleaseEvictedError(requestedReleaseId!, state.current.releaseId);
      }
      await this.onBeforeQuery?.(selected.releaseId);
      return run(conn, selected);
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

async function queryOverview(
  conn: SqlExecutor,
  releaseId: string,
  options: OverviewQueryOptions | undefined,
): Promise<OverviewData> {
  const where: string[] = ['release_id = $1'];
  const params: unknown[] = [releaseId];
  let idx = 2;

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = `$${idx++}`;
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0 OR strpos(lower(headline), ${p}) > 0)`,
    );
    params.push(q);
  }
  if (options?.pillar) {
    where.push(`pillar = $${idx++}`);
    params.push(options.pillar);
  }
  if (options?.status) {
    where.push(`status = $${idx++}`);
    params.push(options.status);
  }

  const itemsSql = `SELECT ${ITEM_COLUMNS} FROM activist_radar.overview_items WHERE ${where.join(' AND ')} ORDER BY filed_at DESC, id ASC`;
  const summaryRows = await conn.query(SUMMARY_SQL, [releaseId]);
  const summaryRow = summaryRows[0] ?? {};
  const itemRows = await conn.query(itemsSql, params);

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
    items: itemRows.map(rowToItem),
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
  WHERE release_id = $1`;

const CAMPAIGN_COLUMNS = `campaign_key, issuer_cik, ticker, issuer_name, lead_reporting_group_key, lead_activist_name,
  latest_form_type, latest_amendment_no, latest_filing_date, latest_acceptance_time, filing_count, exhibit_count,
  has_13g_switch, pre_xml_legacy_base, uncertainty_state, extraction_scope, exhibit_warnings_json,
  resolved_exhibits_digest, latest_edgar_url, extraction_status, catalyst_count`;

async function queryCampaigns(
  conn: SqlExecutor,
  releaseId: string,
  options: CampaignsQueryOptions | undefined,
): Promise<CampaignsListData> {
  const where: string[] = ['release_id = $1'];
  const params: unknown[] = [releaseId];
  let idx = 2;

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = `$${idx++}`;
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0` +
        ` OR strpos(lower(lead_activist_name), ${p}) > 0 OR strpos(lower(campaign_key), ${p}) > 0)`,
    );
    params.push(q);
  }
  if (options?.uncertaintyState) {
    where.push(`uncertainty_state = $${idx++}`);
    params.push(options.uncertaintyState);
  }
  if (options?.hasExhibitWarning === 'true') where.push(HAS_EXHIBIT_WARNING_SQL);
  if (options?.hasExhibitWarning === 'false') where.push(`NOT ${HAS_EXHIBIT_WARNING_SQL}`);
  if (options?.extractionStatus) {
    where.push(`extraction_status = $${idx++}`);
    params.push(options.extractionStatus);
  }
  if (options?.issuer) {
    where.push(`issuer_cik = $${idx++}`);
    params.push(options.issuer);
  }

  const listSql = `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d WHERE ${where.join(' AND ')}
    ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`;

  const s = (await conn.query(CAMPAIGNS_SUMMARY_SQL, [releaseId]))[0] ?? {};
  const rows = await conn.query(listSql, params);
  return CampaignsListDataSchema.parse({
    summary: {
      totalCampaigns: Number(s.total_campaigns ?? 0),
      certainCount: Number(s.certain_count ?? 0),
      uncertainCount: Number(s.uncertain_count ?? 0),
      preXmlLegacyCount: Number(s.pre_xml_legacy_count ?? 0),
      withExhibitWarningsCount: Number(s.with_exhibit_warnings_count ?? 0),
      switchFrom13gCount: Number(s.switch_from_13g_count ?? 0),
    },
    campaigns: rows.map(rowToCampaignSummary),
  });
}

async function queryCampaignDetail(
  conn: SqlExecutor,
  releaseId: string,
  campaignKey: string,
): Promise<CampaignDetail | null> {
  const campaignRow = (
    await conn.query(
      `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d WHERE release_id = $1 AND campaign_key = $2`,
      [releaseId, campaignKey],
    )
  )[0];
  if (!campaignRow) return null;
  const campaign = rowToCampaignSummary(campaignRow);

  const filingRows = await conn.query(
    'SELECT * FROM activist_radar.campaign_filings_13d WHERE release_id = $1 AND campaign_key = $2 ORDER BY filing_order ASC',
    [releaseId, campaignKey],
  );
  const personRows = await conn.query(
    'SELECT * FROM activist_radar.campaign_reporting_persons_13d WHERE release_id = $1 AND campaign_key = $2 ORDER BY accession ASC, row_index ASC',
    [releaseId, campaignKey],
  );
  const exhibitRows = await conn.query(
    'SELECT * FROM activist_radar.campaign_exhibits_13d WHERE release_id = $1 AND campaign_key = $2 ORDER BY accession ASC, exhibit_index ASC',
    [releaseId, campaignKey],
  );
  const paragraphRows = await conn.query(
    'SELECT * FROM activist_radar.campaign_paragraphs_13d WHERE release_id = $1 AND campaign_key = $2 ORDER BY history_order ASC',
    [releaseId, campaignKey],
  );
  const transitionRows = await conn.query(
    'SELECT * FROM activist_radar.campaign_transitions_13d WHERE release_id = $1 AND campaign_key = $2 ORDER BY transition_order ASC',
    [releaseId, campaignKey],
  );
  const extractionRow = (
    await conn.query(
      'SELECT * FROM activist_radar.campaign_extractions_13d WHERE release_id = $1 AND campaign_key = $2',
      [releaseId, campaignKey],
    )
  )[0];

  const personsByAccession = groupBy(personRows.map((r) => [String(r.accession), rowToReportingPerson(r)] as const));
  const exhibitsByAccession = groupBy(exhibitRows.map((r) => [String(r.accession), rowToExhibit(r)] as const));
  const filings = filingRows.map((r) =>
    rowToFiling(r, personsByAccession.get(String(r.accession)) ?? [], exhibitsByAccession.get(String(r.accession)) ?? []),
  );
  const historyParagraphs = paragraphRows.map(rowToParagraph);
  const currentState = campaign.uncertaintyState === 'certain' ? 'active' : 'verified_incremental';

  return CampaignDetailSchema.parse({
    campaign,
    resolvedExhibitsDigest: campaignRow.resolved_exhibits_digest,
    filings,
    currentActiveEvidence: historyParagraphs.filter((p) => p.state === currentState),
    historyParagraphs,
    transitions: transitionRows.map(rowToTransition),
    ...(extractionRow && { extraction: rowToExtraction(extractionRow) }),
  });
}

function rowToExtraction(row: Row): CampaignExtraction {
  return CampaignExtractionSchema.parse({
    status: row.status,
    cacheKey: row.cache_key,
    aiProfile: row.ai_profile,
    provider: row.provider,
    modelId: row.model_id,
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
    errorMessage: row.error_message,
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

const CLUSTERS_SUMMARY_SQL = `
  SELECT
    COUNT(*)::INTEGER AS total_clusters,
    (COUNT(*) FILTER (WHERE status = 'verified'))::INTEGER AS verified_clusters,
    (COUNT(*) FILTER (WHERE status = 'withheld'))::INTEGER AS withheld_clusters,
    (COALESCE(SUM(distinct_officer_count) FILTER (WHERE status = 'verified'), 0))::INTEGER AS total_officers,
    ROUND(COALESCE(SUM(total_usd) FILTER (WHERE status = 'verified'), 0)::NUMERIC, 2)::DOUBLE PRECISION AS total_usd,
    (COUNT(*) FILTER (WHERE status = 'verified' AND footnote_verified_open_market))::INTEGER AS open_market_verified_clusters
  FROM activist_radar.form4_clusters
  WHERE release_id = $1 AND window_key = $2`;

const AVAILABLE_TITLES_SQL = `
  SELECT DISTINCT trim(t.val) AS title
  FROM activist_radar.form4_clusters c,
    jsonb_array_elements_text(c.officer_titles_json) AS t(val)
  WHERE c.release_id = $1 AND c.window_key = $2 AND trim(t.val) <> ''
  ORDER BY title ASC`;

async function queryClusters(
  conn: SqlExecutor,
  releaseId: string,
  options: ClustersQueryOptions | undefined,
): Promise<ClustersListData> {
  const window = options?.window ?? '14d';
  const where: string[] = ['release_id = $1', 'window_key = $2'];
  const params: unknown[] = [releaseId, window];
  let idx = 3;

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const p = `$${idx++}`;
    where.push(
      `(strpos(lower(coalesce(ticker, '')), ${p}) > 0 OR strpos(lower(issuer_name), ${p}) > 0 OR strpos(lower(issuer_cik), ${p}) > 0` +
        ` OR strpos(lower(officer_titles_json::TEXT), ${p}) > 0 OR strpos(lower(cluster_id), ${p}) > 0)`,
    );
    params.push(q);
  }
  if (options?.status) {
    where.push(`status = $${idx++}`);
    params.push(options.status);
  }
  if (options?.issuer) {
    where.push(`issuer_cik = $${idx++}`);
    params.push(options.issuer);
  }
  const title = options?.title?.trim().toLowerCase();
  if (title) {
    where.push(
      `EXISTS (SELECT 1 FROM jsonb_array_elements_text(officer_titles_json) AS t(val) WHERE lower(trim(t.val)) = $${idx++})`,
    );
    params.push(title);
  }

  const listSql = `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE ${where.join(' AND ')}
    ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC,
      CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, cluster_id ASC`;

  const s = (await conn.query(CLUSTERS_SUMMARY_SQL, [releaseId, window]))[0] ?? {};
  const titles = await conn.query(AVAILABLE_TITLES_SQL, [releaseId, window]);
  const rows = await conn.query(listSql, params);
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
    availableTitles: titles.map((r) => String(r.title)),
    clusters: rows.map(rowToClusterSummary),
  });
}

async function queryClusterDetail(
  conn: SqlExecutor,
  releaseId: string,
  clusterId: string,
): Promise<Form4ClusterDetail | null> {
  const clusterRow = (
    await conn.query(
      `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE release_id = $1 AND cluster_id = $2`,
      [releaseId, clusterId],
    )
  )[0];
  if (!clusterRow) return null;

  const officerRows = await conn.query(
    'SELECT * FROM activist_radar.form4_cluster_officers WHERE release_id = $1 AND cluster_id = $2 ORDER BY officer_order ASC',
    [releaseId, clusterId],
  );
  const tradeRows = await conn.query(
    `SELECT t.* FROM activist_radar.form4_cluster_trades ct
     JOIN activist_radar.form4_trades t ON t.release_id = ct.release_id AND t.trade_id = ct.trade_id
     WHERE ct.release_id = $1 AND ct.cluster_id = $2 ORDER BY ct.trade_order ASC`,
    [releaseId, clusterId],
  );
  const recRows = await conn.query(
    `SELECT r.* FROM activist_radar.form4_cluster_reconciliations cr
     JOIN activist_radar.form4_reconciliations r ON r.release_id = cr.release_id AND r.id = cr.reconciliation_id
     WHERE cr.release_id = $1 AND cr.cluster_id = $2 ORDER BY cr.rec_order ASC`,
    [releaseId, clusterId],
  );
  return Form4ClusterDetailSchema.parse({
    cluster: rowToClusterSummary(clusterRow),
    officers: officerRows.map(rowToClusterOfficer),
    trades: tradeRows.map(rowToForm4Trade),
    reconciliations: recRows.map(rowToReconciliation),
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

async function queryOverlap(
  conn: SqlExecutor,
  releaseId: string,
  options: OverlapQueryOptions | undefined,
): Promise<OverlapListData> {
  const commonStockOnly = Boolean(options?.commonStockOnly);
  const empty = (quarter: string | null, availableQuarters: string[]) =>
    OverlapListDataSchema.parse({
      quarter,
      availableQuarters,
      commonStockOnly,
      summary: { verifiedManagers: 0, withheldManagers: 0, overlapPairs: 0, maxOverlapPct: null, uniqueSharedSecurities: 0 },
      edges: [],
      managers: [],
    });

  const availableQuarters = (
    await conn.query(
      'SELECT DISTINCT quarter_label FROM activist_radar.form13f_managers WHERE release_id = $1 ORDER BY quarter_label DESC',
      [releaseId],
    )
  ).map((r) => String(r.quarter_label));
  const quarter = options?.quarter ?? availableQuarters[0] ?? null;
  if (quarter === null) return empty(null, availableQuarters);

  let edges = (
    await conn.query(
      'SELECT * FROM activist_radar.form13f_overlap_edges WHERE release_id = $1 AND quarter_label = $2 AND common_stock_only = $3 ORDER BY edge_order ASC',
      [releaseId, quarter, commonStockOnly],
    )
  ).map(rowToOverlapEdge);
  let managers = (
    await conn.query(
      `SELECT * FROM activist_radar.form13f_managers WHERE release_id = $1 AND quarter_label = $2 ${MANAGER_ORDER_SQL}`,
      [releaseId, quarter],
    )
  ).map(rowToManagerSummary);

  const holdersMatching = async (predicate: string, params: unknown[]) =>
    new Set(
      (
        await conn.query(
          `SELECT DISTINCT manager_cik FROM activist_radar.form13f_positions
           WHERE release_id = $1 AND quarter_label = $2 AND delta_status <> 'exited'${commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
             AND ${predicate}`,
          [releaseId, quarter, ...params],
        )
      ).map((r) => String(r.manager_cik)),
    );

  const q = options?.q?.trim().toLowerCase();
  if (q) {
    const has = (value: string | null) => value !== null && value.toLowerCase().includes(q);
    const holders = await holdersMatching(
      `(strpos(lower(coalesce(ticker, '')), $3) > 0 OR strpos(lower(issuer_name), $3) > 0 OR strpos(lower(coalesce(issuer_cik, '')), $3) > 0)`,
      [q],
    );
    edges = edges.filter(
      (e) =>
        has(e.managerAName) ||
        has(e.managerACik) ||
        has(e.managerBName) ||
        has(e.managerBCik) ||
        e.sharedHoldings.some((h) => has(h.ticker) || has(h.issuerName) || has(h.issuerCik)),
    );
    managers = managers.filter((m) => has(m.managerName) || has(m.managerCik) || holders.has(m.managerCik));
  }
  const issuer = options?.issuer;
  if (issuer) {
    const holders = await holdersMatching('issuer_cik = $3', [issuer]);
    edges = edges.filter((e) => e.sharedHoldings.some((h) => h.issuerCik === issuer));
    managers = managers.filter((m) => holders.has(m.managerCik));
  }

  const verifiedManagers = managers.filter((m) => m.status === 'verified').length;
  return OverlapListDataSchema.parse({
    quarter,
    availableQuarters,
    commonStockOnly,
    summary: {
      verifiedManagers,
      withheldManagers: managers.length - verifiedManagers,
      overlapPairs: edges.length,
      maxOverlapPct: edges.length > 0 ? Math.max(...edges.map((e) => e.overlapPct)) : null,
      uniqueSharedSecurities: new Set(edges.flatMap((e) => e.sharedHoldings.map((h) => h.securityId))).size,
    },
    edges,
    managers,
  });
}

async function readManager(
  conn: SqlExecutor,
  releaseId: string,
  managerCik: string,
  quarter: string,
): Promise<Form13fManagerSummary | null> {
  const row = (
    await conn.query(
      'SELECT * FROM activist_radar.form13f_managers WHERE release_id = $1 AND manager_cik = $2 AND quarter_label = $3',
      [releaseId, managerCik, quarter],
    )
  )[0];
  return row ? rowToManagerSummary(row) : null;
}

async function readFilingAudits(
  conn: SqlExecutor,
  releaseId: string,
  managerCik: string,
  quarter: string,
): Promise<Form13fFilingAudit[]> {
  return (
    await conn.query(
      'SELECT * FROM activist_radar.form13f_filings WHERE release_id = $1 AND manager_cik = $2 AND quarter_label = $3 ORDER BY filing_order ASC',
      [releaseId, managerCik, quarter],
    )
  ).map(rowToFilingAudit);
}

async function queryOverlapEdgeDetail(
  conn: SqlExecutor,
  releaseId: string,
  edgeId: string,
  commonStockOnly: boolean,
): Promise<OverlapEdgeDetail | null> {
  const row = (
    await conn.query(
      'SELECT * FROM activist_radar.form13f_overlap_edges WHERE release_id = $1 AND edge_id = $2 AND common_stock_only = $3',
      [releaseId, edgeId, commonStockOnly],
    )
  )[0];
  if (!row) return null;
  const edge = rowToOverlapEdge(row);
  const managerA = await readManager(conn, releaseId, edge.managerACik, edge.quarterLabel);
  const managerB = await readManager(conn, releaseId, edge.managerBCik, edge.quarterLabel);
  if (!managerA || !managerB) {
    throw new Error(`13F edge ${edgeId} references a manager-quarter missing from the release`);
  }
  const comparisonPriorQuarter =
    managerA.priorStatus === 'verified' && managerB.priorStatus === 'verified' ? managerA.priorQuarterLabel : null;
  return OverlapEdgeDetailSchema.parse({
    edge,
    managerA,
    managerB,
    managerAFilings: await readFilingAudits(conn, releaseId, edge.managerACik, edge.quarterLabel),
    managerBFilings: await readFilingAudits(conn, releaseId, edge.managerBCik, edge.quarterLabel),
    comparisonPriorQuarter,
  });
}

async function queryManagerHoldings(
  conn: SqlExecutor,
  releaseId: string,
  managerCik: string,
  options: ManagerHoldingsQueryOptions | undefined,
): Promise<ManagerHoldingsDetail | null> {
  const commonStockOnly = Boolean(options?.commonStockOnly);
  const quarter =
    options?.quarter ??
    ((
      await conn.query(
        'SELECT max(quarter_label) AS quarter_label FROM activist_radar.form13f_managers WHERE release_id = $1 AND manager_cik = $2',
        [releaseId, managerCik],
      )
    )[0]?.quarter_label as string | null | undefined);
  if (!quarter) return null;
  const manager = await readManager(conn, releaseId, managerCik, quarter);
  if (!manager) return null;

  const positions = (
    await conn.query(
      `SELECT * FROM activist_radar.form13f_positions
       WHERE release_id = $1 AND manager_cik = $2 AND quarter_label = $3${commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
       ORDER BY CASE WHEN delta_status = 'exited' THEN 1 ELSE 0 END ASC,
         CASE WHEN delta_status = 'exited' THEN NULL ELSE conviction_rank END ASC NULLS LAST,
         CASE WHEN delta_status = 'exited' THEN NULL ELSE normalized_value_usd END DESC NULLS LAST,
         CASE WHEN delta_status = 'exited' THEN weight_delta_bps ELSE NULL END ASC NULLS LAST,
         security_id ASC`,
      [releaseId, managerCik, quarter],
    )
  ).map(rowToPosition);
  return ManagerHoldingsDetailSchema.parse({
    manager,
    commonStockOnly,
    positions,
    filings: await readFilingAudits(conn, releaseId, managerCik, quarter),
  });
}

async function queryTickerPivot(
  conn: SqlExecutor,
  releaseId: string,
  issuerCik: string,
  options: TickerPivotQueryOptions | undefined,
): Promise<TickerPivotData | null> {
  let f13Holders: TickerPivot13fHolder[] = [];
  let f13Issuer: { issuerName: string | null; ticker: string | null } = { issuerName: null, ticker: null };

  const quarter =
    options?.quarter ??
    ((
      await conn.query(
        `SELECT coalesce(max(quarter_label) FILTER (WHERE delta_status <> 'exited'), max(quarter_label)) AS quarter_label
         FROM activist_radar.form13f_positions WHERE release_id = $1 AND issuer_cik = $2`,
        [releaseId, issuerCik],
      )
    )[0]?.quarter_label as string | null | undefined);
  if (quarter) {
    const rows = await conn.query(
      `SELECT p.*, m.manager_name, m.period_of_report, m.status
       FROM activist_radar.form13f_positions p
       JOIN activist_radar.form13f_managers m
         ON m.release_id = p.release_id AND m.manager_cik = p.manager_cik AND m.quarter_label = p.quarter_label
       WHERE p.release_id = $1 AND p.issuer_cik = $2 AND p.quarter_label = $3
       ORDER BY CASE WHEN p.delta_status = 'exited' THEN 1 ELSE 0 END ASC, p.weight_pct DESC NULLS LAST,
         m.manager_name ASC, p.manager_cik ASC, p.security_id ASC`,
      [releaseId, issuerCik, quarter],
    );
    f13Holders = rows.map((r) =>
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
    const first = rows[0];
    if (first) {
      f13Issuer = {
        issuerName: (first.issuer_name as string | null) ?? null,
        ticker: (rows.find((r) => r.ticker !== null)?.ticker as string | undefined) ?? null,
      };
    }
  }

  const form4Clusters = (
    await conn.query(
      `SELECT ${CLUSTER_COLUMNS} FROM activist_radar.form4_clusters WHERE release_id = $1 AND issuer_cik = $2
       ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC, window_key ASC, cluster_id ASC`,
      [releaseId, issuerCik],
    )
  ).map(rowToClusterSummary);
  const campaigns13d = (
    await conn.query(
      `SELECT ${CAMPAIGN_COLUMNS} FROM activist_radar.campaigns_13d WHERE release_id = $1 AND issuer_cik = $2
       ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`,
      [releaseId, issuerCik],
    )
  ).map(rowToCampaignSummary);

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
