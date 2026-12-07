/**
 * Parser for SEC Form 4 / 4/A `<ownershipDocument>` XML (daily EDGAR feed). Accepts either the
 * bare XML document or the full `.txt` submission (SGML header + `<XML>` block), so one request
 * per filing yields both the document and `ACCEPTANCE-DATETIME`. Tag values stay strings
 * (`parseTagValue: false`) so CIKs keep their leading zeros.
 *
 * Officer status comes only from the XML `<isOfficer>` flag; `<officerTitle>` is display text
 * and is never used to qualify anyone.
 */
import { XMLParser } from 'fast-xml-parser';
import {
  Form4FilingInputSchema,
  type Form4FilingInput,
  type Form4FormType,
  type Form4Footnote,
  type Form4ReportingOwner,
  type Form4TransactionInput,
} from '../../shared/contracts.ts';
import { buildFilingIndexUrl, normalizeAccession, normalizeCik } from '../../sec/edgar-index.ts';
import { normalizeAcceptanceDateTime, parseSgmlAcceptanceDateTime } from '../13d/xml-parser.ts';

export interface ParseForm4XmlOptions {
  accession: string;
  /** `YYYY-MM-DD` EDGAR filing date (from `master.idx`). */
  filingDate: string;
  /** Overrides `<documentType>` (e.g. the `master.idx` form type). */
  formType?: Form4FormType;
  /** SGML header (or the full submission) carrying `ACCEPTANCE-DATETIME`, when not in `xmlContent`. */
  sgmlHeader?: string;
  /** Defaults to the filing's `-index.htm` under the issuer CIK. */
  edgarUrl?: string;
}

type XmlNode = unknown;

const ARRAY_TAGS = new Set(['reportingOwner', 'nonDerivativeTransaction', 'footnote', 'footnoteId']);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  removeNSPrefix: true,
  trimValues: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

function isRecord(node: XmlNode): node is Record<string, XmlNode> {
  return typeof node === 'object' && node !== null && !Array.isArray(node);
}

function asArray(node: XmlNode): XmlNode[] {
  if (node === undefined || node === null) return [];
  return Array.isArray(node) ? node : [node];
}

function child(node: XmlNode, name: string): XmlNode {
  return isRecord(node) ? node[name] : undefined;
}

/** Text of a node, ignoring attributes; element children are joined with spaces. */
function textContent(node: XmlNode): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) return node.map(textContent).filter((t) => t !== '').join(' ');
  if (isRecord(node)) {
    return Object.entries(node)
      .filter(([key]) => !key.startsWith('@_'))
      .map(([, value]) => textContent(value))
      .filter((t) => t !== '')
      .join(' ');
  }
  return '';
}

/** Collapses all whitespace runs to single spaces. */
export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function text(node: XmlNode): string | null {
  const value = normalizeText(textContent(node));
  return value === '' ? null : value;
}

/** Form 4 wraps most leaf values as `<x><value>...</value><footnoteId/></x>`. */
function valueText(node: XmlNode): string | null {
  const inner = child(node, 'value');
  return inner === undefined ? (isRecord(node) ? null : text(node)) : text(inner);
}

function parseFlag(raw: string | null): boolean {
  return raw !== null && /^(?:1|true|y|yes)$/i.test(raw.trim());
}

/** `'true'`/`'1'` → `'1'`, `'false'`/`'0'` → `'0'`, anything else (incl. absent) → null. */
export function normalizeAff10b5One(raw: string | null | undefined): '0' | '1' | null {
  if (raw === null || raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (value === '1' || value === 'true') return '1';
  if (value === '0' || value === 'false') return '0';
  return null;
}

function parseNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const cleaned = raw.replace(/[,\s$]/g, '');
  if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** Accepts `YYYY-MM-DD` with an optional trailing zone (`2026-11-03-05:00`). */
function parseXmlDate(raw: string | null): string | null {
  const match = raw === null ? null : /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return match?.[1] ?? null;
}

/** Normalizes an EDGAR acceptance timestamp (US Eastern when no zone) to a UTC ISO string. */
export function acceptanceToUtcIso(raw: string): string | null {
  const normalized = normalizeAcceptanceDateTime(raw);
  if (normalized === null) return null;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** All `<footnoteId id="..."/>` references under `node`, in document order, de-duplicated. */
function collectFootnoteIds(node: XmlNode, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectFootnoteIds(item, out);
  } else if (isRecord(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'footnoteId') {
        for (const ref of asArray(value)) {
          const id = isRecord(ref) && typeof ref['@_id'] === 'string' ? ref['@_id'].trim() : '';
          if (id !== '' && !out.includes(id)) out.push(id);
        }
      } else if (!key.startsWith('@_')) {
        collectFootnoteIds(value, out);
      }
    }
  }
  return out;
}

function parseOwner(node: XmlNode, accession: string, index: number): Form4ReportingOwner {
  const id = child(node, 'reportingOwnerId');
  const rel = child(node, 'reportingOwnerRelationship');
  const rawCik = text(child(id, 'rptOwnerCik'));
  if (rawCik === null) throw new Error(`Missing <rptOwnerCik> for reporting owner #${index + 1} in ${accession}`);
  const isDirector = parseFlag(text(child(rel, 'isDirector')));
  const isOfficer = parseFlag(text(child(rel, 'isOfficer')));
  const isTenPercentOwner = parseFlag(text(child(rel, 'isTenPercentOwner')));
  const isOther = parseFlag(text(child(rel, 'isOther')));
  const relationships = [
    ...(isDirector ? ['DIRECTOR'] : []),
    ...(isOfficer ? ['OFFICER'] : []),
    ...(isTenPercentOwner ? ['TENPERCENTOWNER'] : []),
    ...(isOther ? ['OTHER'] : []),
  ];
  return {
    cik: normalizeCik(rawCik),
    name: text(child(id, 'rptOwnerName')) ?? normalizeCik(rawCik),
    relationships,
    isOfficer,
    isDirector,
    isTenPercentOwner,
    officerTitle: text(child(rel, 'officerTitle')),
  };
}

