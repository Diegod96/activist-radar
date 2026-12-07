/**
 * Read side of the release pipeline. Follows `releases/current.json`, opens each immutable
 * release READ_ONLY, keeps current + 1 prior handle for `?releaseId=` drill-downs, and closes
 * evicted handles only after their in-flight queries drain.
 *
 * It watches the releases *directory* (a watch on current.json itself would follow the old
 * inode after the builder's rename on macOS) and also polls current.json as a fallback.
 */
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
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
  NoReleasePublishedError,
  OverviewItemSchema,
  ReportingPersonSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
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
  type OverviewData,
  type OverviewItem,
  type OverviewQueryOptions,
  type ReleaseManifest,
  type ReportingPerson,
  type SnapshotHandleInfo,
  type SnapshotReaderInterface,
} from '../shared/contracts.ts';
import { MANIFEST_FILE, RELEASE_DB_FILE, isValidReleaseId, readCurrentPointer } from './builder.ts';

export interface SnapshotManagerOptions {
  releasesDir: string;
  pollIntervalMs?: number; // default 5000
  onBeforeQuery?: (releaseId: string) => Promise<void> | void; // optional test hook for ref-count drain test
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;

interface ReleaseHandle {
  releaseId: string;
  builtAt: string;
  manifest: ReleaseManifest;
  instance: DuckDBInstance;
  inFlight: number;
  draining: boolean;
  closed: boolean;
}

const SUMMARY_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_items,
    CAST(COUNT(*) FILTER (WHERE status = 'verified') AS INTEGER) AS verified_count,
    CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_count,
    CAST(COUNT(*) FILTER (WHERE pillar = '13d') AS INTEGER) AS d13,
    CAST(COUNT(*) FILTER (WHERE pillar = 'form4') AS INTEGER) AS form4,
    CAST(COUNT(*) FILTER (WHERE pillar = '13f') AS INTEGER) AS f13
  FROM overview_items`;

const ITEM_COLUMNS =
  'id, issuer_cik, ticker, issuer_name, pillar, headline, filed_at, status, withheld_reason, edgar_url';

export class SnapshotManager implements SnapshotReaderInterface {
  private readonly releasesDir: string;
  private readonly pollIntervalMs: number;
  private readonly onBeforeQuery: SnapshotManagerOptions['onBeforeQuery'];
  /** Retained handles, current first. */
  private handles: ReleaseHandle[] = [];
  /** Every handle not yet closed (retained + draining). */
  private readonly openHandles = new Set<ReleaseHandle>();
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refreshChain: Promise<void> = Promise.resolve();
  private queuedRefresh: Promise<void> | null = null;
  private closed = false;

  constructor(options: SnapshotManagerOptions) {
    this.releasesDir = options.releasesDir;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.onBeforeQuery = options.onBeforeQuery;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    await mkdir(this.releasesDir, { recursive: true });
    await this.refresh();
    if (this.closed) return;
    try {
      this.watcher = watch(this.releasesDir, { persistent: false }, () => this.backgroundRefresh());
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null; // the poll timer keeps us current
      });
    } catch {
      this.watcher = null;
    }
    this.pollTimer = setInterval(() => this.backgroundRefresh(), this.pollIntervalMs);
    this.pollTimer.unref();
  }

  /**
   * Re-reads current.json and switches to the release it names. Calls are serialized; a call
   * made while another refresh is still queued shares that queued run.
   */
  refresh(): Promise<void> {
    if (this.queuedRefresh) return this.queuedRefresh;
    const run = this.refreshChain.then(() => {
      this.queuedRefresh = null;
      return this.doRefresh();
    });
    this.queuedRefresh = run;
    this.refreshChain = run.catch(() => undefined);
    return run;
  }

  getCurrentInfo(): SnapshotHandleInfo | null {
    const current = this.handles[0];
    return current ? { releaseId: current.releaseId, builtAt: current.builtAt, manifest: current.manifest } : null;
  }

  async getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    const current = this.handles[0];
    if (!current) throw new NoReleasePublishedError();
    const handle = options?.releaseId ? this.handles.find((h) => h.releaseId === options.releaseId) : current;
    if (!handle) throw new ReleaseEvictedError(options!.releaseId!, current.releaseId);

    handle.inFlight++; // synchronously after selection, so eviction cannot close it under us
    try {
      await this.onBeforeQuery?.(handle.releaseId);
      const data = await queryOverview(handle, options);
      return { releaseId: handle.releaseId, builtAt: handle.builtAt, data };
    } finally {
      handle.inFlight--;
      if (handle.draining && handle.inFlight === 0) this.closeHandle(handle);
    }
  }

  async getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>> {
    return this.withHandle(options?.releaseId, async (handle) => ({
      releaseId: handle.releaseId,
      builtAt: handle.builtAt,
      data: await queryCampaigns(handle, options),
    }));
  }

  async getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryCampaignDetail(handle, campaignKey);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  async getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>> {
    return this.withHandle(options?.releaseId, async (handle) => ({
      releaseId: handle.releaseId,
      builtAt: handle.builtAt,
      data: await queryClusters(handle, options),
    }));
  }

  async getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryClusterDetail(handle, clusterId);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  getRetainedReleaseIds(): string[] {
    return this.handles.map((h) => h.releaseId);
  }

  isHandleClosed(releaseId: string): boolean {
    for (const handle of this.openHandles) if (handle.releaseId === releaseId) return false;
    return true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    await this.refreshChain;
    const retained = this.handles;
    this.handles = [];
    for (const handle of retained) this.retire(handle);
  }

  // -------------------------------------------------------------------------

  private selectHandle(releaseId: string | undefined): ReleaseHandle {
    if (this.closed) throw new Error('SnapshotManager is closed');
    const current = this.handles[0];
    if (!current) throw new NoReleasePublishedError();
    const handle = releaseId ? this.handles.find((h) => h.releaseId === releaseId) : current;
    if (!handle) throw new ReleaseEvictedError(releaseId!, current.releaseId);
    return handle;
  }

  /** Selects a handle and holds a ref-count on it for the whole query, closing it if it drained. */
  private async withHandle<T>(releaseId: string | undefined, run: (handle: ReleaseHandle) => Promise<T>): Promise<T> {
    const handle = this.selectHandle(releaseId);
    handle.inFlight++; // synchronously after selection, so eviction cannot close it under us
    try {
      await this.onBeforeQuery?.(handle.releaseId);
      return await run(handle);
    } finally {
      handle.inFlight--;
      if (handle.draining && handle.inFlight === 0) this.closeHandle(handle);
    }
  }

  private backgroundRefresh(): void {
    if (this.closed) return;
    this.refresh().catch((error: unknown) => {
      console.warn(`[snapshot] refresh failed, still serving ${this.handles[0]?.releaseId ?? 'nothing'}: ${(error as Error).message}`);
    });
  }

  private async doRefresh(): Promise<void> {
    if (this.closed) return;
    const pointer = await readCurrentPointer(this.releasesDir);
    if (!pointer) return;

    const desiredIds = [pointer.releaseId];
    if (pointer.previousReleaseId && pointer.previousReleaseId !== pointer.releaseId) {
      desiredIds.push(pointer.previousReleaseId);
    }
    if (
      this.handles.length === desiredIds.length &&
      this.handles.every((handle, index) => handle.releaseId === desiredIds[index])
    ) {
      return;
    }

    const existingById = new Map(this.handles.map((handle) => [handle.releaseId, handle]));
    const opened: ReleaseHandle[] = [];
    try {
      let currentHandle = existingById.get(pointer.releaseId);
      if (!currentHandle) {
        currentHandle = await this.openHandle(pointer.releaseId);
        opened.push(currentHandle);
      }

      const nextHandles: ReleaseHandle[] = [currentHandle];
      const previousId = desiredIds[1];
      if (previousId) {
        let previousHandle = existingById.get(previousId);
        if (!previousHandle) {
          try {
            previousHandle = await this.openHandle(previousId);
            opened.push(previousHandle);
          } catch {
            // The prior release may have been removed externally; keep serving current.
          }
        }
        if (previousHandle) nextHandles.push(previousHandle);
      }

      if (this.closed) {
        for (const handle of opened) this.retire(handle);
        return;
      }

      const retainedSet = new Set(nextHandles);
      const evicted = this.handles.filter((handle) => !retainedSet.has(handle));
      this.handles = nextHandles;
      for (const handle of evicted) this.retire(handle);
    } catch (error) {
      for (const handle of opened) this.retire(handle);
      throw error;
    }
  }

  private async openHandle(releaseId: string): Promise<ReleaseHandle> {
    if (!isValidReleaseId(releaseId)) throw new Error(`current.json names an invalid releaseId ${JSON.stringify(releaseId)}`);
    const releaseDir = join(this.releasesDir, releaseId);
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(releaseDir, MANIFEST_FILE), 'utf8')));
    if (manifest.releaseId !== releaseId) {
      throw new Error(`Manifest in ${releaseDir} is for release ${manifest.releaseId}, expected ${releaseId}`);
    }
    const instance = await DuckDBInstance.create(join(releaseDir, RELEASE_DB_FILE), { access_mode: 'READ_ONLY' });
    const handle: ReleaseHandle = {
      releaseId,
      builtAt: manifest.builtAt,
      manifest,
      instance,
      inFlight: 0,
      draining: false,
      closed: false,
    };
    this.openHandles.add(handle);
    return handle;
  }

  private retire(handle: ReleaseHandle): void {
    handle.draining = true;
    if (handle.inFlight === 0) this.closeHandle(handle);
  }

  private closeHandle(handle: ReleaseHandle): void {
    if (handle.closed) return;
    handle.closed = true;
    this.openHandles.delete(handle);
    handle.instance.closeSync();
  }
}

async function queryOverview(handle: ReleaseHandle, options: OverviewQueryOptions | undefined): Promise<OverviewData> {
  const where: string[] = [];
  const params: DuckDBValue[] = [];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?) OR contains(lower(headline), ?))`,
    );
    params.push(q, q, q, q);
  }
  if (options?.pillar) {
    where.push('pillar = ?');
    params.push(options.pillar);
  }
  if (options?.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  const itemsSql = `SELECT ${ITEM_COLUMNS} FROM overview_items${
    where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY filed_at DESC, id ASC`;

  // A connection per query keeps concurrent requests independent; the handle's instance
  // stays open until every in-flight query has finished.
  const conn = await handle.instance.connect();
  try {
    const summaryRow = (await conn.runAndReadAll(SUMMARY_SQL)).getRowObjectsJson()[0] ?? {};
    const itemRows = (await conn.runAndReadAll(itemsSql, params)).getRowObjectsJson();
    // Summary always reflects the whole release so KPIs stay stable when filters match nothing.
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
  } finally {
    conn.closeSync();
  }
}

