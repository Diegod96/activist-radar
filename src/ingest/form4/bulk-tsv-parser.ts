/**
 * SEC quarterly Insider Transactions data sets (`<year>q<n>_form345.zip`): a dependency-free
 * ZIP reader (stored + deflate via `node:zlib`), a pure TSV → `Form4FilingInput[]` parser, and
 * a multi-quarter `SUBMISSION.tsv` loader that unions pre- and post-2023-04-01 schemas
 * (`AFF10B5ONE` was added for filings from 2023-04-01) by column name.
 *
 * Bulk rows only carry a filing date, so `edgarAcceptanceTime` is the deterministic baseline
 * `<filingDate>T23:59:59.000Z` with `timestampPrecision: 'filing_date'`.
 *
 * Officer status comes only from `RPTOWNER_RELATIONSHIP`; `RPTOWNER_TITLE` is display text.
 */
import { readFile } from 'node:fs/promises';
import { crc32, inflateRawSync } from 'node:zlib';
import {
  Form4FilingInputSchema,
  type Form4FilingInput,
  type Form4Footnote,
  type Form4ReportingOwner,
  type Form4TransactionInput,
} from '../../shared/contracts.ts';
import { buildFilingIndexUrl, normalizeAccession, normalizeCik } from '../../sec/edgar-index.ts';
import { normalizeAff10b5One, normalizeText } from './xml-parser.ts';

export interface Form345TsvTables {
  submissionTsv: string;
  reportingOwnerTsv: string;
  nonDerivTransTsv: string;
  footnotesTsv: string;
}

// ---------------------------------------------------------------------------
// Dates, TSV rows and relationship tokens
// ---------------------------------------------------------------------------

const MONTHS: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

/** Parses `YYYY-MM-DD` or SEC bulk `DD-MON-YYYY` (`15-NOV-2026`) to ISO `YYYY-MM-DD`; else null. */
export function parseSecDate(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const value = raw.trim();
  let iso: string | null = null;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (isoMatch) iso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const monMatch = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value);
  if (monMatch) {
    const month = MONTHS[monMatch[2]!.toUpperCase()];
    if (month) iso = `${monMatch[3]}-${month}-${monMatch[1]!.padStart(2, '0')}`;
  }
  if (iso === null) return null;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

export type TsvRow = Record<string, string | null>;

const TAB = 9;
const LF = 10;
const CR = 13;

/** First index in `[from, to)` holding code `a` or `b`, else `to`. */
function scanTo(content: string | Buffer, from: number, to: number, a: number, b: number): number {
  let i = from;
  if (typeof content === 'string') {
    for (; i < to; i++) {
      const code = content.charCodeAt(i);
      if (code === a || code === b) break;
    }
  } else {
    for (; i < to; i++) {
      const code = content[i];
      if (code === a || code === b) break;
    }
  }
  return i;
}

/**
 * Header-keyed rows (upper-cased column names); empty cells become null. No quoting in SEC TSVs.
 *
 * With `accessions`, only the `ACCESSION_NUMBER` cell of a skipped line is ever decoded. Prefer a
 * UTF-8 `Buffer` for large tables: cells cut from a string keep that whole string alive.
 */
