/**
 * Phase 1 Schedule 13D discovery: seed-scoped `master.idx` / `daily-index` parsing, exact
 * outbound EDGAR URL builders, deterministic campaign identity and filing order, and an
 * EFTS helper for ad-hoc search only (EFTS is never the primary discovery path).
 */
import { z } from 'zod';
import { sha256String } from '../shared/hash.ts';
import type { SecFetcher } from './fetcher.ts';

/** First day EDGAR required Schedule 13D/13D-A as structured XML (`primary_doc.xml`). */
export const XML_13D_MANDATE_DATE = '2024-12-18';

/** XML-era submission types. Legacy `SC 13D` / `SC 13D/A` are deliberately excluded. */
export const SCHEDULE_13D_FORMS: ReadonlySet<string> = new Set(['SCHEDULE 13D', 'SCHEDULE 13D/A']);

/** Form 4 and its amendment, as written in `master.idx`. */
export const FORM4_FORMS: ReadonlySet<string> = new Set(['4', '4/A']);

/** Form 13F filing types, as written in `master.idx`. */
export const FORM13F_FORMS: ReadonlySet<string> = new Set(['13F-HR', '13F-HR/A', '13F-NT', '13F-NT/A']);

/** First day of the structured (XML-era, current Form 13F data set) window Phase 4 ingests. */
export const FORM13F_POST_2023_CUTOFF = '2023-01-03';

/** Form 4 gained the Rule 10b5-1(c) checkbox (`AFF10B5ONE`) for filings on or after this date. */
export const AFF10B5ONE_MANDATE_DATE = '2023-04-01';

const SEC_ARCHIVES_BASE = 'https://www.sec.gov/Archives';
const EFTS_SEARCH_BASE = 'https://efts.sec.gov/LATEST/search-index';
const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// CIK / accession helpers and URL builders
// ---------------------------------------------------------------------------

/** Returns the 10-digit zero-padded CIK; throws on empty, all-zero or over-long input. */
export function normalizeCik(cik: string | number): string {
  let digits: string;
  if (typeof cik === 'number') {
    if (!Number.isSafeInteger(cik) || cik <= 0) throw new Error(`Invalid CIK: ${cik}`);
    digits = String(cik);
  } else {
    digits = String(cik ?? '').replace(/\D/g, '');
  }
  const significant = digits.replace(/^0+/, '');
  if (significant === '') throw new Error(`Invalid CIK: ${JSON.stringify(cik)} (empty or all zeros)`);
  if (significant.length > 10) throw new Error(`Invalid CIK: ${JSON.stringify(cik)} (more than 10 digits)`);
  return significant.padStart(10, '0');
}

/** CIK without leading zeros, as used in `/Archives/edgar/data/<cik>/...` paths. */
export function cikNumericPath(cik: string): string {
  return normalizeCik(cik).replace(/^0+/, '');
}

/** Returns the hyphenated `0000000000-00-000000` accession; accepts the 18-digit form too. */
export function normalizeAccession(accession: string): string {
  const trimmed = accession.trim();
  if (ACCESSION_RE.test(trimmed)) return trimmed;
  if (/^\d{18}$/.test(trimmed)) return `${trimmed.slice(0, 10)}-${trimmed.slice(10, 12)}-${trimmed.slice(12)}`;
  throw new Error(`Invalid accession number: ${JSON.stringify(accession)}`);
}

export function accessionNoHyphens(accession: string): string {
  return accession.replace(/-/g, '');
}

/** Filing-detail page: `.../<numericCik>/<accessionNoHyphens>/<accession>-index.htm`. */
export function buildFilingIndexUrl(cik: string, accession: string): string {
  const acc = normalizeAccession(accession);
  return `${SEC_ARCHIVES_BASE}/edgar/data/${cikNumericPath(cik)}/${accessionNoHyphens(acc)}/${acc}-index.htm`;
}

