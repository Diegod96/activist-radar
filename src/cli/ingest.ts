/**
 * `pnpm ingest [--source 13d|form4|13f|all] [--date YYYY-MM-DD | --quarter YYYY-QN] [--limit n]
 *   [--data-dir path] [--seed-file path] [--form345-zip path] [--form13f-zip path]
 *   [--company-tickers-json path [--company-tickers-as-of YYYY-MM-DD]]
 *   [--13f-mode seed_only|full_universe]`
 *
 * `--source` defaults to `13d`. `form4` downloads daily Form 4 / 4/A submissions discovered in
 * `master.idx` (or, with `--form345-zip`, imports a local SEC quarterly Form 3/4/5 data set
 * without any network access) and writes content-addressed bundles under `<dataDir>/raw/form4/`.
 * `13f` imports a quarterly Form 13F data set (downloaded, or local with `--form13f-zip` and no
 * network access), marks seed-cohort managers, and writes a `Form13fBundleInput` bundle under
 * `<dataDir>/raw/13f/`. `--13f-mode seed_only` skips non-seed managers while parsing (low memory, no
 * peer pricing); `full_universe` (the default here) keeps them. `all` runs every source.
 *
 * Live Schedule 13D / exhibit download through the rate-limited `SecFetcher`: discovers
 * seed-scoped `SCHEDULE 13D` / `SCHEDULE 13D/A` filings from `master.idx`, fetches each filing's
 * `-index.htm` and `primary_doc.xml`, parses EX-99 / EX-99.* exhibits (HTML locally, PDFs through
 * the cached LiteParse pipeline under `<dataDir>/cache/parsed-exhibits/`), groups filings into
 * campaigns and writes one content-addressed, atomic bundle per campaign under
 * `<dataDir>/raw/13d/`. `pnpm build` replays those bundles deterministically.
 *
 * A run that downloads holds the refresh lock, so it needs the same database settings as `pnpm refresh`.
 *
 * Exit codes: 0 ok (individual filing failures are reported, not fatal), 1 usage/config error,
 * missing `SEC_USER_AGENT`, or a refresh that is running.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  Form13fBundleInputSchema,
  SeedActivistsConfigSchema,
  type ExhibitBlock,
  type FilingExhibit,
  type Form4FilingInput,
  type Form13fFilingRawInput,
  type Form4FormType,
  type Schedule13dFormType,
  type SeedActivistsConfig,
} from '../shared/contracts.ts';
import {
  buildCompanyTickersUrl,
  buildDailyMasterIdxUrl,
  buildFilingDocumentUrl,
  buildQuarterlyMasterIdxUrl,
  buildSeedActivistMap,
  buildSubmissionsUrl,
  computeCampaignKey,
  discover13dFromMasterIdx,
  discover13fFromMasterIdx,
  discoverForm4FromMasterIdx,
  FORM13F_POST_2023_CUTOFF,
  form13fArchiveWindow,
  form13fArchiveWindowForDate,
  resolveLeadReportingGroupKey,
  type MasterIdxEntry,
} from '../sec/edgar-index.ts';
import { MissingUserAgentError, SEC_MIN_SPACING_MS, SecFetcher, SecHttpError, writeContentAddressedSnapshot } from '../sec/fetcher.ts';
import { releasesDirFor } from '../db/builder.ts';
import { acquireBuildLock, BuildLockHeldError, commitLiveInput, type BuildLockHandle } from '../db/lock.ts';
import { resolveRefreshDatabaseUrl } from '../db/pg-client.ts';
import {
  discoverExhibitsFromIndexHtml,
  extractHtmlExhibitBlocks,
  type DiscoveredExhibit,
} from '../ingest/13d/exhibit-discovery.ts';
import { parseExhibitPdf, PermanentCloudRejectionError, type ParseExhibitPdfOptions } from '../ingest/13d/pdf-pipeline.ts';
import {
  sortCampaignFilings,
  type ReconstructCampaignInput,
  type ReconstructFilingInput,
} from '../ingest/13d/state-machine.ts';
import { parsePrimaryDoc13dXml } from '../ingest/13d/xml-parser.ts';
import { enrichAcceptanceTimesFromSubmissions, parseCompanyTickersJson, parseForm13fZip } from '../ingest/13f/bulk-tsv-parser.ts';
import { validCusipHash } from '../ingest/13f/security-resolver.ts';
import { parseForm345Zip } from '../ingest/form4/bulk-tsv-parser.ts';
import type { Form13fParseOptions } from '../ingest/13f/bulk-tsv-parser.ts';
import { compareFilingChronology } from '../ingest/form4/reconciler.ts';
import { parseForm4Xml } from '../ingest/form4/xml-parser.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';

export const DEFAULT_INGEST_LIMIT = 25;
export const DEFAULT_SEED_FILE = 'config/seed-activists.json';
const PRIMARY_DOC_FILENAME = 'primary_doc.xml';

export interface FilingFailure {
  accession: string;
  message: string;
  /** False only when the filing itself is at fault, so another attempt would fail the same way. */
  retryable?: boolean;
  httpStatus?: number;
}