function parseTransaction(node: XmlNode, accession: string, index: number): Form4TransactionInput {
  const amounts = child(node, 'transactionAmounts');
  const nature = child(node, 'ownershipNature');
  const transDate = parseXmlDate(valueText(child(node, 'transactionDate')));
  if (transDate === null) throw new Error(`Missing <transactionDate> on non-derivative line ${index + 1} in ${accession}`);
  const acquired = valueText(child(amounts, 'transactionAcquiredDisposedCode'))?.toUpperCase() ?? null;
  const direct = valueText(child(nature, 'directOrIndirectOwnership'))?.toUpperCase() ?? null;
  return {
    lineId: `${accession}:ND:${index + 1}`,
    accession,
    securityTitle: valueText(child(node, 'securityTitle')),
    transDate,
    transCode: text(child(child(node, 'transactionCoding'), 'transactionCode')) ?? 'UNKNOWN',
    acquiredDisposedCode: acquired === 'A' || acquired === 'D' ? acquired : null,
    shares: parseNumber(valueText(child(amounts, 'transactionShares'))) ?? 0,
    pricePerShare: parseNumber(valueText(child(amounts, 'transactionPricePerShare'))),
    directOrIndirect: direct === 'D' || direct === 'I' ? direct : null,
    natureOfOwnership: valueText(child(nature, 'natureOfOwnership')),
    footnoteIds: collectFootnoteIds(node),
  };
}

function parseFootnotes(node: XmlNode): Form4Footnote[] {
  return asArray(child(node, 'footnote'))
    .map((note) => ({
      id: isRecord(note) && typeof note['@_id'] === 'string' ? note['@_id'].trim() : '',
      text: normalizeText(textContent(note)),
    }))
    .filter((note) => note.id !== '');
}

/** Returns the `<ownershipDocument>` element text from a bare XML doc or a full submission. */
function extractOwnershipDocument(content: string): string {
  const match = /<ownershipDocument[\s>][\s\S]*?<\/ownershipDocument>/i.exec(content);
  if (!match) throw new Error('No <ownershipDocument> element found');
  return match[0];
}

/** Parses one Form 4 / 4/A and validates it against `Form4FilingInputSchema`. */
export function parseForm4Xml(content: string, options: ParseForm4XmlOptions): Form4FilingInput {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.filingDate)) {
    throw new Error(`filingDate must be YYYY-MM-DD; got ${JSON.stringify(options.filingDate)}`);
  }
  const accession = normalizeAccession(options.accession);
  const parsed: XmlNode = xmlParser.parse(extractOwnershipDocument(content));
  const doc = child(parsed, 'ownershipDocument');
  if (!isRecord(doc)) throw new Error(`Malformed <ownershipDocument> in ${accession}`);

  const documentType = text(doc.documentType);
  const formType = options.formType ?? documentType;
  if (formType !== '4' && formType !== '4/A') {
    throw new Error(`Not a Form 4 / 4/A (documentType ${JSON.stringify(documentType)}) in ${accession}`);
  }

  const issuer = doc.issuer;
  const issuerCikRaw = text(child(issuer, 'issuerCik'));
  if (issuerCikRaw === null) throw new Error(`Missing <issuerCik> in ${accession}`);
  const issuerCik = normalizeCik(issuerCikRaw);
  const issuerName = text(child(issuer, 'issuerName'));
  if (issuerName === null) throw new Error(`Missing <issuerName> in ${accession}`);
  const symbol = text(child(issuer, 'issuerTradingSymbol'));

  const xmlAcceptance = /<acceptanceDateTime>\s*([^<]+?)\s*<\/acceptanceDateTime>/i.exec(content)?.[1];
  const sgmlAcceptance =
    parseSgmlAcceptanceDateTime(content) ??
    (options.sgmlHeader === undefined ? null : parseSgmlAcceptanceDateTime(options.sgmlHeader));
  const acceptance =
    (xmlAcceptance === undefined ? null : acceptanceToUtcIso(xmlAcceptance)) ??
    (sgmlAcceptance === null ? null : new Date(Date.parse(sgmlAcceptance)).toISOString());

  const transactions = asArray(child(doc.nonDerivativeTable, 'nonDerivativeTransaction')).map((node, index) =>
    parseTransaction(node, accession, index),
  );

  return Form4FilingInputSchema.parse({
    accession,
    formType,
    sourceKind: 'daily_xml',
    // Without an acceptance stamp we fall back to the same end-of-day baseline as bulk TSV.
    timestampPrecision: acceptance === null ? 'filing_date' : 'acceptance_datetime',
    issuerCik,
    issuerName,
    ticker: symbol === null || /^(?:none|n\/a)$/i.test(symbol) ? null : symbol.toUpperCase(),
    filingDate: options.filingDate,
    edgarAcceptanceTime: acceptance ?? `${options.filingDate}T23:59:59.000Z`,
    dateOfOrigSub: parseXmlDate(text(doc.dateOfOriginalSubmission)),
    aff10b5One: normalizeAff10b5One(text(doc.aff10b5One)),
    remarks: text(doc.remarks),
    reportingOwners: asArray(doc.reportingOwner).map((node, index) => parseOwner(node, accession, index)),
    footnotes: parseFootnotes(doc.footnotes),
    transactions,
    edgarUrl: options.edgarUrl ?? buildFilingIndexUrl(issuerCik, accession),
  });
}