/** One document inside a filing folder, e.g. `primary_doc.xml` or an EX-99 exhibit. */
export function buildFilingDocumentUrl(cik: string, accession: string, filename: string): string {
  const acc = normalizeAccession(accession);
  const name = filename.trim();
  if (name === '' || name.includes('/')) throw new Error(`Invalid filing document name: ${JSON.stringify(filename)}`);
  return `${SEC_ARCHIVES_BASE}/edgar/data/${cikNumericPath(cik)}/${accessionNoHyphens(acc)}/${encodeURIComponent(name)}`;
}

// ---------------------------------------------------------------------------
// Campaign identity and ordering
// ---------------------------------------------------------------------------

export function computeCampaignKey(issuerCik: string, leadReportingGroupKey: string): string {
  if (leadReportingGroupKey.trim() === '') throw new Error('leadReportingGroupKey must not be empty');
  return `${normalizeCik(issuerCik)}:${leadReportingGroupKey}`;
}

export interface SeedActivistRef {
  cik: string;
  name: string;
}

/** Map keyed by normalized 10-digit CIK, for `resolveLeadReportingGroupKey` and index filters. */
export function buildSeedActivistMap(activists: ReadonlyArray<SeedActivistRef>): Map<string, SeedActivistRef> {
  const map = new Map<string, SeedActivistRef>();
  for (const activist of activists) {
    const cik = normalizeCik(activist.cik);
    map.set(cik, { cik, name: activist.name });
  }
  return map;
}

function tryNormalizeCik(cik: string | null | undefined): string | null {
  if (cik === null || cik === undefined) return null;
  try {
    return normalizeCik(cik);
  } catch {
    return null;
  }
}

/** NFKC, lowercase, punctuation to spaces, whitespace collapsed. */
export function normalizeEntityName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Picks the reporting group's lead in this order: the first reporting person whose CIK is a
 * canonical seed activist, else the first reporting person with a valid CIK, else a stable hash
 * of the first non-empty normalized name.
 */
export function resolveLeadReportingGroupKey(
  reportingPersons: ReadonlyArray<{ name: string; cik: string | null }>,
  seedActivists: ReadonlyMap<string, { cik: string; name: string }>,
): { key: string; displayName: string } {
  for (const person of reportingPersons) {
    const cik = tryNormalizeCik(person.cik);
    const seed = cik === null ? undefined : seedActivists.get(cik);
    if (cik !== null && seed) return { key: cik, displayName: seed.name };
  }
  for (const person of reportingPersons) {
    const cik = tryNormalizeCik(person.cik);
    if (cik !== null) return { key: cik, displayName: person.name.trim() || cik };
  }
  for (const person of reportingPersons) {
    const normalized = normalizeEntityName(person.name);
    if (normalized !== '') {
      return { key: `name:${sha256String(normalized).slice(0, 12)}`, displayName: person.name.trim() };
    }
  }
  throw new Error('Cannot resolve a lead reporting group: no reporting person has a CIK or a name');
}

export interface FilingOrderKey {
  edgarAcceptanceTime: string;
  amendmentNo: number;
  accession?: string;
}

function cmp<T extends string | number>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Strict `(edgarAcceptanceTime ASC, amendmentNo ASC, accession ASC)`; instants compared across offsets. */
export function compareFilingOrder(a: FilingOrderKey, b: FilingOrderKey): number {
  const ta = Date.parse(a.edgarAcceptanceTime);
  const tb = Date.parse(b.edgarAcceptanceTime);
  const byTime =
    Number.isFinite(ta) && Number.isFinite(tb) ? cmp(ta, tb) : cmp(a.edgarAcceptanceTime, b.edgarAcceptanceTime);
  if (byTime !== 0) return byTime;
  const byAmendment = cmp(a.amendmentNo, b.amendmentNo);
  if (byAmendment !== 0) return byAmendment;
  return cmp(a.accession ?? '', b.accession ?? '');
}

