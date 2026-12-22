/**
 * SEC quarterly Form 13F data sets (`<year>q<n>_form13f.zip`): `SUBMISSION.tsv`, `COVERPAGE.tsv`,
 * `SUMMARYPAGE.tsv` and `INFOTABLE.tsv` → validated `Form13fFilingRawInput[]`, reusing the
 * dependency-free ZIP/TSV helpers from the Form 4 bulk parser.
 *
 * Bulk rows only carry a filing date, so `edgarAcceptanceTime` starts at the deterministic baseline
 * `<filingDate>T23:59:59.000Z` (`timestampPrecision: 'filing_date'`);
 * `enrichAcceptanceTimesFromSubmissions` upgrades it from EDGAR `submissions/CIK*.json`.
 *
 * Raw `CUSIP` is carried only on these ETL raw inputs; the security resolver hashes it away.
 */
import {
  Form13fFilingRawInputSchema,
  type Form13fAmendmentType,
  type Form13fConfidentialOmitted,
  type Form13fFilingRawInput,
  type Form13fFormType,
  type Form13fHoldingRawInput,
  type Form13fReportType,
  type Form13fSecurityType,
} from '../../shared/contracts.ts';
import { buildFilingIndexUrl, normalizeAccession, normalizeCik } from '../../sec/edgar-index.ts';
import { openZipEntries, parseSecDate, parseTsv, type TsvRow } from '../form4/bulk-tsv-parser.ts';

export interface Form13fTsvTables {
  submissionTsv: string;
  coverPageTsv: string;
  summaryPageTsv: string;
  infoTableTsv: string;
}

export interface Form13fParseOptions {
  /** Manager CIKs in the seed cohort. When given, other managers get `isSeedCohort: false`. */
  seedCiks?: ReadonlySet<string>;
  /**
   * Keep non-seed managers (for full-universe peer pricing). Default true. With `seedCiks`, false
   * scans `SUBMISSION.tsv` first to identify the seed accessions, then skips every other row of
   * `COVERPAGE.tsv`, `SUMMARYPAGE.tsv` and `INFOTABLE.tsv` before building a row object for it.
   */
  includeNonSeed?: boolean;
  /** Optional exact report period and safety limits for a bounded sample. Exceeding a limit fails the import. */
  sample?: { reportPeriod: string; maxFilings: number; maxHoldings: number; maxUncompressedBytes: number };
  /**
   * Optional inclusive filing-date window validated across ALL recognized 13F submissions (including
   * non-seed rows skipped in seed-only mode) before peer filtering.
   */
  filingDateWindow?: { startDate: string; endDate: string; requireNonEmpty?: boolean };
}

const FORM_TYPES: ReadonlySet<string> = new Set<Form13fFormType>(['13F-HR', '13F-HR/A', '13F-NT', '13F-NT/A']);
const REPORT_TYPES: ReadonlySet<string> = new Set<Form13fReportType>([
  '13F HOLDINGS REPORT',
  '13F NOTICE',
  '13F COMBINATION REPORT',
]);

// ---------------------------------------------------------------------------
// Cell normalizers
// ---------------------------------------------------------------------------

/** Signed decimal with `,`/`$`/space separators removed; null when blank or not a number. */
function parseSignedNumber(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw.replace(/[,\s$]/g, '');
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return null;
  return Number(cleaned);
}

function parseNonNegativeInt(raw: string | null | undefined): number | null {
  const n = parseSignedNumber(raw);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
}

function parseAmendmentType(raw: string | null | undefined): Form13fAmendmentType | null {
  const value = raw?.trim().toUpperCase().replace(/\s+/g, ' ');
  return value === 'RESTATEMENT' || value === 'NEW HOLDINGS' ? value : null;
}

function parseConfidentialOmitted(raw: string | null | undefined): Form13fConfidentialOmitted | null {
  const value = raw?.trim().toUpperCase();
  if (value === 'Y' || value === 'YES' || value === 'TRUE' || value === '1') return 'Y';
  if (value === 'N' || value === 'NO' || value === 'FALSE' || value === '0') return 'N';
  return null;
}

function parsePutCall(raw: string | null | undefined): 'Put' | 'Call' | null {
  const value = raw?.trim().toUpperCase();
  return value === 'PUT' ? 'Put' : value === 'CALL' ? 'Call' : null;
}

/**
 * Conservative security type from `TITLEOFCLASS`, checked in this order: ETF, ADR/ADS,
 * closed-end fund, preferred, common (`COM`, `CL A`, `ORD`, `SHS`, `STOCK`), else `other`.
 */
