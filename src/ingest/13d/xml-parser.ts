/**
 * Parser for XML-era Schedule 13D / 13D-A `primary_doc.xml` plus the SGML header's
 * `ACCEPTANCE-DATETIME`. Tag values are kept as strings (`parseTagValue: false`) so CIKs and
 * CUSIPs keep their leading zeros. Every reporting person stays its own row: share counts and
 * percentages are never summed across a reporting group.
 */
import { XMLParser } from 'fast-xml-parser';
import {
  ReportingPersonSchema,
  type ExhibitBlock,
  type ReportingPerson,
  type Schedule13dFormType,
} from '../../shared/contracts.ts';
import { sha256Buffer } from '../../shared/hash.ts';
import { normalizeCik, SCHEDULE_13D_FORMS } from '../../sec/edgar-index.ts';

export interface Parsed13dPrimaryDoc {
  accession: string;
  formType: Schedule13dFormType;
  amendmentNo: number;
  filingDate: string;
  edgarAcceptanceTime: string;
  /** False only when neither the XML nor the SGML header carried an acceptance time. */
  acceptanceTimeFromMetadata: boolean;
  issuerCik: string;
  issuerName: string;
  issuerCusip: string | null;
  /** True when the filer previously reported on Schedule 13G (13G -> 13D switch). */
  previouslyFiledFlag: boolean;
  item4Text: string;
  item4Blocks: ExhibitBlock[];
  reportingPersons: ReportingPerson[];
  edgarUrl: string | null;
}

export interface ParsePrimaryDocOptions {
  accession: string;
  filingDate: string;
  formType?: Schedule13dFormType;
  sgmlHeader?: string;
  edgarUrl?: string;
}

/** `<filingId>-<exhibitSeq>-p<pageNum>-b<blockIndex>`; HTML/XML sources use `pageNum` 0. */
export function formatExhibitBlockId(filingId: string, exhibitSeq: string, pageNum: number, blockIndex: number): string {
  return `${filingId}-${exhibitSeq}-p${pageNum}-b${blockIndex}`;
}

// ---------------------------------------------------------------------------
// Acceptance time (EDGAR timestamps are US Eastern local time)
// ---------------------------------------------------------------------------

function dayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** US Eastern DST rules in force since 2007: 2nd Sunday of March 02:00 to 1st Sunday of November 02:00. */
function isEasternDst(year: number, month: number, day: number, hour: number): boolean {
  if (month < 3 || month > 11) return false;
  if (month > 3 && month < 11) return true;
  const firstSunday = 1 + ((7 - dayOfWeek(year, month, 1)) % 7);
  if (month === 3) {
    const secondSunday = firstSunday + 7;
    return day > secondSunday || (day === secondSunday && hour >= 2);
  }
  // November: the repeated 01:00-01:59 hour resolves to its first (DST) occurrence.
  return day < firstSunday || (day === firstSunday && hour < 2);
}