function rowToItem(row: Record<string, unknown>): OverviewItem {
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
// Phase 1: Schedule 13D campaigns
// ---------------------------------------------------------------------------

const HAS_EXHIBIT_WARNING_SQL = `(exhibit_warnings_json <> '[]')`;

const CAMPAIGNS_SUMMARY_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_campaigns,
    CAST(COUNT(*) FILTER (WHERE uncertainty_state = 'certain') AS INTEGER) AS certain_count,
    CAST(COUNT(*) FILTER (WHERE uncertainty_state = 'uncertain_amendment_target') AS INTEGER) AS uncertain_count,
    CAST(COUNT(*) FILTER (WHERE pre_xml_legacy_base) AS INTEGER) AS pre_xml_legacy_count,
    CAST(COUNT(*) FILTER (WHERE ${HAS_EXHIBIT_WARNING_SQL}) AS INTEGER) AS with_exhibit_warnings_count,
    CAST(COUNT(*) FILTER (WHERE has_13g_switch) AS INTEGER) AS switch_from_13g_count
  FROM campaigns_13d`;

const CAMPAIGN_COLUMNS = `campaign_key, issuer_cik, ticker, issuer_name, lead_reporting_group_key, lead_activist_name,
  latest_form_type, latest_amendment_no, latest_filing_date, latest_acceptance_time, filing_count, exhibit_count,
  has_13g_switch, pre_xml_legacy_base, uncertainty_state, extraction_scope, exhibit_warnings_json,
  resolved_exhibits_digest, latest_edgar_url, extraction_status, catalyst_count`;

type Row = Record<string, unknown>;

async function withConnection<T>(handle: ReleaseHandle, run: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
  const conn = await handle.instance.connect();
  try {
    return await run(conn);
  } finally {
    conn.closeSync();
  }
}

async function readRows(conn: DuckDBConnection, sql: string, params: DuckDBValue[] = []): Promise<Row[]> {
  return (await conn.runAndReadAll(sql, params)).getRowObjectsJson() as Row[];
}

function jsonArray(value: unknown): unknown[] {
  const parsed: unknown = JSON.parse(String(value ?? '[]'));
  return Array.isArray(parsed) ? parsed : [];
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

async function queryCampaigns(handle: ReleaseHandle, options: CampaignsQueryOptions | undefined): Promise<CampaignsListData> {
  const where: string[] = [];
  const params: DuckDBValue[] = [];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?)` +
        ` OR contains(lower(lead_activist_name), ?) OR contains(lower(campaign_key), ?))`,
    );
    params.push(q, q, q, q, q);
  }
  if (options?.uncertaintyState) {
    where.push('uncertainty_state = ?');
    params.push(options.uncertaintyState);
  }
  if (options?.hasExhibitWarning === 'true') where.push(HAS_EXHIBIT_WARNING_SQL);
  if (options?.hasExhibitWarning === 'false') where.push(`NOT ${HAS_EXHIBIT_WARNING_SQL}`);
  if (options?.extractionStatus) {
    where.push('extraction_status = ?');
    params.push(options.extractionStatus);
  }
  const listSql = `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns_13d${
    where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`;

  return withConnection(handle, async (conn) => {
    // Summary always reflects the whole release so KPIs stay stable when filters match nothing.
    const s = (await readRows(conn, CAMPAIGNS_SUMMARY_SQL))[0] ?? {};
    const rows = await readRows(conn, listSql, params);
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
  });
}