export function inferSecurityType(titleOfClass: string | null | undefined): Form13fSecurityType {
  const title = ` ${(titleOfClass ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()} `;
  if (/ ETFS? | EXCHANGE TRADED /.test(title)) return 'etf';
  if (/ ADRS? | ADS /.test(title)) return 'adr';
  if (/ CEF | TERM TRUST | CLOSED END /.test(title)) return 'closed_end_fund';
  if (/ PFD | PREF/.test(title)) return 'preferred';
  if (/ COM | COMMON | CL [A-Z] | CLASS [A-Z] | ORD | ORDINARY | SHS | STOCK /.test(title)) return 'common_stock';
  return 'other';
}

function byAccession(rows: TsvRow[]): Map<string, TsvRow[]> {
  const map = new Map<string, TsvRow[]>();
  for (const row of rows) {
    const accession = row.ACCESSION_NUMBER;
    if (!accession) continue;
    const list = map.get(accession) ?? [];
    list.push(row);
    map.set(accession, list);
  }
  return map;
}

function holdingFromRow(row: TsvRow): Form13fHoldingRawInput {
  const titleOfClass = row.TITLEOFCLASS ?? '';
  return {
    ...(row.INFOTABLE_SK ? { infotableSk: row.INFOTABLE_SK } : {}),
    ...(row.CUSIP ? { cusip: row.CUSIP } : {}),
    figi: row.FIGI ?? null,
    nameOfIssuer: row.NAMEOFISSUER ?? 'UNKNOWN ISSUER',
    titleOfClass,
    value: parseSignedNumber(row.VALUE),
    sshPrnamt: parseSignedNumber(row.SSHPRNAMT) ?? 0,
    sshPrnamtType: row.SSHPRNAMTTYPE?.trim().toUpperCase() || 'SH',
    putCall: parsePutCall(row.PUTCALL),
    investmentDiscretion: row.INVESTMENTDISCRETION ?? null,
    securityType: inferSecurityType(titleOfClass),
  };
}

function compareAccession(a: Form13fFilingRawInput, b: Form13fFilingRawInput): number {
  return a.accessionNumber < b.accessionNumber ? -1 : a.accessionNumber > b.accessionNumber ? 1 : 0;
}

// ---------------------------------------------------------------------------
// TSV tables → Form13fFilingRawInput[]
// ---------------------------------------------------------------------------

/** Builds one validated `Form13fFilingRawInput` per 13F-HR / 13F-NT submission (and amendments), sorted by accession. */
export function parseForm13fTsvTables(tables: Form13fTsvTables, options: Form13fParseOptions = {}): Form13fFilingRawInput[] {
  return parseForm13fTables((table) => tables[table], options);
}

/**
 * `read` is called once per table and its result is not retained, so each table can be freed once parsed.
 * Every `SUBMISSION.tsv` row is built, to select accessions; the other three tables build selected rows only.
 */