// ---------------------------------------------------------------------------
// master.idx / daily-index
// ---------------------------------------------------------------------------

export interface MasterIdxEntry {
  /** Filer or subject CIK of this index row, 10-digit zero-padded. */
  cik: string;
  companyName: string;
  formType: string;
  /** `YYYY-MM-DD` (daily indexes write `YYYYMMDD`; normalized here). */
  dateFiled: string;
  /** Path relative to `https://www.sec.gov/Archives/`, e.g. `edgar/data/1517137/0000921895-25-000123.txt`. */
  filename: string;
  accession: string;
  filingIndexUrl: string;
  submissionTxtUrl: string;
}

export interface MasterIdxOptions {
  /** Inclusive lower bound on `dateFiled`. Default `XML_13D_MANDATE_DATE`. */
  minDateFiled?: string;
  /** Keep only rows whose normalized CIK is in this set (e.g. seed activist CIKs). */
  allowedCiks?: ReadonlySet<string>;
  /** Keep only `SCHEDULE 13D` / `SCHEDULE 13D/A`. Default true. Ignored when `forms` is set. */
  formsOnly13d?: boolean;
  /** Keep only rows whose form type is in this set (e.g. `FORM4_FORMS`); overrides `formsOnly13d`. */
  forms?: ReadonlySet<string>;
}

function normalizeIdxDate(raw: string): string | null {
  const value = raw.trim();
  if (ISO_DATE_RE.test(value)) return value;
  if (/^\d{8}$/.test(value)) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  return null;
}

/**
 * Parses SEC's pipe-delimited `CIK|Company Name|Form Type|Date Filed|Filename` index, reading
 * rows after the `-----` divider. Malformed rows are skipped.
 */
export function parseMasterIdx(content: string, options: MasterIdxOptions = {}): MasterIdxEntry[] {
  const minDateFiled = options.minDateFiled ?? XML_13D_MANDATE_DATE;
  const allowedForms = options.forms ?? ((options.formsOnly13d ?? true) ? SCHEDULE_13D_FORMS : null);
  const lines = content.split(/\r?\n/);
  const divider = lines.findIndex((line) => /^-{5,}\s*$/.test(line));
  const entries: MasterIdxEntry[] = [];

  for (const line of lines.slice(divider + 1)) {
    const parts = line.split('|');
    if (parts.length !== 5) continue;
    const [rawCik, rawCompany, rawForm, rawDate, rawFilename] = parts as [string, string, string, string, string];
    const formType = rawForm.trim();
    if (allowedForms !== null && !allowedForms.has(formType)) continue;
    const dateFiled = normalizeIdxDate(rawDate);
    if (dateFiled === null || dateFiled < minDateFiled) continue;
    if (!/^\s*\d+\s*$/.test(rawCik)) continue;
    const cik = tryNormalizeCik(rawCik);
    if (cik === null) continue;
    if (options.allowedCiks && !options.allowedCiks.has(cik)) continue;
    const filename = rawFilename.trim();
    const accession = filename.split('/').pop()?.replace(/\.txt$/i, '') ?? '';
    if (!ACCESSION_RE.test(accession)) continue;
    entries.push({
      cik,
      companyName: rawCompany.trim(),
      formType,
      dateFiled,
      filename,
      accession,
      filingIndexUrl: buildFilingIndexUrl(cik, accession),
      submissionTxtUrl: `${SEC_ARCHIVES_BASE}/${filename}`,
    });
  }
  return entries;
}

export function buildQuarterlyMasterIdxUrl(year: number, quarter: 1 | 2 | 3 | 4): string {
  if (!Number.isInteger(year) || year < 1993) throw new Error(`Invalid index year: ${year}`);
  if (![1, 2, 3, 4].includes(quarter)) throw new Error(`Invalid quarter: ${quarter}`);
  return `${SEC_ARCHIVES_BASE}/edgar/full-index/${year}/QTR${quarter}/master.idx`;
}