/** Statuses that describe the requested document. Any other status may be throttling, blocking or an outage. */
const PERMANENT_HTTP_STATUSES = new Set([400, 404, 410, 422]);

/** The filing's complete content was received but cannot be parsed. */
class DeterministicFilingParseError extends Error {}

/** Wrap only synchronous parsing of fetched content, never the fetch. */
function parseFiling<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new DeterministicFilingParseError((error as Error).message, { cause: error });
  }
}

/** Anything not known to be the filing's own fault is worth retrying. */
function isRetryableFailure(error: unknown): boolean {
  if (error instanceof SecHttpError) return !PERMANENT_HTTP_STATUSES.has(error.status);
  return !(error instanceof DeterministicFilingParseError);
}

/** Reads text through `fetchBuffer`, where the refresh fetcher rejects a truncated body. */
async function fetchText(fetcher: SecFetcher, url: string): Promise<string> {
  return new TextDecoder().decode(await fetcher.fetchBuffer(url));
}

function filingFailure(accession: string, error: unknown): FilingFailure {
  return {
    accession,
    message: (error as Error).message,
    retryable: isRetryableFailure(error),
    ...(error instanceof SecHttpError ? { httpStatus: error.status } : {}),
  };
}

export interface Ingest13dOptions {
  fetcher: SecFetcher;
  dataDir: string;
  seedConfig: SeedActivistsConfig;
  /** Quarterly or daily `master.idx` URLs to scan. */
  indexUrls: ReadonlyArray<string>;
  /** Most filings to download this run (oldest first). Default 25. */
  limit?: number;
  liteParse?: ParseExhibitPdfOptions['liteParse'];
  cloudClient?: ParseExhibitPdfOptions['cloudClient'];
  log?: (message: string) => void;
}

export interface Ingest13dResult {
  discovered: number;
  ingested: number;
  failures: FilingFailure[];
  bundles: Array<{ campaignKey: string; path: string; filingCount: number }>;
}