export function parseTsv(content: string | Buffer, accessions?: ReadonlySet<string>, maxSelectedRows?: number): TsvRow[] {
  const text = (from: number, to: number) =>
    typeof content === 'string' ? content.slice(from, to) : content.toString('utf8', from, to);
  const length = content.length;
  let end = scanTo(content, 0, length, LF, CR);
  const header = text(0, end).replace(/^\uFEFF/, '').split('\t').map((name) => name.trim().toUpperCase());
  // The last duplicate column wins, as it does in the row objects below.
  const accessionColumn = header.lastIndexOf('ACCESSION_NUMBER');
  const rows: TsvRow[] = [];
  while (end < length) {
    const start = end + 1;
    end = scanTo(content, start, length, LF, CR);
    if (start === end) continue;
    if (accessions) {
      let cellStart = start;
      for (let column = 0; column < accessionColumn && cellStart <= end; column++) {
        cellStart = scanTo(content, cellStart, end, TAB, TAB) + 1;
      }
      const hasCell = accessionColumn >= 0 && cellStart < end;
      const accession = hasCell ? text(cellStart, scanTo(content, cellStart, end, TAB, TAB)).trim() : '';
      if (!accessions.has(accession)) continue;
    }
    const line = text(start, end);
    if (line.trim() === '') continue;
    const cells = line.split('\t');
    if (maxSelectedRows !== undefined && rows.length >= maxSelectedRows) {
      throw new Error(`Selected 13F holdings exceed the limit of ${maxSelectedRows} rows. Choose smaller managers.`);
    }
    const row: TsvRow = {};
    header.forEach((name, i) => {
      const cell = cells[i]?.trim() ?? '';
      row[name] = cell === '' ? null : cell;
    });
    rows.push(row);
  }
  return rows;
}

/**
 * `RPTOWNER_RELATIONSHIP` → upper-case tokens, split on `,` `/` `;` `|` with spaces, hyphens,
 * underscores and `%` removed: `Officer` → `OFFICER`, `10% Owner` / `TenPercentOwner` → `TENPERCENTOWNER`.
 */
export function parseRelationshipTokens(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined) return [];
  const tokens = raw
    .split(/[,/;|]/)
    .map((part) =>
      part
        .toUpperCase()
        .replace(/[\s\-_]/g, '')
        .replace(/^10%OWNER$|^10PERCENTOWNER$/, 'TENPERCENTOWNER'),
    )
    .filter((token) => token !== '');
  return [...new Set(tokens)];
}

function ownerFromRow(row: TsvRow): Form4ReportingOwner {
  const relationships = parseRelationshipTokens(row.RPTOWNER_RELATIONSHIP);
  const cik = normalizeCik(row.RPTOWNERCIK ?? '');
  return {
    cik,
    name: row.RPTOWNERNAME ?? cik,
    relationships,
    isOfficer: relationships.includes('OFFICER'),
    isDirector: relationships.includes('DIRECTOR'),
    isTenPercentOwner: relationships.includes('TENPERCENTOWNER'),
    officerTitle: row.RPTOWNER_TITLE ?? null,
  };
}

function parseNumber(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw.replace(/[,\s$]/g, '');
  if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(cleaned)) return null;
  return Number(cleaned);
}