/** Daily index for a `YYYY-MM-DD` date: `.../daily-index/<year>/QTR<q>/master.<YYYYMMDD>.idx`. */
export function buildDailyMasterIdxUrl(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = match ? Number(match[2]) : NaN;
  if (!match || month < 1 || month > 12) throw new Error(`Invalid date (expected YYYY-MM-DD): ${JSON.stringify(date)}`);
  const quarter = Math.ceil(month / 3);
  return `${SEC_ARCHIVES_BASE}/edgar/daily-index/${match[1]}/QTR${quarter}/master.${match[1]}${match[2]}${match[3]}.idx`;
}

/** Fetches one quarterly or daily `master.idx` through the rate-limited `SecFetcher` and parses it. */
export async function discover13dFromMasterIdx(
  fetcher: SecFetcher,
  url: string,
  options?: MasterIdxOptions,
): Promise<MasterIdxEntry[]> {
  const response = await fetcher.fetch(url);
  return parseMasterIdx(await response.text(), options);
}

/**
 * Fetches one `master.idx` and keeps Form 4 / 4/A rows filed on or after `minDateFiled`
 * (default `AFF10B5ONE_MANDATE_DATE`). Pass `allowedCiks` to scope by issuer or owner CIK.
 */
export async function discoverForm4FromMasterIdx(
  fetcher: SecFetcher,
  url: string,
  options?: Omit<MasterIdxOptions, 'forms' | 'formsOnly13d'>,
): Promise<MasterIdxEntry[]> {
  const response = await fetcher.fetch(url);
  return parseMasterIdx(await response.text(), {
    ...options,
    forms: FORM4_FORMS,
    minDateFiled: options?.minDateFiled ?? AFF10B5ONE_MANDATE_DATE,
  });
}

/** SEC's quarterly Insider Transactions (Forms 3/4/5) bulk data set ZIP. */
export function buildForm345BulkZipUrl(year: number, quarter: 1 | 2 | 3 | 4): string {
  if (!Number.isInteger(year) || year < 2003) throw new Error(`Invalid Form 3/4/5 data set year: ${year}`);
  if (![1, 2, 3, 4].includes(quarter)) throw new Error(`Invalid quarter: ${quarter}`);
  return `https://www.sec.gov/files/structureddata/data/insider-transactions-data-sets/${year}q${quarter}_form345.zip`;
}

// ---------------------------------------------------------------------------
// Form 13F discovery and snapshot inputs
// ---------------------------------------------------------------------------

/** EDGAR submissions JSON for one filer: `https://data.sec.gov/submissions/CIK##########.json`. */
export function buildSubmissionsUrl(cik: string): string {
  return `https://data.sec.gov/submissions/CIK${normalizeCik(cik)}.json`;
}

/** SEC's ticker → CIK map. */
export function buildCompanyTickersUrl(): string {
  return 'https://www.sec.gov/files/company_tickers.json';
}

const FORM13F_DATA_SETS_BASE = 'https://www.sec.gov/files/structureddata/data/form-13f-data-sets';

export interface Form13fArchiveWindow {
  /** Archive identifier (`YYYY-Q1`..`YYYY-Q4`). */
  id: string;
  year: number;
  quarter: 1 | 2 | 3 | 4;
  /** Inclusive filing-date start (`YYYY-MM-DD`). */
  startDate: string;
  /** Inclusive filing-date end (`YYYY-MM-DD`). */
  endDate: string;
  /** Exact ZIP filename published by SEC. */
  filename: string;
  /** Full SEC bulk archive URL. */
  url: string;
  /** Calendar-quarter EDGAR master indexes spanned by `[startDate, endDate]`. */
  masterIndexQuarters: ReadonlyArray<{ year: number; quarter: 1 | 2 | 3 | 4 }>;
}

