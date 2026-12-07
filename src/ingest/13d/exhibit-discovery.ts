/**
 * EX-99 exhibit discovery for one Schedule 13D accession, and HTML exhibit block extraction.
 *
 * Exhibits are discovered ONLY from the filing-detail `<accession>-index.htm` table or from the
 * full submission `.txt` SGML `<DOCUMENT>` headers, never from `index.json` `type` (which is not
 * the exhibit document type). Filenames are arbitrary, so classification is by document type.
 */
import type { ExhibitBlock, ExhibitParseQuality, ExhibitParseState } from '../../shared/contracts.ts';
import { sha256Buffer } from '../../shared/hash.ts';
import { buildFilingDocumentUrl } from '../../sec/edgar-index.ts';
import { formatExhibitBlockId, normalizeWhitespace } from './xml-parser.ts';

export { formatExhibitBlockId };

/** Bare `EX-99` and any `EX-99.*` (EX-99.1, EX-99.A, ...). */
export const EX_99_DOC_TYPE_REGEX = /^EX-99(?:\..+)?$/i;

/** Below this many visible characters, an HTML exhibit with images is treated as image-only. */
export const IMAGE_ONLY_VISIBLE_CHAR_THRESHOLD = 100;

export interface DiscoveryContext {
  cik: string;
  accession: string;
}

export interface DiscoveredExhibit {
  accession: string;
  sequence: string;
  docType: string;
  filename: string;
  description: string | null;
  edgarUrl: string;
  kind: 'pdf' | 'html' | 'other';
  /** Citation token used in block IDs, e.g. `EX99.1`; gets `.seq<sequence>` when docTypes collide. */
  exhibitSeq: string;
}

export interface HtmlExhibitExtractionResult {
  parseQuality: ExhibitParseQuality;
  parseState: ExhibitParseState;
  blocks: ExhibitBlock[];
  visibleCharCount: number;
  hasImages: boolean;
  edgarUrl: string;
}

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  hellip: '…',
  sect: '§',
  para: '¶',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  frac12: '½',
};

/** Decodes common named entities plus decimal and hex numeric references. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function stripNonVisible(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

function cellText(html: string): string {
  return normalizeWhitespace(decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))).replace(/\n\n/g, ' ');
}

function kindForFilename(filename: string): DiscoveredExhibit['kind'] {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.htm') || lower.endsWith('.html')) return 'html';
  return 'other';
}

/** `EX-99.1` -> `EX99.1`, `EX-99` -> `EX99`. */
export function formatExhibitToken(docType: string): string {
  return docType.toUpperCase().replace(/[^A-Z0-9.]/g, '');
}