/** Footnote ids from every `*_FN` column of a transaction row, de-duplicated in column order. */
function footnoteIdsFromRow(row: TsvRow): string[] {
  const ids: string[] = [];
  for (const [column, value] of Object.entries(row)) {
    if (!column.endsWith('_FN') || value === null) continue;
    for (const id of value.split(/[,;\s]+/)) if (id !== '' && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function groupByAccession(rows: TsvRow[]): Map<string, TsvRow[]> {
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

// ---------------------------------------------------------------------------
// TSV tables → Form4FilingInput[]
// ---------------------------------------------------------------------------

/** Builds one validated `Form4FilingInput` per Form 4 / 4/A submission, sorted by accession. */
export function parseForm345TsvTables(tables: Form345TsvTables): Form4FilingInput[] {
  const owners = groupByAccession(parseTsv(tables.reportingOwnerTsv));
  const trans = groupByAccession(parseTsv(tables.nonDerivTransTsv));
  const notes = groupByAccession(parseTsv(tables.footnotesTsv));
  const filings: Form4FilingInput[] = [];

  for (const sub of parseTsv(tables.submissionTsv)) {
    const formType = sub.DOCUMENT_TYPE?.trim();
    if (formType !== '4' && formType !== '4/A') continue;
    const rawAccession = sub.ACCESSION_NUMBER ?? '';
    const accession = normalizeAccession(rawAccession);
    const filingDate = parseSecDate(sub.FILING_DATE);
    if (filingDate === null) throw new Error(`Invalid FILING_DATE ${JSON.stringify(sub.FILING_DATE)} for ${accession}`);
    const issuerCik = normalizeCik(sub.ISSUERCIK ?? '');

    const txRows = [...(trans.get(rawAccession) ?? [])].sort((a, b) => {
      const sa = Number(a.NONDERIV_TRANS_SK ?? NaN);
      const sb = Number(b.NONDERIV_TRANS_SK ?? NaN);
      return Number.isFinite(sa) && Number.isFinite(sb) ? sa - sb : 0;
    });
    const transactions: Form4TransactionInput[] = [];
    txRows.forEach((row, index) => {
      const transDate = parseSecDate(row.TRANS_DATE);
      if (transDate === null) throw new Error(`Invalid TRANS_DATE on ${accession} line ${index + 1}`);
      const acquired = row.TRANS_ACQUIRED_DISP_CD?.toUpperCase() ?? null;
      const direct = row.DIRECT_INDIRECT_OWNERSHIP?.toUpperCase() ?? null;
      transactions.push({
        lineId: `${accession}:ND:${index + 1}`,
        accession,
        securityTitle: row.SECURITY_TITLE ?? null,
        transDate,
        transCode: row.TRANS_CODE?.trim() || 'UNKNOWN',
        acquiredDisposedCode: acquired === 'A' || acquired === 'D' ? acquired : null,
        shares: parseNumber(row.TRANS_SHARES) ?? 0,
        pricePerShare: parseNumber(row.TRANS_PRICEPERSHARE),
        directOrIndirect: direct === 'D' || direct === 'I' ? direct : null,
        natureOfOwnership: row.NATURE_OF_OWNERSHIP ?? null,
        footnoteIds: footnoteIdsFromRow(row),
      });
    });

    const footnotes: Form4Footnote[] = (notes.get(rawAccession) ?? [])
      .filter((row) => row.FOOTNOTE_ID)
      .map((row) => ({ id: row.FOOTNOTE_ID!, text: normalizeText(row.FOOTNOTE_TXT ?? '') }));

    filings.push(
      Form4FilingInputSchema.parse({
        accession,
        formType,
        sourceKind: 'bulk_tsv',
        timestampPrecision: 'filing_date',
        issuerCik,
        issuerName: sub.ISSUERNAME ?? issuerCik,
        ticker: sub.ISSUERTRADINGSYMBOL && !/^(?:none|n\/a)$/i.test(sub.ISSUERTRADINGSYMBOL)
          ? sub.ISSUERTRADINGSYMBOL.toUpperCase()
          : null,
        filingDate,
        edgarAcceptanceTime: `${filingDate}T23:59:59.000Z`,
        dateOfOrigSub: parseSecDate(sub.DATE_OF_ORIG_SUB),
        aff10b5One: normalizeAff10b5One(sub.AFF10B5ONE),
        remarks: sub.REMARKS === null || sub.REMARKS === undefined ? null : normalizeText(sub.REMARKS) || null,
        reportingOwners: (owners.get(rawAccession) ?? []).map(ownerFromRow),
        footnotes,
        transactions,
        edgarUrl: buildFilingIndexUrl(issuerCik, accession),
      }),
    );
  }
  return filings.sort((a, b) => (a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0));
}

// ---------------------------------------------------------------------------
// ZIP extraction (stored + deflate, no dependencies)
// ---------------------------------------------------------------------------

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/**
 * Lists the file entries of a (non-ZIP64) ZIP archive, keyed by stored path, as readers that
 * inflate and CRC-check one entry per call. The declared-size limit covers the whole archive and
 * is enforced here, before anything is inflated. Duplicate paths are rejected.
 */
export function openZipEntries(zip: Buffer, maxUncompressedBytes?: number): Map<string, () => Buffer> {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a ZIP archive (end of central directory not found)');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('ZIP64 archives are not supported');

  const entries = new Map<string, () => Buffer>();
  let uncompressedBytes = 0;
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== CEN_SIG) throw new Error(`Corrupt ZIP central directory at ${offset}`);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
    if (compressedSize === 0xffffffff || size === 0xffffffff) throw new Error('ZIP64 entries are not supported');
    uncompressedBytes += size;
    if (maxUncompressedBytes !== undefined && uncompressedBytes > maxUncompressedBytes) {
      throw new Error(`ZIP declared contents exceed the ${maxUncompressedBytes} byte expansion limit.`);
    }
    if (name.endsWith('/')) continue;

    if (entries.has(name)) throw new Error(`ZIP archive has a duplicate entry ${name}`);
    entries.set(name, () => {
      if (zip.readUInt32LE(localOffset) !== LOC_SIG) throw new Error(`Corrupt ZIP local header for ${name}`);
      const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const raw = zip.subarray(dataStart, dataStart + compressedSize);
      let data: Buffer;
      if (method === 0) {
        if (compressedSize !== size) throw new Error(`ZIP entry ${name} failed its size/CRC check`);
        data = Buffer.from(raw);
      } else if (method === 8) {
        // Stops at the declared size, which is already within `maxUncompressedBytes` when that is set.
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } else throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
      if (data.length !== size || crc32(data) >>> 0 !== crc) throw new Error(`ZIP entry ${name} failed its size/CRC check`);
      return data;
    });
  }
  return entries;
}

/** Extracts every file entry of a (non-ZIP64) ZIP archive keyed by its stored path. */
export function extractZipEntries(zip: Buffer, maxUncompressedBytes?: number): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  for (const [name, read] of openZipEntries(zip, maxUncompressedBytes)) entries.set(name, read());
  return entries;
}

const FORM345_FILES = {
  submissionTsv: 'SUBMISSION.TSV',
  reportingOwnerTsv: 'REPORTINGOWNER.TSV',
  nonDerivTransTsv: 'NONDERIV_TRANS.TSV',
  footnotesTsv: 'FOOTNOTES.TSV',
} as const;

/** Finds the four Form 4 tables (case-insensitive basename) inside a `form345.zip`. */
export function extractForm345Zip(zipBuffer: Buffer): Form345TsvTables {
  const byBase = new Map<string, Buffer>();
  for (const [path, data] of extractZipEntries(zipBuffer)) {
    byBase.set(path.split('/').pop()!.toUpperCase(), data);
  }
  const tables = {} as Form345TsvTables;
  for (const [key, file] of Object.entries(FORM345_FILES) as Array<[keyof Form345TsvTables, string]>) {
    const data = byBase.get(file);
    if (!data) throw new Error(`form345.zip is missing ${file}`);
    tables[key] = data.toString('utf8');
  }
  return tables;
}

export function parseForm345Zip(zipBuffer: Buffer): Form4FilingInput[] {
  return parseForm345TsvTables(extractForm345Zip(zipBuffer));
}

// ---------------------------------------------------------------------------
// Multi-quarter SUBMISSION.tsv loader
// ---------------------------------------------------------------------------

/**
 * Reads several quarters of `SUBMISSION.tsv` and unions columns by name, so files from before
 * 2023-04-01 (no `AFF10B5ONE` column) merge with later ones; missing or empty values read as null.
 * Rows are ordered ascending by `ACCESSION_NUMBER`.
 */
export async function loadForm345SubmissionsWithUnionByName(tsvPaths: string[]): Promise<TsvRow[]> {
  if (tsvPaths.length === 0) return [];
  const columns = new Set<string>();
  const rawRows: TsvRow[] = [];
  for (const path of tsvPaths) {
    for (const row of parseTsv(await readFile(path, 'utf8'))) {
      for (const key of Object.keys(row)) columns.add(key);
      rawRows.push(row);
    }
  }
  const allColumns = [...columns];
  return rawRows
    .map((row) => {
      const out: TsvRow = {};
      for (const col of allColumns) out[col] = row[col] ?? null;
      return out;
    })
    .sort((a, b) => {
      const ka = a.ACCESSION_NUMBER ?? '';
      const kb = b.ACCESSION_NUMBER ?? '';
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}