/**
 * Resolves SEC's Form 13F bulk archive window for `(year, quarter)` (2023 onward):
 * - 2023 used calendar-quarter filenames (`YYYYqN_form13f.zip`).
 * - 2024 Q1 used the 2-month transition window (`01jan2024-29feb2024_form13f.zip`).
 * - 2024 Q2 onward uses rolling 3-month filing windows aligned to 13F deadlines
 *   (Dec–Feb, Mar–May, Jun–Aug, Sep–Nov), each spanning two calendar-quarter master indexes.
 */
export function form13fArchiveWindow(year: number, quarter: 1 | 2 | 3 | 4): Form13fArchiveWindow {
  if (!Number.isInteger(year) || year < 2023) {
    throw new Error(`Invalid Form 13F data set year (must be >= 2023): ${year}`);
  }
  if (![1, 2, 3, 4].includes(quarter)) throw new Error(`Invalid quarter: ${quarter}`);

  const id = `${year}-Q${quarter}`;
  if (year === 2023) {
    const bounds: Record<1 | 2 | 3 | 4, readonly [string, string]> = {
      1: ['2023-01-01', '2023-03-31'],
      2: ['2023-04-01', '2023-06-30'],
      3: ['2023-07-01', '2023-09-30'],
      4: ['2023-10-01', '2023-12-31'],
    };
    const [startDate, endDate] = bounds[quarter];
    const filename = `${year}q${quarter}_form13f.zip`;
    return {
      id,
      year,
      quarter,
      startDate,
      endDate,
      filename,
      url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
      masterIndexQuarters: [{ year, quarter }],
    };
  }

  if (year === 2024 && quarter === 1) {
    const filename = '01jan2024-29feb2024_form13f.zip';
    return {
      id,
      year,
      quarter,
      startDate: '2024-01-01',
      endDate: '2024-02-29',
      filename,
      url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
      masterIndexQuarters: [{ year: 2024, quarter: 1 }],
    };
  }

  if (quarter === 1) {
    const febLastDay = new Date(Date.UTC(year, 2, 0)).getUTCDate();
    const prevYear = year - 1;
    const filename = `01dec${prevYear}-${febLastDay}feb${year}_form13f.zip`;
    return {
      id,
      year,
      quarter,
      startDate: `${prevYear}-12-01`,
      endDate: `${year}-02-${String(febLastDay).padStart(2, '0')}`,
      filename,
      url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
      masterIndexQuarters: [
        { year: prevYear, quarter: 4 },
        { year, quarter: 1 },
      ],
    };
  }

  if (quarter === 2) {
    const filename = `01mar${year}-31may${year}_form13f.zip`;
    return {
      id,
      year,
      quarter,
      startDate: `${year}-03-01`,
      endDate: `${year}-05-31`,
      filename,
      url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
      masterIndexQuarters: [
        { year, quarter: 1 },
        { year, quarter: 2 },
      ],
    };
  }

  if (quarter === 3) {
    const filename = `01jun${year}-31aug${year}_form13f.zip`;
    return {
      id,
      year,
      quarter,
      startDate: `${year}-06-01`,
      endDate: `${year}-08-31`,
      filename,
      url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
      masterIndexQuarters: [
        { year, quarter: 2 },
        { year, quarter: 3 },
      ],
    };
  }

  const filename = `01sep${year}-30nov${year}_form13f.zip`;
  return {
    id,
    year,
    quarter,
    startDate: `${year}-09-01`,
    endDate: `${year}-11-30`,
    filename,
    url: `${FORM13F_DATA_SETS_BASE}/${filename}`,
    masterIndexQuarters: [
      { year, quarter: 3 },
      { year, quarter: 4 },
    ],
  };
}

/** SEC's Form 13F bulk data set ZIP URL (2023 calendar quarters; 2024+ rolling filing windows). */
export function buildForm13fBulkZipUrl(year: number, quarter: 1 | 2 | 3 | 4): string {
  return form13fArchiveWindow(year, quarter).url;
}