/** Downloads, parses and bundles seed-scoped Schedule 13D filings. Every SEC call goes through `fetcher`. */
export async function ingest13dFilings(options: Ingest13dOptions): Promise<Ingest13dResult> {
  const log = options.log ?? (() => undefined);
  const limit = options.limit ?? DEFAULT_INGEST_LIMIT;
  const seedMap = buildSeedActivistMap(options.seedConfig.activists);
  const allowedCiks = new Set(seedMap.keys());

  const byAccession = new Map<string, MasterIdxEntry>();
  for (const url of options.indexUrls) {
    for (const entry of await discover13dFromMasterIdx(options.fetcher, url, { allowedCiks })) {
      if (!byAccession.has(entry.accession)) byAccession.set(entry.accession, entry);
    }
  }
  const entries = [...byAccession.values()]
    .sort((a, b) => (a.dateFiled !== b.dateFiled ? (a.dateFiled < b.dateFiled ? -1 : 1) : a.accession < b.accession ? -1 : 1))
    .slice(0, limit);
  log(`[ingest] ${byAccession.size} seed Schedule 13D filing(s) discovered; downloading ${entries.length}`);

  const campaigns = new Map<string, ReconstructCampaignInput & { filings: ReconstructFilingInput[] }>();
  const failures: Ingest13dResult['failures'] = [];
  for (const entry of entries) {
    try {
      const { filing, issuerCik, issuerName, reportingPersons } = await ingestFiling(options, entry);
      const { lead, campaignKey } = parseFiling(() => {
        const group = resolveLeadReportingGroupKey(reportingPersons, seedMap);
        return { lead: group, campaignKey: computeCampaignKey(issuerCik, group.key) };
      });
      const campaign = campaigns.get(campaignKey) ?? {
        campaignKey,
        issuerCik,
        ticker: null,
        issuerName,
        leadReportingGroupKey: lead.key,
        leadActivistName: lead.displayName,
        filings: [],
      };
      campaign.filings.push(filing);
      campaigns.set(campaignKey, campaign);
      log(`[ingest] ${entry.accession} ${entry.formType} -> ${campaignKey}`);
    } catch (error) {
      const message = (error as Error).message;
      failures.push(filingFailure(entry.accession, error));
      log(`[ingest] ${entry.accession} failed: ${message}`);
    }
  }

  const bundleDir = join(options.dataDir, 'raw', '13d');
  const bundles: Ingest13dResult['bundles'] = [];
  for (const campaign of [...campaigns.values()].sort((a, b) => (a.campaignKey < b.campaignKey ? -1 : 1))) {
    const bundle: ReconstructCampaignInput[] = [{ ...campaign, filings: sortCampaignFilings(campaign.filings) }];
    const baseName = `campaign-${campaign.campaignKey.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    const written = await writeIngestSnapshot(options.dataDir, bundleDir, baseName, `${JSON.stringify(bundle, null, 2)}\n`);
    bundles.push({ campaignKey: campaign.campaignKey, path: written.filePath, filingCount: campaign.filings.length });
  }
  return { discovered: byAccession.size, ingested: entries.length - failures.length, failures, bundles };
}

async function ingestFiling(options: Ingest13dOptions, entry: MasterIdxEntry) {
  const { fetcher } = options;
  const indexHtml = await fetchText(fetcher, entry.filingIndexUrl);
  const xml = await fetchText(fetcher, buildFilingDocumentUrl(entry.cik, entry.accession, PRIMARY_DOC_FILENAME));
  const accepted = /Accepted<\/div>\s*<div[^>]*class="info"[^>]*>\s*([\d-]+ [\d:]+)/i.exec(indexHtml)?.[1];
  const parsed = parseFiling(() => parsePrimaryDoc13dXml(xml, {
    accession: entry.accession,
    filingDate: entry.dateFiled,
    formType: entry.formType as Schedule13dFormType,
    sgmlHeader: accepted ? `<ACCEPTANCE-DATETIME>${accepted.replace(' ', 'T')}` : undefined,
    edgarUrl: entry.filingIndexUrl,
  }));

  const exhibits: FilingExhibit[] = [];
  const exhibitBlocks: ExhibitBlock[] = [];
  const discoveredExhibits = parseFiling(() =>
    discoverExhibitsFromIndexHtml(indexHtml, { cik: entry.cik, accession: entry.accession }));
  for (const discovered of discoveredExhibits) {
    const { exhibit, blocks } = await parseExhibit(options, discovered);
    exhibits.push(exhibit);
    exhibitBlocks.push(...blocks);
  }

  const issuerCusipHash = validCusipHash(parsed.issuerCusip);
  const filing: ReconstructFilingInput = {
    accession: entry.accession,
    formType: parsed.formType,
    amendmentNo: parsed.amendmentNo,
    filingDate: parsed.filingDate,
    ...(issuerCusipHash !== null && { issuerCusipHash }),
    edgarAcceptanceTime: parsed.edgarAcceptanceTime,
    previouslyFiledFlag: parsed.previouslyFiledFlag,
    item4Text: parsed.item4Text,
    item4Blocks: parsed.item4Blocks.map((block) => block.text),
    reportingPersons: parsed.reportingPersons,
    exhibits,
    exhibitBlocks,
    edgarUrl: entry.filingIndexUrl,
  };
  return { filing, issuerCik: parsed.issuerCik, issuerName: parsed.issuerName, reportingPersons: parsed.reportingPersons };
}

/**
 * Parses one EX-99 exhibit. `FilingExhibit.sequence` carries the citation token
 * (`exhibitSeq`, e.g. `EX99.1`) so the state machine can join blocks back to their exhibit.
 */
async function parseExhibit(
  options: Ingest13dOptions,
  discovered: DiscoveredExhibit,
): Promise<{ exhibit: FilingExhibit; blocks: ExhibitBlock[] }> {
  const base = {
    accession: discovered.accession,
    sequence: discovered.exhibitSeq,
    docType: discovered.docType,
    filename: discovered.filename,
    description: discovered.description,
    edgarUrl: discovered.edgarUrl,
    kind: discovered.kind,
  };
  if (discovered.kind === 'html') {
    const html = await fetchText(options.fetcher, discovered.edgarUrl);
    const result = parseFiling(() => extractHtmlExhibitBlocks(html, discovered));
    return {
      exhibit: {
        ...base,
        parseQuality: result.parseQuality,
        parseState: result.parseState,
        totalPages: null,
        unresolvedScannedPages: [],
        complexFallbackPages: [],
        blockCount: result.blocks.length,
        errorMessage: null,
      },
      blocks: result.blocks,
    };
  }
  if (discovered.kind === 'pdf') {
    const pdfBuffer = await options.fetcher.fetchBuffer(discovered.edgarUrl);
    try {
      const { artifact } = await parseExhibitPdf({
        pdfBuffer,
        filingAccession: discovered.accession,
        exhibitSeq: discovered.exhibitSeq,
        filename: discovered.filename,
        cacheDir: join(options.dataDir, 'cache', 'parsed-exhibits'),
        commit: (action) => commitLiveInput(releasesDirFor(options.dataDir), action),
        liteParse: options.liteParse,
        cloudClient: options.cloudClient,
      });
      const pagesWith = (quality: string) => artifact.pages.filter((p) => p.parseQuality === quality).map((p) => p.pageNum);
      return {
        exhibit: {
          ...base,
          parseQuality: artifact.parseQuality,
          parseState: artifact.parseState,
          totalPages: artifact.totalPages,
          unresolvedScannedPages: pagesWith('unresolved_scanned_page'),
          complexFallbackPages: pagesWith('local_complex_layout_fallback'),
          blockCount: artifact.blocks.length,
          errorMessage: artifact.errorMessage,
        },
        blocks: artifact.blocks,
      };
    } catch (error) {
      if (!(error instanceof PermanentCloudRejectionError)) throw error;
      return {
        exhibit: {
          ...base,
          parseQuality: 'rejected_cloud_4xx',
          parseState: 'rejected_4xx',
          totalPages: error.artifact.totalPages,
          unresolvedScannedPages: [],
          complexFallbackPages: [],
          blockCount: 0,
          errorMessage: error.artifact.errorMessage,
        },
        blocks: [],
      };
    }
  }
  // Plain-text or other formats are listed (with their EDGAR link) but never cited.
  return {
    exhibit: {
      ...base,
      parseQuality: 'withheld_exhibit_parse_failed',
      parseState: 'withheld',
      totalPages: null,
      unresolvedScannedPages: [],
      complexFallbackPages: [],
      blockCount: 0,
      errorMessage: `Unsupported exhibit format: ${discovered.filename}`,
    },
    blocks: [],
  };
}

// ---------------------------------------------------------------------------
// Form 4 (Phase 3)
// ---------------------------------------------------------------------------

export const INGEST_SOURCES = ['13d', 'form4', '13f', 'all'] as const;
type IngestSource = (typeof INGEST_SOURCES)[number];

interface IngestForm4Options {
  fetcher: SecFetcher;
  dataDir: string;
  /** Quarterly or daily `master.idx` URLs to scan. */
  indexUrls: ReadonlyArray<string>;
  /** Most filings to download this run (oldest first). Default 25. */
  limit?: number;
  /** Keep only index rows filed under these CIKs (issuer or reporting owner). */
  allowedCiks?: ReadonlySet<string>;
  /** Inclusive filing dates, applied before the filing limit. */
  filingDates?: { from: string; through: string };
  log?: (message: string) => void;
}

interface IngestForm4Result {
  discovered: number;
  ingested: number;
  failures: FilingFailure[];
  bundle: { path: string; filingCount: number } | null;
}

function writeIngestSnapshot(dataDir: string, dir: string, baseName: string, content: Buffer | string) {
  return writeContentAddressedSnapshot(dir, baseName, content, 'json', (action) =>
    commitLiveInput(releasesDirFor(dataDir), action),
  );
}

async function writeForm4Bundle(dataDir: string, baseName: string, filings: Form4FilingInput[]) {
  const sorted = [...filings].sort(compareFilingChronology);
  const written = await writeIngestSnapshot(
    dataDir,
    join(dataDir, 'raw', 'form4'),
    baseName,
    `${JSON.stringify(sorted, null, 2)}\n`,
  );
  return { path: written.filePath, filingCount: sorted.length };
}

/**
 * Daily incremental Form 4 / 4/A download: discovers filings in `master.idx`, fetches each
 * full `.txt` submission (SGML header with `ACCEPTANCE-DATETIME` + `<ownershipDocument>`) through
 * the rate-limited `fetcher`, and writes one content-addressed bundle to `<dataDir>/raw/form4/`.
 */
export async function ingestForm4Filings(options: IngestForm4Options): Promise<IngestForm4Result> {
  const log = options.log ?? (() => undefined);
  const limit = options.limit ?? DEFAULT_INGEST_LIMIT;
  const byAccession = new Map<string, MasterIdxEntry>();
  for (const url of options.indexUrls) {
    for (const entry of await discoverForm4FromMasterIdx(options.fetcher, url, { allowedCiks: options.allowedCiks })) {
      if (options.filingDates && (entry.dateFiled < options.filingDates.from || entry.dateFiled > options.filingDates.through)) continue;
      // master.idx lists a Form 4 under both the issuer and each reporting owner; keep one row.
      if (!byAccession.has(entry.accession)) byAccession.set(entry.accession, entry);
    }
  }
  const entries = [...byAccession.values()]
    .sort((a, b) => (a.dateFiled !== b.dateFiled ? (a.dateFiled < b.dateFiled ? -1 : 1) : a.accession < b.accession ? -1 : 1))
    .slice(0, limit);
  log(`[ingest] ${byAccession.size} Form 4 / 4/A filing(s) discovered; downloading ${entries.length}`);

  const filings: Form4FilingInput[] = [];
  const failures: IngestForm4Result['failures'] = [];
  for (const entry of entries) {
    try {
      const submission = await fetchText(options.fetcher, entry.submissionTxtUrl);
      filings.push(
        parseFiling(() => parseForm4Xml(submission, {
          accession: entry.accession,
          filingDate: entry.dateFiled,
          formType: entry.formType as Form4FormType,
          edgarUrl: entry.filingIndexUrl,
        })),
      );
      log(`[ingest] ${entry.accession} ${entry.formType}`);
    } catch (error) {
      const message = (error as Error).message;
      failures.push(filingFailure(entry.accession, error));
      log(`[ingest] ${entry.accession} failed: ${message}`);
    }
  }
  const bundle = filings.length === 0 ? null : await writeForm4Bundle(options.dataDir, 'form4-daily', filings);
  return { discovered: byAccession.size, ingested: filings.length, failures, bundle };
}

/** Parses a local SEC `form345.zip` (no network) and writes its Form 4 / 4/A bundle. */
export async function ingestForm4BulkZip(zipPath: string, dataDir: string): Promise<{ path: string; filingCount: number }> {
  const filings = parseForm345Zip(await readFile(zipPath));
  const stem = basename(zipPath).replace(/\.zip$/i, '').replace(/[^A-Za-z0-9._-]/g, '_');
  return writeForm4Bundle(dataDir, `form4-bulk-${stem}`, filings);
}

// ---------------------------------------------------------------------------
// Form 13F (Phase 4)
// ---------------------------------------------------------------------------

const FORM13F_INGEST_MODES = ['seed_only', 'full_universe'] as const;
type Form13fIngestMode = (typeof FORM13F_INGEST_MODES)[number];

/** `--13f-mode` → `includeNonSeed`; undefined (each function's own default) when the flag is omitted. */
export function resolveIncludeNonSeed(mode: string | undefined): boolean | undefined {
  if (mode === undefined) return undefined;
  if (!FORM13F_INGEST_MODES.includes(mode as Form13fIngestMode)) {
    throw new Error(`--13f-mode must be one of ${FORM13F_INGEST_MODES.join(', ')}; got ${JSON.stringify(mode)}`);
  }
  return mode === 'full_universe';
}

interface Ingest13fBundleResult {
  path: string;
  filingCount: number;
  seedFilingCount: number;
}

/**
 * Validates and writes a `Form13fBundleInput` to `<dataDir>/raw/13f/<baseName>-<sha256>.json`.
 * Filings are sorted by manager, period and accession; each filing is serialized on its own line
 * so a full-universe quarter never has to fit in a single JS string.
 */
export async function writeForm13fBundle(
  dataDir: string,
  baseName: string,
  filings: ReadonlyArray<Form13fFilingRawInput>,
): Promise<Ingest13fBundleResult> {
  const bundle = Form13fBundleInputSchema.parse({ schemaVersion: '1', filings });
  const sorted = [...bundle.filings].sort((a, b) =>
    a.managerCik !== b.managerCik
      ? a.managerCik < b.managerCik ? -1 : 1
      : a.periodOfReport !== b.periodOfReport
        ? a.periodOfReport < b.periodOfReport ? -1 : 1
        : a.accessionNumber < b.accessionNumber ? -1 : a.accessionNumber > b.accessionNumber ? 1 : 0,
  );
  const parts: Buffer[] = [Buffer.from(`{"schemaVersion":"1","filings":[\n`)];
  sorted.forEach((filing, i) => parts.push(Buffer.from(`${i === 0 ? '' : ',\n'}${JSON.stringify(filing)}`)));
  parts.push(Buffer.from(`\n]}\n`));
  const written = await writeIngestSnapshot(dataDir, join(dataDir, 'raw', '13f'), baseName, Buffer.concat(parts));
  return {
    path: written.filePath,
    filingCount: sorted.length,
    seedFilingCount: sorted.filter((f) => f.isSeedCohort !== false).length,
  };
}

interface Ingest13fBulkZipOptions {
  /** Seed-cohort manager CIKs; others are kept as `isSeedCohort: false` peers. Omit to mark all as seed. */
  seedCiks?: ReadonlySet<string>;
  /** Keep non-seed managers for peer pricing. Default true; false (with `seedCiks`) is the low-memory mode. */
  includeNonSeed?: boolean;
  /** Local SEC company_tickers.json. An undated copy can corroborate dated Form 4 issuer records. */
  companyTickersPath?: string;
  /** Supply only when the local ticker directory's observation date is known. */
  companyTickersAsOf?: string;
}

/** Parses a local SEC `form13f.zip` (no network) and writes its 13F bundle. */
export async function ingest13fBulkZip(
  zipPath: string,
  dataDir: string,
  options: Ingest13fBulkZipOptions = {},
): Promise<Ingest13fBundleResult> {
  const filings = parseForm13fZip(await readFile(zipPath), {
    seedCiks: options.seedCiks, includeNonSeed: options.includeNonSeed,
  });
  if (options.companyTickersPath !== undefined) {
    const text = await readFile(options.companyTickersPath, 'utf8');
    await writeCompanyTickersSnapshot(dataDir, join(dataDir, 'raw', '13f'), text, options.companyTickersAsOf);
  }
  const stem = basename(zipPath).replace(/\.zip$/i, '').replace(/[^A-Za-z0-9._-]/g, '_');
  return writeForm13fBundle(dataDir, `form13f-bulk-${stem}`, filings);
}

async function writeCompanyTickersSnapshot(dataDir: string, rawDir: string, text: string, observedOn?: string): Promise<string> {
  if (observedOn !== undefined && !z.iso.date().safeParse(observedOn).success) {
    throw new Error('--company-tickers-as-of must be a date in YYYY-MM-DD format');
  }
  if (parseCompanyTickersJson(JSON.parse(text)).length === 0) {
    throw new Error('The SEC company_tickers snapshot contains no valid ticker entries');
  }
  const baseName = observedOn === undefined ? 'company_tickers' : `company_tickers-${observedOn}`;
  return (await writeIngestSnapshot(dataDir, rawDir, baseName, text)).filePath;
}

interface Ingest13fOptions {
  fetcher: SecFetcher;
  dataDir: string;
  seedConfig: SeedActivistsConfig;
  year: number;
  quarter: 1 | 2 | 3 | 4;
  /** `master.idx` URLs used to discover which seed managers filed 13Fs. */
  indexUrls: ReadonlyArray<string>;
  /** Bound ingestion to complete filings by selected seed managers for an exact report period. */
  sample?: Form13fParseOptions['sample'];
  /** Keep non-seed managers for peer pricing. Default true, or false with `sample`; false is the low-memory mode. */
  includeNonSeed?: boolean;
  log?: (message: string) => void;
}

interface Ingest13fResult extends Ingest13fBundleResult {
  discoveredSeedFilings: number;
  submissionsSnapshots: string[];
  companyTickersSnapshot: string;
  failures: Array<{ cik: string; message: string }>;
}

/**
 * Online 13F ingest through the rate-limited `fetcher`: discovers seed 13F filings in `master.idx`,
 * downloads the quarterly Form 13F data set, snapshots each seed manager's
 * `submissions/CIK##########.json` (to upgrade acceptance times) and `company_tickers.json`
 * content-addressed under `<dataDir>/raw/13f/`, and writes the bundle.
 */
export async function ingest13fFilings(options: Ingest13fOptions): Promise<Ingest13fResult> {
  const log = options.log ?? (() => undefined);
  const seedCiks = new Set(buildSeedActivistMap(options.seedConfig.activists).keys());
  const rawDir = join(options.dataDir, 'raw', '13f');

  const win = form13fArchiveWindow(options.year, options.quarter);
  const minDateFiled = win.startDate < FORM13F_POST_2023_CUTOFF ? FORM13F_POST_2023_CUTOFF : win.startDate;
  const discovered = new Map<string, MasterIdxEntry>();
  for (const url of options.indexUrls) {
    for (const entry of await discover13fFromMasterIdx(options.fetcher, url, { allowedCiks: seedCiks, minDateFiled })) {
      if (entry.dateFiled < win.startDate || entry.dateFiled > win.endDate) continue;
      if (!discovered.has(entry.accession)) discovered.set(entry.accession, entry);
    }
  }
  log(`[ingest] ${discovered.size} seed 13F filing(s) discovered in master.idx`);

  const zipUrl = win.url;
  const filings = parseForm13fZip(await options.fetcher.fetchBuffer(zipUrl), {
    seedCiks,
    includeNonSeed: options.includeNonSeed ?? options.sample === undefined,
    sample: options.sample,
    ...(options.sample === undefined
      ? { filingDateWindow: { startDate: win.startDate, endDate: win.endDate, requireNonEmpty: true } }
      : {}),
  });
  log(`[ingest] ${filings.length} 13F filing(s) parsed from ${zipUrl}`);

  const managerCiks = new Set<string>([...discovered.values()].map((e) => e.cik).filter((cik) => seedCiks.has(cik)));
  const parsedSeedAccessions = new Set<string>();
  for (const filing of filings) {
    if (filing.isSeedCohort) {
      managerCiks.add(filing.managerCik);
      parsedSeedAccessions.add(filing.accessionNumber);
    }
  }

  const submissionsByCik = new Map<string, unknown>();
  const submissionsSnapshots: string[] = [];
  const failures: Ingest13fResult['failures'] = [];
  if (options.sample === undefined) {
    for (const entry of discovered.values()) {
      if (!parsedSeedAccessions.has(entry.accession)) {
        const message = `Seed 13F accession ${entry.accession} (${entry.dateFiled}) listed in master.idx is missing from ${win.filename}`;
        failures.push({ cik: entry.cik, message });
        log(`[ingest] ${message}`);
      }
    }
  }
  for (const cik of [...managerCiks].sort()) {
    try {
      const text = await (await options.fetcher.fetch(buildSubmissionsUrl(cik))).text();
      submissionsByCik.set(cik, JSON.parse(text));
      submissionsSnapshots.push((await writeIngestSnapshot(options.dataDir, join(rawDir, 'submissions'), `CIK${cik}`, text)).filePath);
    } catch (error) {
      const message = (error as Error).message;
      failures.push({ cik, message });
      log(`[ingest] submissions for ${cik} failed: ${message}`);
    }
  }
  const tickersText = await (await options.fetcher.fetch(buildCompanyTickersUrl())).text();
  const companyTickersSnapshot = await writeCompanyTickersSnapshot(options.dataDir, rawDir, tickersText, new Date().toISOString().slice(0, 10));

  const bundle = await writeForm13fBundle(
    options.dataDir,
    `form13f-${options.year}q${options.quarter}`,
    enrichAcceptanceTimesFromSubmissions(filings, submissionsByCik),
  );
  return { ...bundle, discoveredSeedFilings: discovered.size, submissionsSnapshots, companyTickersSnapshot, failures };
}

/** `--quarter YYYY-QN` or `--date YYYY-MM-DD` → `{ year, quarter }`; defaults to the current window. */
export function resolve13fQuarter(
  quarterArg: string | undefined,
  today = new Date(),
  dateArg?: string,
): { year: number; quarter: 1 | 2 | 3 | 4 } {
  if (quarterArg) {
    const match = /^(\d{4})-Q([1-4])$/i.exec(quarterArg.trim());
    if (!match) throw new Error(`--quarter must look like 2025-Q1; got ${JSON.stringify(quarterArg)}`);
    return { year: Number(match[1]), quarter: Number(match[2]) as 1 | 2 | 3 | 4 };
  }
  if (dateArg) {
    const win = form13fArchiveWindowForDate(dateArg);
    return { year: win.year, quarter: win.quarter };
  }
  return { year: today.getUTCFullYear(), quarter: (Math.floor(today.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4 };
}

/**
 * Whether a run needs `SEC_USER_AGENT`: `form4` / `13f` alone with their local zip option run
 * offline; anything that touches 13D, or a source without its zip, needs the network.
 */
export function ingestNeedsNetwork(source: IngestSource, zips: { form345Zip?: string; form13fZip?: string }): boolean {
  if (source === 'form4') return zips.form345Zip === undefined;
  if (source === '13f') return zips.form13fZip === undefined;
  return true;
}

/** `--date` → that day's daily index; `--quarter YYYY-QN` → that quarter's full index. */
function resolveIndexUrls(args: { date?: string; quarter?: string }, today = new Date()): string[] {
  if (args.date && args.quarter) throw new Error('Pass either --date or --quarter, not both');
  if (args.date) return [buildDailyMasterIdxUrl(args.date)];
  if (args.quarter) {
    const match = /^(\d{4})-Q([1-4])$/i.exec(args.quarter.trim());
    if (!match) throw new Error(`--quarter must look like 2025-Q1; got ${JSON.stringify(args.quarter)}`);
    return [buildQuarterlyMasterIdxUrl(Number(match[1]), Number(match[2]) as 1 | 2 | 3 | 4)];
  }
  const quarter = (Math.floor(today.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4;
  return [buildQuarterlyMasterIdxUrl(today.getUTCFullYear(), quarter)];
}

/**
 * The refresh lock, for a job that sends to the SEC, so that no two of them do at the same time. Without a database
 * to share it, a second lock at a fixed place covers every data directory of this user on this computer. The job
 * before may have sent just before it let go, so this waits out the gap between two requests.
 */
export async function acquireSendingLock(dataDir: string, databaseUrl: string | undefined): Promise<BuildLockHandle> {
  const refreshDir = join(releasesDirFor(dataDir), '.refresh');
  await mkdir(refreshDir, { recursive: true });
  const refresh = await acquireBuildLock(refreshDir, { databaseUrl, lockName: 'activist_radar:refresh' });
  try {
    const user = databaseUrl ? null : await acquireBuildLock(join(homedir(), '.activist-radar'));
    await setTimeout(SEC_MIN_SPACING_MS);
    return { ...refresh, release: async () => { try { await user?.release(); } finally { await refresh.release(); } } };
  } catch (error) {
    await refresh.release();
    throw error;
  }
}

/** `acquireSendingLock` with a message for the command line. */
export async function acquireSecLock(dataDir: string): Promise<BuildLockHandle> {
  try {
    return await acquireSendingLock(dataDir, resolveRefreshDatabaseUrl(process.env));
  } catch (error) {
    if (error instanceof BuildLockHeldError) throw new Error('A refresh or another ingest is running. Try again when it finishes.', { cause: error });
    throw error;
  }
}

async function main(): Promise<number> {
  disableLangSmithUnlessEnabled();
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        date: { type: 'string' },
        quarter: { type: 'string' },
        limit: { type: 'string' },
        'data-dir': { type: 'string' },
        'seed-file': { type: 'string' },
        source: { type: 'string' },
        'form345-zip': { type: 'string' },
        'form13f-zip': { type: 'string' },
        'company-tickers-json': { type: 'string' },
        'company-tickers-as-of': { type: 'string' },
        '13f-mode': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    console.error(`[ingest] ${(error as Error).message}`);
    return 1;
  }

  const source = (values.source ?? '13d') as IngestSource;
  if (!INGEST_SOURCES.includes(source)) {
    console.error(`[ingest] --source must be one of ${INGEST_SOURCES.join(', ')}; got ${JSON.stringify(values.source)}`);
    return 1;
  }
  let includeNonSeed: boolean | undefined;
  try {
    includeNonSeed = resolveIncludeNonSeed(values['13f-mode']);
    if (includeNonSeed !== undefined && source !== '13f' && source !== 'all') {
      throw new Error('--13f-mode requires --source 13f or all');
    }
  } catch (error) {
    console.error(`[ingest] ${(error as Error).message}`);
    return 1;
  }
  const form345Zip = values['form345-zip'];
  const form13fZip = values['form13f-zip'];
  const dataDir = values['data-dir'] ?? (process.env.ACTIVIST_DATA_DIR || 'data');
  const needsNetwork = ingestNeedsNetwork(source, { form345Zip, form13fZip });

  let fetcher: SecFetcher | null = null;
  if (needsNetwork) {
    try {
      fetcher = SecFetcher.fromEnv();
    } catch (error) {
      if (error instanceof MissingUserAgentError) {
        console.error(`[ingest] ${error.message}`);
        return 1;
      }
      throw error;
    }
  }

  let lock: BuildLockHandle | undefined;
  try {
    const companyTickersPath = values['company-tickers-json'];
    const companyTickersAsOf = values['company-tickers-as-of'];
    if (
      companyTickersPath !== undefined &&
      (form13fZip === undefined || (source !== '13f' && source !== 'all'))
    ) {
      throw new Error('--company-tickers-json requires a 13F import with --form13f-zip');
    }
    if (companyTickersAsOf !== undefined && companyTickersPath === undefined) {
      throw new Error('--company-tickers-as-of requires --company-tickers-json');
    }
    const limit = values.limit === undefined ? DEFAULT_INGEST_LIMIT : Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer; got ${values.limit}`);
    const log = (message: string) => console.error(message);
    const indexUrls = needsNetwork ? resolveIndexUrls({ date: values.date, quarter: values.quarter }) : [];
    const loadSeedConfig = async () =>
      SeedActivistsConfigSchema.parse(JSON.parse(await readFile(values['seed-file'] ?? DEFAULT_SEED_FILE, 'utf8')));
    if (needsNetwork) lock = await acquireSecLock(dataDir);
    const output: Record<string, unknown> = {};
    if (source === '13d' || source === 'all') {
      const seedConfig = await loadSeedConfig();
      output['13d'] = await ingest13dFilings({ fetcher: fetcher!, dataDir, seedConfig, indexUrls, limit, log });
    }
    if (source === 'form4' || source === 'all') {
      output.form4 =
        form345Zip !== undefined
          ? await ingestForm4BulkZip(form345Zip, dataDir)
          : await ingestForm4Filings({ fetcher: fetcher!, dataDir, indexUrls, limit, log });
    }
    if (source === '13f' || source === 'all') {
      const seedConfig = await loadSeedConfig();
      if (form13fZip !== undefined) {
        const seedCiks = new Set(buildSeedActivistMap(seedConfig.activists).keys());
        output['13f'] = await ingest13fBulkZip(form13fZip, dataDir, { seedCiks, includeNonSeed, companyTickersPath, companyTickersAsOf });
      } else {
        const { year, quarter } = resolve13fQuarter(values.quarter, undefined, values.date);
        const indexUrls13f = values.date
          ? indexUrls
          : form13fArchiveWindow(year, quarter).masterIndexQuarters.map((q) => buildQuarterlyMasterIdxUrl(q.year, q.quarter));
        output['13f'] = await ingest13fFilings({ fetcher: fetcher!, dataDir, seedConfig, year, quarter, indexUrls: indexUrls13f, includeNonSeed, log });
      }
    }
    console.log(JSON.stringify(source === '13d' ? output['13d'] : output, null, 2));
    return 0;
  } catch (error) {
    console.error(`[ingest] failed: ${(error as Error).message}`);
    return 1;
  } finally {
    await lock?.release();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