function easternLocalToIso(y: string, mo: string, d: string, h: string, mi: string, s: string): string | null {
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return null;
  const offset = isEasternDst(year, month, day, hour) ? '-04:00' : '-05:00';
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`;
}

/**
 * Normalizes an EDGAR acceptance timestamp to ISO 8601 with an explicit offset. Accepts
 * `YYYYMMDDHHMMSS` and offset-less ISO (both read as US Eastern) and ISO with `Z`/offset (kept).
 */
export function normalizeAcceptanceDateTime(raw: string): string | null {
  const value = raw.trim();
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (compact) return easternLocalToIso(...(compact.slice(1, 7) as [string, string, string, string, string, string]));
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!iso) return null;
  const [, y, mo, d, h, mi, s, fraction, zone] = iso as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string | undefined,
    string | undefined,
  ];
  if (zone === undefined) return easternLocalToIso(y, mo, d, h, mi, s);
  const normalized = `${y}-${mo}-${d}T${h}:${mi}:${s}${fraction ?? ''}${zone}`;
  return Number.isNaN(Date.parse(normalized)) ? null : normalized;
}

/** Reads `ACCEPTANCE-DATETIME` (SGML header) or `<acceptanceDateTime>`; null when absent or invalid. */
export function parseSgmlAcceptanceDateTime(sgmlOrHeader: string): string | null {
  const match =
    /<ACCEPTANCE-DATETIME>\s*([^\s<]+)/i.exec(sgmlOrHeader) ??
    /ACCEPTANCE-DATETIME:\s*([^\s<]+)/i.exec(sgmlOrHeader) ??
    /<acceptanceDateTime>\s*([^<]+?)\s*<\/acceptanceDateTime>/i.exec(sgmlOrHeader);
  return match?.[1] ? normalizeAcceptanceDateTime(match[1]) : null;
}

// ---------------------------------------------------------------------------
// Text normalization and Item 4 paragraphs
// ---------------------------------------------------------------------------

/**
 * Trims and collapses whitespace inside each paragraph (single newlines become spaces) while
 * keeping paragraph breaks (blank lines) as `\n\n`.
 */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[^\S\n]*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph !== '')
    .join('\n\n');
}

/** Turns HTML-ish markup (escaped `<p>`/`<br>` inside a text node) into blank-line paragraphs. */
function htmlishToText(text: string): string {
  if (!/<\/?[a-z][^>]*>/i.test(text)) return text;
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div|li|h[1-6]|tr|table|ul|ol|blockquote)\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');
}

/** Splits Item 4 into normalized reading-order paragraphs with `<accession>-ITEM4-p0-b<n>` IDs. */
export function splitItem4Paragraphs(
  item4Text: string,
  filingAccession: string,
  // Accepted for call-site symmetry with exhibit extraction; blocks carry no URL.
  _edgarUrl: string | null,
): ExhibitBlock[] {
  const normalized = normalizeWhitespace(htmlishToText(item4Text));
  if (normalized === '') return [];
  return normalized.split('\n\n').map((text, blockIndex) => ({
    id: formatExhibitBlockId(filingAccession, 'ITEM4', 0, blockIndex),
    filingAccession,
    exhibitSeq: 'ITEM4',
    pageNum: 0,
    blockIndex,
    text,
    sha256: sha256Buffer(Buffer.from(text, 'utf8')),
    parseQuality: 'local_clean',
  }));
}

// ---------------------------------------------------------------------------
// primary_doc.xml
// ---------------------------------------------------------------------------

type XmlNode = unknown;

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  removeNSPrefix: true,
  trimValues: true,
  isArray: (name) => name === 'reportingPersonInfo' || name === 'typeOfReportingPerson',
});

function isRecord(node: XmlNode): node is Record<string, XmlNode> {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

/** Depth-first, document-order search for the first value under any of `names`. */
function findFirst(node: XmlNode, names: readonly string[]): XmlNode | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirst(item, names);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(node)) return undefined;
  for (const name of names) {
    if (name in node) return node[name];
  }
  for (const value of Object.values(node)) {
    const found = findFirst(value, names);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** All values under `name`, flattened, in document order (not descending into matches). */
function findAll(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, name, out);
  } else if (isRecord(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === name) {
        if (Array.isArray(value)) out.push(...value);
        else out.push(value);
      } else {
        findAll(value, name, out);
      }
    }
  }
  return out;
}

/** Concatenated text content; sibling elements (e.g. nested `<p>`) become separate paragraphs. */
function textContent(node: XmlNode): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) return node.map(textContent).filter((t) => t.trim() !== '').join('\n\n');
  if (isRecord(node)) {
    return Object.entries(node)
      .filter(([key]) => !key.startsWith('@_'))
      .map(([, value]) => textContent(value))
      .filter((t) => t.trim() !== '')
      .join('\n\n');
  }
  return '';
}

function firstText(node: XmlNode, names: readonly string[]): string | null {
  const value = findFirst(node, names);
  if (value === undefined) return null;
  const text = textContent(Array.isArray(value) ? value[0] : value).trim();
  return text === '' ? null : text;
}

function parseNonNegativeNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const cleaned = raw.replace(/[,\s%$]/g, '');
  if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function tryNormalizeCik(raw: string | null): string | null {
  if (raw === null || !/^\s*\d+\s*$/.test(raw)) return null;
  try {
    return normalizeCik(raw);
  } catch {
    return null;
  }
}

function isTruthyFlag(raw: string | null): boolean {
  return raw !== null && /^(?:y|yes|true|1)$/i.test(raw.trim());
}

function parseReportingPerson(node: XmlNode, index: number): ReportingPerson {
  const name = firstText(node, ['reportingPersonName', 'nameOfReportingPerson', 'name']);
  const noCik = isTruthyFlag(firstText(node, ['reportingPersonNoCIK', 'reportingPersonNoCik']));
  const cik = noCik ? null : tryNormalizeCik(firstText(node, ['reportingPersonCIK', 'reportingPersonCik', 'cik']));
  const types = findAll(node, 'typeOfReportingPerson')
    .flatMap((value) => textContent(value).split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '');
  const num = (names: readonly string[]) => parseNonNegativeNumber(firstText(node, names));
  const result = ReportingPersonSchema.safeParse({
    name: name ?? '',
    cik,
    aggregateAmountBeneficiallyOwned: num(['aggregateAmountOwned', 'aggregateAmountBeneficiallyOwned']),
    percentOfClass: num(['percentOfClass', 'classPercent']),
    soleVotingPower: num(['soleVotingPower']),
    sharedVotingPower: num(['sharedVotingPower']),
    soleDispositivePower: num(['soleDispositivePower']),
    sharedDispositivePower: num(['sharedDispositivePower']),
    typeOfReportingPerson: types,
  });
  if (!result.success) {
    throw new Error(`Invalid reporting person #${index + 1}: ${result.error.message}`);
  }
  return result.data;
}