/** Resolves the SEC Form 13F archive window containing an ISO filing date (`YYYY-MM-DD`, >= `2023-01-01`). */
export function form13fArchiveWindowForDate(date: string): Form13fArchiveWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!match) throw new Error(`Invalid date (expected YYYY-MM-DD): ${JSON.stringify(date)}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid date (expected YYYY-MM-DD): ${JSON.stringify(date)}`);
  }
  if (year < 2023) throw new Error(`Invalid Form 13F filing date (must be >= 2023-01-01): ${date}`);
  if (year === 2023) {
    return form13fArchiveWindow(2023, (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4);
  }
  if (month === 12) return form13fArchiveWindow(year + 1, 1);
  if (month <= 2) return form13fArchiveWindow(year, 1);
  if (month <= 5) return form13fArchiveWindow(year, 2);
  if (month <= 8) return form13fArchiveWindow(year, 3);
  return form13fArchiveWindow(year, 4);
}

const ROLLING_STEM_RE = /^01(jan|mar|jun|sep|dec)(\d{4})-(28|29|30|31)(feb|may|aug|nov)(\d{4})$/i;
const ROLLING_END_MONTH_QUARTER: Record<string, 1 | 2 | 3 | 4> = {
  feb: 1,
  may: 2,
  aug: 3,
  nov: 4,
};

/**
 * Maps a canonical SEC 13F archive stem (`2023q3` or `01jun2026-31aug2026`) to its normalized
 * `YYYYqN` key, verifying exact canonical bounds against `form13fArchiveWindow`.
 */
export function form13fArchiveStemToQuarterKey(stem: string): string | null {
  const lower = stem.toLowerCase();
  const legacy = /^(\d{4})q([1-4])$/.exec(lower);
  if (legacy) {
    const year = Number(legacy[1]);
    const quarter = Number(legacy[2]) as 1 | 2 | 3 | 4;
    return year >= 2023 ? `${year}q${quarter}` : null;
  }
  const rolling = ROLLING_STEM_RE.exec(lower);
  if (!rolling) return null;
  const endMonth = rolling[4]!;
  const endYear = Number(rolling[5]);
  const quarter = ROLLING_END_MONTH_QUARTER[endMonth];
  if (!quarter || endYear < 2024) return null;
  const canonical = form13fArchiveWindow(endYear, quarter);
  return canonical.filename === `${lower}_form13f.zip` ? `${endYear}q${quarter}` : null;
}

/**
 * Fetches one `master.idx` and keeps 13F-HR / 13F-NT rows (and amendments) filed on or after
 * `minDateFiled` (default `FORM13F_POST_2023_CUTOFF`). Pass `allowedCiks` to scope by manager CIK.
 */
export async function discover13fFromMasterIdx(
  fetcher: SecFetcher,
  url: string,
  options?: Omit<MasterIdxOptions, 'forms' | 'formsOnly13d'>,
): Promise<MasterIdxEntry[]> {
  const response = await fetcher.fetch(url);
  return parseMasterIdx(await response.text(), {
    ...options,
    forms: FORM13F_FORMS,
    minDateFiled: options?.minDateFiled ?? FORM13F_POST_2023_CUTOFF,
  });
}

// ---------------------------------------------------------------------------
// EFTS full-text search (ad-hoc only)
// ---------------------------------------------------------------------------

/** Thrown when EFTS reports `hits.total.relation === 'gte'`: the result set was capped. */
export class EftsTruncatedResultError extends Error {
  override readonly name = 'EftsTruncatedResultError';
  readonly url: string;
  readonly totalLowerBound: number;

  constructor(url: string, totalLowerBound: number) {
    super(
      `EFTS result set is truncated (at least ${totalLowerBound} hits). Narrow the date range or query; ` +
        `EFTS is ad-hoc only and must not be used as primary discovery: ${url}`,
    );
    this.url = url;
    this.totalLowerBound = totalLowerBound;
  }
}