/** Filename from an index-page href, dropping an EDGAR inline-XBRL viewer prefix (`/ix?doc=`). */
function filenameFromHref(href: string): string {
  let target = decodeHtmlEntities(href.trim());
  const ixDoc = /[?&]doc=([^&#]+)/.exec(target);
  if (/\/ix(?:\.xhtml)?\?/i.test(target) && ixDoc?.[1]) target = decodeURIComponent(ixDoc[1]);
  target = target.replace(/[?#].*$/, '');
  return target.split('/').pop() ?? '';
}

type RawExhibit = Omit<DiscoveredExhibit, 'exhibitSeq' | 'edgarUrl' | 'kind' | 'accession'>;

function finalizeExhibits(raw: RawExhibit[], context: DiscoveryContext): DiscoveredExhibit[] {
  const seen = new Set<string>();
  const unique = raw.filter((exhibit) => {
    if (!EX_99_DOC_TYPE_REGEX.test(exhibit.docType) || exhibit.filename === '' || seen.has(exhibit.filename)) {
      return false;
    }
    seen.add(exhibit.filename);
    return true;
  });
  unique.sort((a, b) => Number(a.sequence) - Number(b.sequence) || (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0));
  const tokenCounts = new Map<string, number>();
  for (const exhibit of unique) {
    const token = formatExhibitToken(exhibit.docType);
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  return unique.map((exhibit) => {
    const token = formatExhibitToken(exhibit.docType);
    return {
      accession: context.accession,
      sequence: exhibit.sequence,
      docType: exhibit.docType,
      filename: exhibit.filename,
      description: exhibit.description,
      edgarUrl: buildFilingDocumentUrl(context.cik, context.accession, exhibit.filename),
      kind: kindForFilename(exhibit.filename),
      exhibitSeq: (tokenCounts.get(token) ?? 0) > 1 ? `${token}.seq${exhibit.sequence}` : token,
    };
  });
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** EX-99 exhibits from the filing-detail page's `tableFile` table(s): Seq, Description, Document, Type, Size. */
export function discoverExhibitsFromIndexHtml(indexHtml: string, context: DiscoveryContext): DiscoveredExhibit[] {
  const raw: RawExhibit[] = [];
  const tables = indexHtml.matchAll(/<table\b[^>]*\bclass\s*=\s*["'][^"']*\btableFile\b[^"']*["'][^>]*>([\s\S]*?)<\/table>/gi);
  for (const table of tables) {
    const columns = { seq: 0, description: 1, document: 2, type: 3 };
    for (const row of (table[1] ?? '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const rowHtml = row[1] ?? '';
      const headers = [...rowHtml.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cellText(m[1] ?? '').toLowerCase());
      if (headers.length > 0) {
        headers.forEach((header, index) => {
          if (header === 'seq') columns.seq = index;
          else if (header === 'description') columns.description = index;
          else if (header === 'document') columns.document = index;
          else if (header === 'type') columns.type = index;
        });
        continue;
      }
      const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1] ?? '');
      const documentCell = cells[columns.document];
      if (documentCell === undefined) continue;
      const href = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(documentCell)?.[1];
      const filename = href ? filenameFromHref(href) : (cellText(documentCell).split(' ')[0] ?? '');
      const description = cellText(cells[columns.description] ?? '');
      raw.push({
        sequence: cellText(cells[columns.seq] ?? ''),
        docType: cellText(cells[columns.type] ?? ''),
        filename,
        description: description === '' ? null : description,
      });
    }
  }
  return finalizeExhibits(raw.filter((exhibit) => exhibit.sequence !== ''), context);
}

/** EX-99 exhibits from the full submission `.txt` SGML `<DOCUMENT>` headers. */
export function discoverExhibitsFromSubmissionTxt(submissionTxt: string, context: DiscoveryContext): DiscoveredExhibit[] {
  const raw: RawExhibit[] = [];
  for (const doc of submissionTxt.matchAll(/<DOCUMENT>([\s\S]*?)(?:<\/DOCUMENT>|$)/gi)) {
    const body = doc[1] ?? '';
    const textStart = body.search(/<TEXT>/i);
    const header = textStart === -1 ? body : body.slice(0, textStart);
    const field = (tag: string) => new RegExp(`^\\s*<${tag}>([^\\r\\n<]*)`, 'im').exec(header)?.[1]?.trim() ?? '';
    const description = field('DESCRIPTION');
    raw.push({
      sequence: field('SEQUENCE'),
      docType: field('TYPE'),
      filename: field('FILENAME'),
      description: description === '' ? null : description,
    });
  }
  return finalizeExhibits(raw.filter((exhibit) => exhibit.sequence !== ''), context);
}

// ---------------------------------------------------------------------------
// HTML exhibit extraction
// ---------------------------------------------------------------------------

const BLOCK_TAGS =
  'p|div|h[1-6]|li|ul|ol|tr|table|thead|tbody|tfoot|blockquote|section|article|header|footer|pre|center|dd|dt|dl|hr|body|html|caption|figure|figcaption';

/**
 * Visible text blocks of an HTML exhibit in reading order with `<accession>-<exhibitSeq>-p0-b<n>`
 * IDs. An exhibit with `<img>` and under 100 visible characters is `unresolved_image_only_exhibit`
 * with zero blocks, so nothing from it can be cited; the UI links to `edgarUrl` instead.
 */
export function extractHtmlExhibitBlocks(html: string, exhibit: DiscoveredExhibit): HtmlExhibitExtractionResult {
  const visibleHtml = stripNonVisible(html);
  const hasImages = /<img\b/i.test(visibleHtml);
  const segmented = visibleHtml
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  const text = normalizeWhitespace(decodeHtmlEntities(segmented));
  const visibleCharCount = text.replace(/\s+/g, ' ').trim().length;

  if (hasImages && visibleCharCount < IMAGE_ONLY_VISIBLE_CHAR_THRESHOLD) {
    return {
      parseQuality: 'unresolved_image_only_exhibit',
      parseState: 'clean',
      blocks: [],
      visibleCharCount,
      hasImages: true,
      edgarUrl: exhibit.edgarUrl,
    };
  }

  const blocks: ExhibitBlock[] = (text === '' ? [] : text.split('\n\n')).map((blockText, blockIndex) => ({
    id: formatExhibitBlockId(exhibit.accession, exhibit.exhibitSeq, 0, blockIndex),
    filingAccession: exhibit.accession,
    exhibitSeq: exhibit.exhibitSeq,
    pageNum: 0,
    blockIndex,
    text: blockText,
    sha256: sha256Buffer(Buffer.from(blockText, 'utf8')),
    parseQuality: 'local_clean',
  }));
  return { parseQuality: 'local_clean', parseState: 'clean', blocks, visibleCharCount, hasImages, edgarUrl: exhibit.edgarUrl };
}