/** Parses an XML-era Schedule 13D / 13D-A `primary_doc.xml`. */
export function parsePrimaryDoc13dXml(xmlContent: string, options: ParsePrimaryDocOptions): Parsed13dPrimaryDoc {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.filingDate)) {
    throw new Error(`filingDate must be YYYY-MM-DD; got ${JSON.stringify(options.filingDate)}`);
  }
  const doc: XmlNode = xmlParser.parse(xmlContent);
  const root = isRecord(doc) && 'edgarSubmission' in doc ? doc.edgarSubmission : doc;

  const amendmentRaw = firstText(root, ['amendmentNo']);
  if (amendmentRaw !== null && !/^\d+$/.test(amendmentRaw)) {
    throw new Error(`Invalid <amendmentNo> ${JSON.stringify(amendmentRaw)} in ${options.accession}`);
  }
  const amendmentNo = amendmentRaw === null ? 0 : Number(amendmentRaw);

  const submissionType = firstText(root, ['submissionType']);
  const formType: Schedule13dFormType =
    options.formType ??
    (submissionType !== null && SCHEDULE_13D_FORMS.has(submissionType)
      ? (submissionType as Schedule13dFormType)
      : amendmentNo > 0
        ? 'SCHEDULE 13D/A'
        : 'SCHEDULE 13D');

  const xmlAcceptance = firstText(root, ['acceptanceDateTime']);
  const acceptance =
    (xmlAcceptance === null ? null : normalizeAcceptanceDateTime(xmlAcceptance)) ??
    (options.sgmlHeader === undefined ? null : parseSgmlAcceptanceDateTime(options.sgmlHeader));

  const issuerNode = findFirst(root, ['issuerInfo']) ?? root;
  const issuerCikRaw = firstText(issuerNode, ['issuerCIK', 'issuerCik']) ?? firstText(root, ['issuerCIK', 'issuerCik']);
  if (issuerCikRaw === null) throw new Error(`Missing issuer CIK in ${options.accession}`);
  const issuerName = firstText(issuerNode, ['issuerName']) ?? firstText(root, ['issuerName']);
  if (issuerName === null) throw new Error(`Missing issuer name in ${options.accession}`);
  const issuerCusipTags = ['issuerCusipNumber', 'issuerCUSIP', 'issuerCusip'];
  const issuerCusip = firstText(issuerNode, [...issuerCusipTags, 'cusip']) ?? firstText(root, issuerCusipTags);

  const item4Node = findFirst(root, ['item4']);
  const purposeNode = findFirst(item4Node ?? root, ['transactionPurpose']) ?? item4Node;
  const item4Text = normalizeWhitespace(htmlishToText(textContent(purposeNode)));
  const edgarUrl = options.edgarUrl ?? null;

  return {
    accession: options.accession,
    formType,
    amendmentNo,
    filingDate: options.filingDate,
    edgarAcceptanceTime: acceptance ?? `${options.filingDate}T00:00:00Z`,
    acceptanceTimeFromMetadata: acceptance !== null,
    issuerCik: normalizeCik(issuerCikRaw),
    issuerName,
    issuerCusip,
    previouslyFiledFlag: isTruthyFlag(firstText(root, ['previouslyFiledFlag'])),
    item4Text,
    item4Blocks: splitItem4Paragraphs(item4Text, options.accession, edgarUrl),
    reportingPersons: findAll(root, 'reportingPersonInfo').map(parseReportingPerson),
    edgarUrl,
  };
}