export interface Efts13dSearchParams {
  q?: string;
  entityName?: string;
  startdt?: string;
  enddt?: string;
  from?: number;
  size?: number;
}

export interface EftsHit {
  id: string;
  accession: string | null;
  /** Document name inside the filing, from the `<accession>:<filename>` hit id. */
  filename: string | null;
  formType: string | null;
  fileDate: string | null;
  ciks: string[];
  displayNames: string[];
}

export interface EftsSearchResult {
  url: string;
  total: number;
  relation: 'eq';
  hits: EftsHit[];
}

/** Always sends `forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA` (never legacy `SC 13D`). */
export function buildEfts13dSearchUrl(params: Efts13dSearchParams): string {
  const parts: string[] = [];
  const add = (key: string, value: string) => parts.push(`${key}=${encodeURIComponent(value)}`);
  if (params.q !== undefined && params.q.trim() !== '') add('q', params.q.trim());
  parts.push('forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA');
  for (const key of ['startdt', 'enddt'] as const) {
    const value = params[key];
    if (value !== undefined && !ISO_DATE_RE.test(value)) throw new Error(`${key} must be YYYY-MM-DD; got ${value}`);
  }
  if (params.startdt !== undefined || params.enddt !== undefined) parts.push('dateRange=custom');
  if (params.startdt !== undefined) add('startdt', params.startdt);
  if (params.enddt !== undefined) add('enddt', params.enddt);
  if (params.entityName !== undefined && params.entityName.trim() !== '') add('entityName', params.entityName.trim());
  for (const key of ['from', 'size'] as const) {
    const value = params[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer; got ${value}`);
    add(key, String(value));
  }
  return `${EFTS_SEARCH_BASE}?${parts.join('&')}`;
}

const EftsResponseSchema = z.object({
  hits: z.object({
    total: z.object({ value: z.number().int().nonnegative(), relation: z.string() }),
    hits: z.array(
      z.object({
        _id: z.string(),
        _source: z
          .object({
            adsh: z.string().optional(),
            form: z.string().optional(),
            file_date: z.string().optional(),
            ciks: z.array(z.string()).optional(),
            display_names: z.array(z.string()).optional(),
          })
          .optional(),
      }),
    ),
  }),
});

/**
 * Ad-hoc EFTS search for XML-era Schedule 13D/13D-A through the `SecFetcher`. Throws
 * `EftsTruncatedResultError` whenever EFTS says the total is a lower bound (`relation: 'gte'`).
 */
export async function searchEfts13d(fetcher: SecFetcher, params: Efts13dSearchParams): Promise<EftsSearchResult> {
  const url = buildEfts13dSearchUrl(params);
  const response = await fetcher.fetch(url, { headers: { Accept: 'application/json' } });
  const body = EftsResponseSchema.parse(await response.json());
  const { total } = body.hits;
  if (total.relation === 'gte') throw new EftsTruncatedResultError(url, total.value);
  if (total.relation !== 'eq') throw new Error(`Unexpected EFTS hits.total.relation ${JSON.stringify(total.relation)}: ${url}`);

  const hits = body.hits.hits.map((hit): EftsHit => {
    const [idAccession, idFilename] = hit._id.split(':', 2);
    const accessionCandidate = hit._source?.adsh ?? idAccession ?? '';
    return {
      id: hit._id,
      accession: ACCESSION_RE.test(accessionCandidate) ? accessionCandidate : null,
      filename: idFilename && idFilename !== '' ? idFilename : null,
      formType: hit._source?.form ?? null,
      fileDate: hit._source?.file_date ?? null,
      ciks: (hit._source?.ciks ?? []).map(tryNormalizeCik).filter((cik): cik is string => cik !== null),
      displayNames: hit._source?.display_names ?? [],
    };
  });
  return { url, total: total.value, relation: 'eq', hits };
}