function parseForm13fTables(
  read: (table: keyof Form13fTsvTables) => string | Buffer,
  options: Form13fParseOptions,
): Form13fFilingRawInput[] {
  const includeNonSeed = options.includeNonSeed ?? true;
  let recognizedSubmissions = 0;
  const submissions = parseTsv(read('submissionTsv')).flatMap((sub) => {
    const formType = sub.SUBMISSIONTYPE?.trim().toUpperCase();
    if (!formType || !FORM_TYPES.has(formType)) return [];
    const rawAccession = sub.ACCESSION_NUMBER ?? '';
    const accessionNumber = normalizeAccession(rawAccession);
    const managerCik = normalizeCik(sub.CIK ?? '');
    recognizedSubmissions++;
    if (options.filingDateWindow) {
      const filingDate = parseSecDate(sub.FILING_DATE);
      if (filingDate === null) throw new Error(`Invalid FILING_DATE ${JSON.stringify(sub.FILING_DATE)} for ${accessionNumber}`);
      if (filingDate < options.filingDateWindow.startDate || filingDate > options.filingDateWindow.endDate) {
        throw new Error(
          `Archive contains filing outside ${options.filingDateWindow.startDate}..${options.filingDateWindow.endDate} (${accessionNumber} filed ${filingDate})`,
        );
      }
    }
    const isSeedCohort = options.seedCiks ? options.seedCiks.has(managerCik) : true;
    if (!isSeedCohort && !includeNonSeed) return [];
    return [{ sub, formType, rawAccession, accessionNumber, managerCik, isSeedCohort }];
  });
  if (options.filingDateWindow?.requireNonEmpty && recognizedSubmissions === 0) {
    throw new Error('Form 13F archive contains no recognized 13F submissions.');
  }
  const selective = options.sample !== undefined || (!includeNonSeed && options.seedCiks !== undefined);
  const coverAccessions = selective ? new Set(submissions.map((entry) => entry.rawAccession)) : undefined;
  const covers = byAccession(parseTsv(read('coverPageTsv'), coverAccessions));
  const selected = submissions.flatMap((entry) => {
    const { sub, rawAccession, accessionNumber } = entry;
    const cover = covers.get(rawAccession)?.[0] ?? {};
    const periodOfReport = parseSecDate(sub.PERIODOFREPORT ?? cover.REPORTCALENDARORQUARTER);
    if (periodOfReport === null) throw new Error(`Invalid PERIODOFREPORT ${JSON.stringify(sub.PERIODOFREPORT)} for ${accessionNumber}`);
    if (options.sample && periodOfReport !== options.sample.reportPeriod) return [];
    return [{ ...entry, cover, periodOfReport }];
  });
  if (options.sample && selected.length > options.sample.maxFilings) {
    throw new Error(`Selected 13F filings exceed the limit of ${options.sample.maxFilings}. Choose a different scope.`);
  }
  const accessions = selective ? new Set(selected.map((entry) => entry.rawAccession)) : undefined;
  const summaries = byAccession(parseTsv(read('summaryPageTsv'), accessions));
  const infos = byAccession(parseTsv(read('infoTableTsv'), accessions, options.sample?.maxHoldings));
  const filings: Form13fFilingRawInput[] = [];
  for (const { sub, formType, rawAccession, accessionNumber, managerCik, isSeedCohort, cover, periodOfReport } of selected) {
    const summary = summaries.get(rawAccession)?.[0] ?? {};
    const filingDate = parseSecDate(sub.FILING_DATE);
    if (filingDate === null) throw new Error(`Invalid FILING_DATE ${JSON.stringify(sub.FILING_DATE)} for ${accessionNumber}`);

    let reportType = cover.REPORTTYPE?.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!reportType && formType.startsWith('13F-NT')) reportType = '13F NOTICE';
    if (!reportType || !REPORT_TYPES.has(reportType)) {
      throw new Error(`Unknown REPORTTYPE ${JSON.stringify(cover.REPORTTYPE)} for ${accessionNumber}`);
    }

    const holdings = [...(infos.get(rawAccession) ?? [])]
      .sort((a, b) => {
        const sa = Number(a.INFOTABLE_SK ?? NaN);
        const sb = Number(b.INFOTABLE_SK ?? NaN);
        return Number.isFinite(sa) && Number.isFinite(sb) ? sa - sb : 0;
      })
      .map(holdingFromRow);

    filings.push(
      Form13fFilingRawInputSchema.parse({
        accessionNumber,
        managerCik,
        managerName: cover.FILINGMANAGER_NAME ?? managerCik,
        formType,
        reportType,
        periodOfReport,
        filingDate,
        edgarAcceptanceTime: `${filingDate}T23:59:59.000Z`,
        timestampPrecision: 'filing_date',
        amendmentNo: parseNonNegativeInt(cover.AMENDMENTNO),
        amendmentType: parseAmendmentType(cover.AMENDMENTTYPE),
        isConfidentialOmitted: parseConfidentialOmitted(summary.ISCONFIDENTIALOMITTED),
        tableEntryTotal: parseNonNegativeInt(summary.TABLEENTRYTOTAL),
        tableValueTotal: parseSignedNumber(summary.TABLEVALUETOTAL),
        sourceUrl: buildFilingIndexUrl(managerCik, accessionNumber),
        isSeedCohort,
        holdings,
      }),
    );
  }
  return filings.sort(compareAccession);
}

const FORM13F_FILES = {
  submissionTsv: 'SUBMISSION.TSV',
  coverPageTsv: 'COVERPAGE.TSV',
  summaryPageTsv: 'SUMMARYPAGE.TSV',
  infoTableTsv: 'INFOTABLE.TSV',
} as const;

/**
 * Finds the four 13F tables (case-insensitive basename) inside a `form13f.zip` without inflating them.
 *
 * Integrity contract: only these four tables are ever inflated and size/CRC-checked, when read; other
 * entries (readme, metadata) are ignored even if corrupt. `maxUncompressedBytes` still counts the
 * declared size of every entry. A table that appears twice is rejected rather than guessed at.
 */
function openForm13fZip(zipBuffer: Buffer, maxUncompressedBytes?: number): Record<keyof Form13fTsvTables, () => Buffer> {
  const byBase = new Map<string, () => Buffer>();
  for (const [path, read] of openZipEntries(zipBuffer, maxUncompressedBytes)) {
    const base = path.split('/').pop()!.toUpperCase();
    if (byBase.has(base) && Object.values<string>(FORM13F_FILES).includes(base)) {
      throw new Error(`form13f.zip has more than one ${base}`);
    }
    byBase.set(base, read);
  }
  const tables = {} as Record<keyof Form13fTsvTables, () => Buffer>;
  for (const [key, file] of Object.entries(FORM13F_FILES) as Array<[keyof Form13fTsvTables, string]>) {
    const read = byBase.get(file);
    if (!read) throw new Error(`form13f.zip is missing ${file}`);
    tables[key] = read;
  }
  return tables;
}