async function queryCampaignDetail(handle: ReleaseHandle, campaignKey: string): Promise<CampaignDetail | null> {
  return withConnection(handle, async (conn) => {
    const campaignRow = (
      await readRows(conn, `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns_13d WHERE campaign_key = ?`, [campaignKey])
    )[0];
    if (!campaignRow) return null;
    const campaign = rowToCampaignSummary(campaignRow);

    const filingRows = await readRows(
      conn,
      'SELECT * FROM campaign_filings_13d WHERE campaign_key = ? ORDER BY filing_order ASC',
      [campaignKey],
    );
    const personRows = await readRows(
      conn,
      'SELECT * FROM campaign_reporting_persons_13d WHERE campaign_key = ? ORDER BY accession ASC, row_index ASC',
      [campaignKey],
    );
    const exhibitRows = await readRows(
      conn,
      'SELECT * FROM campaign_exhibits_13d WHERE campaign_key = ? ORDER BY accession ASC, exhibit_index ASC',
      [campaignKey],
    );
    const paragraphRows = await readRows(
      conn,
      'SELECT * FROM campaign_paragraphs_13d WHERE campaign_key = ? ORDER BY history_order ASC',
      [campaignKey],
    );
    const transitionRows = await readRows(
      conn,
      'SELECT * FROM campaign_transitions_13d WHERE campaign_key = ? ORDER BY transition_order ASC',
      [campaignKey],
    );
    const extractionRow = (
      await readRows(conn, 'SELECT * FROM campaign_extractions_13d WHERE campaign_key = ?', [campaignKey])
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

function groupBy<T>(entries: ReadonlyArray<readonly [string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, value] of entries) {
    const list = out.get(key);
    if (list) list.push(value);
    else out.set(key, [value]);
  }
  return out;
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
  }; // validated by CampaignDetailSchema.parse in the caller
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
    CAST(COUNT(*) AS INTEGER) AS total_clusters,
    CAST(COUNT(*) FILTER (WHERE status = 'verified') AS INTEGER) AS verified_clusters,
    CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_clusters,
    CAST(COALESCE(SUM(distinct_officer_count) FILTER (WHERE status = 'verified'), 0) AS INTEGER) AS total_officers,
    CAST(ROUND(COALESCE(SUM(total_usd) FILTER (WHERE status = 'verified'), 0), 2) AS DOUBLE) AS total_usd,
    CAST(COUNT(*) FILTER (WHERE status = 'verified' AND footnote_verified_open_market) AS INTEGER) AS open_market_verified_clusters
  FROM form4_clusters
  WHERE window_key = ?`;

const AVAILABLE_TITLES_SQL = `
  SELECT DISTINCT trim(CAST(title AS VARCHAR)) AS title
  FROM (SELECT unnest(CAST(officer_titles_json AS VARCHAR[])) AS title FROM form4_clusters WHERE window_key = ?)
  WHERE trim(CAST(title AS VARCHAR)) <> ''
  ORDER BY title ASC`;

async function queryClusters(handle: ReleaseHandle, options: ClustersQueryOptions | undefined): Promise<ClustersListData> {
  const window = options?.window ?? '14d';
  const where: string[] = ['window_key = ?'];
  const params: DuckDBValue[] = [window];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?)` +
        ` OR contains(lower(officer_titles_json), ?) OR contains(lower(cluster_id), ?))`,
    );
    params.push(q, q, q, q, q);
  }
  if (options?.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  const title = options?.title?.trim().toLowerCase();
  if (title) {
    where.push(`list_contains(list_transform(CAST(officer_titles_json AS VARCHAR[]), t -> lower(trim(t))), ?)`);
    params.push(title);
  }
  const listSql = `SELECT ${CLUSTER_COLUMNS} FROM form4_clusters WHERE ${where.join(' AND ')}
    ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC,
      CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, cluster_id ASC`;

  return withConnection(handle, async (conn) => {
    // Summary and titles reflect the whole selected window so KPIs stay stable when filters match nothing.
    const s = (await readRows(conn, CLUSTERS_SUMMARY_SQL, [window]))[0] ?? {};
    const titles = await readRows(conn, AVAILABLE_TITLES_SQL, [window]);
    const rows = await readRows(conn, listSql, params);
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
  });
}

async function queryClusterDetail(handle: ReleaseHandle, clusterId: string): Promise<Form4ClusterDetail | null> {
  return withConnection(handle, async (conn) => {
    const clusterRow = (await readRows(conn, `SELECT ${CLUSTER_COLUMNS} FROM form4_clusters WHERE cluster_id = ?`, [clusterId]))[0];
    if (!clusterRow) return null;
    const officerRows = await readRows(
      conn,
      'SELECT * FROM form4_cluster_officers WHERE cluster_id = ? ORDER BY officer_order ASC',
      [clusterId],
    );
    const tradeRows = await readRows(
      conn,
      `SELECT t.* FROM form4_cluster_trades ct JOIN form4_trades t ON t.trade_id = ct.trade_id
       WHERE ct.cluster_id = ? ORDER BY ct.trade_order ASC`,
      [clusterId],
    );
    const recRows = await readRows(
      conn,
      `SELECT r.* FROM form4_cluster_reconciliations cr JOIN form4_reconciliations r ON r.id = cr.reconciliation_id
       WHERE cr.cluster_id = ? ORDER BY cr.rec_order ASC`,
      [clusterId],
    );
    return Form4ClusterDetailSchema.parse({
      cluster: rowToClusterSummary(clusterRow),
      officers: officerRows.map(rowToClusterOfficer),
      trades: tradeRows.map(rowToForm4Trade),
      reconciliations: recRows.map(rowToReconciliation),
    });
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