/** Extracts the four 13F tables as strings. `parseForm13fZip` needs far less memory for full quarters. */
export function extractForm13fZip(zipBuffer: Buffer, maxUncompressedBytes?: number): Form13fTsvTables {
  const readers = openForm13fZip(zipBuffer, maxUncompressedBytes);
  return {
    submissionTsv: readers.submissionTsv().toString('utf8'),
    coverPageTsv: readers.coverPageTsv().toString('utf8'),
    summaryPageTsv: readers.summaryPageTsv().toString('utf8'),
    infoTableTsv: readers.infoTableTsv().toString('utf8'),
  };
}

/** Inflates, parses and releases one table at a time, straight from its bytes. */
export function parseForm13fZip(zipBuffer: Buffer, options: Form13fParseOptions = {}): Form13fFilingRawInput[] {
  const readers = openForm13fZip(zipBuffer, options.sample?.maxUncompressedBytes);
  return parseForm13fTables((table) => readers[table](), options);
}

// ---------------------------------------------------------------------------
// EDGAR submissions JSON (acceptance times) and company_tickers.json
// ---------------------------------------------------------------------------

/** Accession → ISO acceptance time from one `submissions/CIK##########.json` (`filings.recent` only). */
export function parseSubmissionsAcceptanceTimes(json: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const recent = (json as { filings?: { recent?: { accessionNumber?: unknown; acceptanceDateTime?: unknown } } })?.filings
    ?.recent;
  const accessions = Array.isArray(recent?.accessionNumber) ? recent.accessionNumber : [];
  const times = Array.isArray(recent?.acceptanceDateTime) ? recent.acceptanceDateTime : [];
  accessions.forEach((accession, i) => {
    const time = times[i];
    if (typeof accession !== 'string' || typeof time !== 'string') return;
    const ms = Date.parse(time);
    if (Number.isNaN(ms)) return;
    try {
      out.set(normalizeAccession(accession), new Date(ms).toISOString());
    } catch {
      // Skip malformed accessions.
    }
  });
  return out;
}

/**
 * Upgrades `edgarAcceptanceTime` to the exact EDGAR acceptance time (`acceptance_datetime`) for
 * every filing found in its manager's submissions JSON; others keep the `filing_date` baseline.
 * `submissionsByCik` is keyed by manager CIK (any padding). Returns new objects; input is untouched.
 */
export function enrichAcceptanceTimesFromSubmissions(
  filings: ReadonlyArray<Form13fFilingRawInput>,
  submissionsByCik: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>,
): Form13fFilingRawInput[] {
  const entries = submissionsByCik instanceof Map ? [...submissionsByCik.entries()] : Object.entries(submissionsByCik);
  const timesByCik = new Map<string, Map<string, string>>();
  for (const [cik, json] of entries) timesByCik.set(normalizeCik(cik), parseSubmissionsAcceptanceTimes(json));

  return filings.map((filing) => {
    const accepted = timesByCik.get(filing.managerCik)?.get(filing.accessionNumber);
    if (accepted !== undefined) {
      return { ...filing, edgarAcceptanceTime: accepted, timestampPrecision: 'acceptance_datetime' };
    }
    return {
      ...filing,
      edgarAcceptanceTime:
        filing.timestampPrecision === 'acceptance_datetime' ? filing.edgarAcceptanceTime : `${filing.filingDate}T23:59:59.000Z`,
    };
  });
}

export interface CompanyTickerEntry {
  cik: string;
  ticker: string;
  title: string;
  /** Date this SEC directory snapshot was observed. Legacy snapshots may be undated. */
  observedOn?: string;
}

/** Parses SEC `company_tickers.json` (`{"0":{"cik_str":320193,"ticker":"AAPL","title":"Apple Inc."},...}`). */
export function parseCompanyTickersJson(json: unknown, observedOn?: string): CompanyTickerEntry[] {
  if (json === null || typeof json !== 'object') return [];
  const rows = Array.isArray(json) ? json : Object.values(json as Record<string, unknown>);
  const out: CompanyTickerEntry[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const r = row as { cik_str?: unknown; cik?: unknown; ticker?: unknown; title?: unknown };
    const rawCik = r.cik_str ?? r.cik;
    if ((typeof rawCik !== 'number' && typeof rawCik !== 'string') || typeof r.ticker !== 'string') continue;
    if (typeof rawCik === 'string' && !/^\d+$/.test(rawCik.trim())) continue;
    let cik: string;
    try {
      cik = normalizeCik(rawCik);
    } catch {
      continue;
    }
    const ticker = r.ticker.trim().toUpperCase();
    if (ticker === '') continue;
    out.push({ cik, ticker, title: typeof r.title === 'string' ? r.title.trim() : '', ...(observedOn && { observedOn }) });
  }
  return out;
}
