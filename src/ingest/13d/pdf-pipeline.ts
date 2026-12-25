/**
 * Schedule 13D PDF exhibit pipeline: local LiteParse first, LlamaParse v2 escalation only for
 * pages LiteParse flags as scanned (`needsOcr`) or complex-layout, and a non-poisoning,
 * content-addressed disk cache:
 *
 *   <cacheDir>/<pdf_sha256>/<parser_config_digest>.{clean,degraded,rejected_4xx}.json
 *
 * - `.clean.json` is reused as-is (no LiteParse, no cloud calls).
 * - `.rejected_4xx.json` is terminal: never re-uploaded until someone deletes it.
 * - `.degraded.json` (transient cloud failure) is retried on every run and replaced by
 *   `.clean.json` once the cloud succeeds.
 *
 * Block IDs are page-scoped (`<filingAccession>-<exhibitSeq>-p<pageNum>-b<blockIndex>`) and
 * re-stamped on every cache read, so the same PDF bytes cited by any filing get that filing's IDs.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LiteParse } from '@llamaindex/liteparse';
import { APIError, LlamaCloud, toFile, type Uploadable } from '@llamaindex/llama-cloud';
import { PollingError, PollingTimeoutError } from '@llamaindex/llama-cloud/core/polling';
import {
  ParsedExhibitArtifactSchema,
  type ExhibitBlock,
  type ExhibitPageResult,
  type ExhibitParseQuality,
  type ExhibitParseState,
  type ParsedExhibitArtifact,
} from '../../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../../shared/hash.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const LITEPARSE_VERSION = '2.22.0';
export const PDF_MAX_BYTES = 25_000_000;
export const PDF_MAX_PAGES = 150;
export const PDF_PARSE_TIMEOUT_MS = 30_000;
export const LLAMA_CLOUD_TIER = 'cost_effective' as const;
export const LLAMA_CLOUD_VERSION = '2026-11-09' as const;
export const PARSED_EXHIBIT_SCHEMA_VERSION = '1';
export const DEFAULT_PARSED_EXHIBITS_CACHE_DIR = 'data/cache/parsed-exhibits';

/** Exact options the default pooled LiteParse instance is constructed with. */
export const LITEPARSE_CONSTRUCTOR_OPTIONS = Object.freeze({
  ocrEnabled: false,
  extractBlocks: true,
  includeComplexity: true,
  poolSize: 1,
  parseTimeoutMs: PDF_PARSE_TIMEOUT_MS,
  maxPages: PDF_MAX_PAGES,
});

const DEFAULT_CLOUD_POLLING = Object.freeze({ pollingInterval: 2, timeout: 300 });

// ---------------------------------------------------------------------------
// Structural adapter types (the real SDK objects satisfy these; tests inject fakes)
// ---------------------------------------------------------------------------

export interface LiteParseBlockLike {
  kind: string;
  text?: string;
  lines?: readonly string[];
  header?: ReadonlyArray<{ text: string }>;
  rows?: ReadonlyArray<ReadonlyArray<{ text: string }>>;
}

export interface LiteParsePageLike {
  /** 1-based source page number. */
  pageNum: number;
  text?: string;
  blocks?: readonly LiteParseBlockLike[];
  complexity?: { needsOcr: boolean; layout?: { isComplex: boolean } };
}

export interface LiteParseResultLike {
  totalPages: number;
  pages: readonly LiteParsePageLike[];
  pageErrors?: ReadonlyArray<{ pageNum: number; message: string }>;
}

export interface LiteParseAdapter {
  parse(input: Buffer | Uint8Array): Promise<LiteParseResultLike>;
  close?(): void | Promise<void>;
}

type LlamaParseGetResponse = Awaited<ReturnType<LlamaCloud['parsing']['waitForCompletion']>>;
export type CloudParseResponse = Pick<LlamaParseGetResponse, 'items' | 'markdown' | 'text'>;

export interface CloudParseCreateParams {
  file_id: string;
  tier: typeof LLAMA_CLOUD_TIER;
  version: typeof LLAMA_CLOUD_VERSION;
  page_ranges: { target_pages: string };
}

export interface CloudPollingOptions {
  /** Seconds between polls. */
  pollingInterval?: number;
  /** Seconds before `PollingTimeoutError`. */
  timeout?: number;
}

export interface LlamaCloudClientLike {
  files: {
    create(params: { file: Uploadable; purpose: string }): PromiseLike<{ id: string }>;
    delete(fileId: string): PromiseLike<unknown>;
  };
  parsing: {
    create(params: CloudParseCreateParams): PromiseLike<{ id: string }>;
    waitForCompletion(
      jobId: string,
      query: { expand: string[] },
      options: CloudPollingOptions,
    ): Promise<CloudParseResponse>;
    delete(jobId: string): PromiseLike<unknown>;
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** LlamaParse permanently rejected the exhibit (HTTP 400, 413, 415 or 422). Never auto-retried. */
export class PermanentCloudRejectionError extends Error {
  override readonly name = 'PermanentCloudRejectionError';
  readonly artifact: ParsedExhibitArtifact;
  readonly status: number | null;
  readonly cachePath: string;

  constructor(artifact: ParsedExhibitArtifact, status: number | null, cachePath: string) {
    super(
      `LlamaParse permanently rejected PDF ${artifact.pdfSha256} (${artifact.errorMessage ?? 'no message'}). ` +
        `Delete ${cachePath} to retry.`,
    );
    this.artifact = artifact;
    this.status = status;
    this.cachePath = cachePath;
  }
}

// ---------------------------------------------------------------------------
// Canonical text, table serialization and block IDs
// ---------------------------------------------------------------------------

/**
 * Canonical whitespace: CRLF → LF, Unicode spaces/tabs → one space, zero-width characters
 * dropped, each line trimmed, blank lines removed. Line breaks are kept so tables stay tables.
 */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[​-‍⁠﻿]/g, '')
    .split('\n')
    .map((line) => line.replace(/[\s   -   　]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

type TableCell = { text: string } | string | number | null | undefined;

/** A LiteParse layout block or a LlamaParse structured item, as far as text extraction needs. */
export interface SerializableBlock {
  kind?: string;
  type?: string;
  text?: string;
  lines?: readonly string[];
  header?: readonly TableCell[];
  rows?: ReadonlyArray<readonly TableCell[]>;
  md?: string;
  csv?: string;
  value?: string;
}

function cellText(cell: TableCell): string {
  const raw = cell !== null && typeof cell === 'object' ? cell.text : cell == null ? '' : String(cell);
  return raw.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function markdownTable(header: readonly TableCell[] | undefined, rows: ReadonlyArray<readonly TableCell[]>): string {
  const all = header && header.length > 0 ? [header, ...rows] : [...rows];
  const width = Math.max(0, ...all.map((row) => row.length));
  if (width === 0) return '';
  const line = (row: readonly TableCell[]) =>
    `| ${Array.from({ length: width }, (_, i) => cellText(row[i])).join(' | ')} |`;
  const [head, ...body] = all as [readonly TableCell[], ...Array<readonly TableCell[]>];
  return [line(head), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.map(line)].join('\n');
}

/**
 * Serializes table-like blocks to canonical markdown/text: LiteParse `table` (`header`/`rows`),
 * LiteParse `code`/`grid_fallback` (`lines`), or a LlamaParse item (`rows` → `md` → `csv` → `value`).
 * Returns undefined when the block carries no serializable content.
 */
export function serializeTableMarkdown(block: SerializableBlock): string | undefined {
  if (block.rows && block.rows.length > 0) {
    const table = markdownTable(block.header, block.rows);
    if (table) return table;
  } else if (block.header && block.header.length > 0) {
    const table = markdownTable(block.header, []);
    if (table) return table;
  }
  if (block.lines && block.lines.length > 0) return block.lines.join('\n');
  if (typeof block.md === 'string') return block.md;
  if (typeof block.csv === 'string') return block.csv;
  if (typeof block.value === 'string') return block.value;
  return undefined;
}

/** `canonicalText = normalizeWhitespace(block.text ?? serializeTableMarkdown(block) ?? '')`. */
export function canonicalBlockText(block: SerializableBlock): string {
  return normalizeWhitespace(block.text ?? serializeTableMarkdown(block) ?? '');
}

export function exhibitBlockId(filingAccession: string, exhibitSeq: string, pageNum: number, blockIndex: number): string {
  return `${filingAccession}-${exhibitSeq}-p${pageNum}-b${blockIndex}`;
}

/** SHA-256 of `canonicalJson(blocks.map(({ id, sha256 }) => ({ id, sha256 })))`, order preserved. */
export function computeResolvedExhibitsDigest(blocks: ReadonlyArray<Pick<ExhibitBlock, 'id' | 'sha256'>>): string {
  const json = canonicalJson(blocks.map(({ id, sha256 }) => ({ id, sha256 })));
  return sha256Buffer(Buffer.from(json, 'utf8'));
}

export function computeParserConfigDigest(cloudEnabled: boolean): string {
  return sha256String(
    canonicalJson({
      liteparseVersion: LITEPARSE_VERSION,
      ocrEnabled: false,
      extractBlocks: true,
      cloudEnabled,
      tier: LLAMA_CLOUD_TIER,
      cloudVersion: LLAMA_CLOUD_VERSION,
    }),
  );
}

/** Re-stamps block IDs/provenance for the filing that references these (content-addressed) bytes. */
export function rebindArtifactBlocks(
  artifact: ParsedExhibitArtifact,
  filingAccession: string,
  exhibitSeq: string,
): ParsedExhibitArtifact {
  return {
    ...artifact,
    blocks: artifact.blocks.map((block) => ({
      ...block,
      id: exhibitBlockId(filingAccession, exhibitSeq, block.pageNum, block.blockIndex),
      filingAccession,
      exhibitSeq,
    })),
  };
}

// ---------------------------------------------------------------------------
// Page → block extraction
// ---------------------------------------------------------------------------

interface PageDraft {
  pageNum: number;
  needsOcr: boolean;
  isComplexLayout: boolean;
  parseQuality: ExhibitParseQuality;
  /** Canonical, non-empty texts in native reading order. */
  texts: string[];
}

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n[^\S\n]*\n/)
    .map(normalizeWhitespace)
    .filter((t) => t.length > 0);
}

/** LiteParse page → canonical texts in `page.blocks[]` order (never re-sorted). */
function liteParseTexts(page: LiteParsePageLike): string[] {
  if (!page.blocks) return paragraphsOf(page.text ?? '');
  return page.blocks.map((block) => canonicalBlockText(block)).filter((t) => t.length > 0);
}

type CloudItem = NonNullable<CloudParseResponse['items']>['pages'][number] extends infer P
  ? P extends { items: Array<infer I> }
    ? I
    : never
  : never;

function cloudItemText(item: CloudItem): string {
  switch (item.type) {
    case 'header':
    case 'footer':
    case 'image':
      return ''; // page chrome / pictures carry no citable text
    case 'link':
      return normalizeWhitespace(item.text);
    case 'table':
    case 'list':
      return canonicalBlockText({ ...item, text: undefined } as SerializableBlock);
    default:
      // text/heading/code: plain `value`, matching LiteParse's plain block text (no `##` markup)
      // (`type` is optional in the SDK, so untyped items are recognized by shape)
      if ('value' in item && typeof item.value === 'string') return normalizeWhitespace(item.value);
      if ('rows' in item || 'ordered' in item) return canonicalBlockText({ ...item, text: undefined } as SerializableBlock);
      if ('url' in item && 'text' in item) return normalizeWhitespace(item.text);
      return ''; // untyped header/footer/image
  }
}

/**
 * Cloud page → canonical texts, from `items.pages` → `markdown.pages` → `text.pages`.
 * Returns undefined when the cloud has no successful result for that page.
 */
function cloudPageTexts(response: CloudParseResponse, pageNum: number): string[] | undefined {
  const itemsPage = response.items?.pages.find((p) => p.page_number === pageNum);
  if (itemsPage && itemsPage.success) {
    return itemsPage.items.map(cloudItemText).filter((t) => t.length > 0);
  }
  const mdPage = response.markdown?.pages.find((p) => p.page_number === pageNum);
  if (mdPage && mdPage.success) return paragraphsOf(mdPage.markdown);
  const textPage = response.text?.pages.find((p) => p.page_number === pageNum);
  if (textPage) return paragraphsOf(textPage.text);
  return undefined;
}

/** Local-only treatment of a page (also the transient-failure fallback). */
function localPageDraft(page: LiteParsePageLike): PageDraft {
  const needsOcr = page.complexity?.needsOcr === true;
  const isComplexLayout = page.complexity?.layout?.isComplex === true;
  if (needsOcr) return { pageNum: page.pageNum, needsOcr, isComplexLayout, parseQuality: 'unresolved_scanned_page', texts: [] };
  return {
    pageNum: page.pageNum,
    needsOcr,
    isComplexLayout,
    parseQuality: isComplexLayout ? 'local_complex_layout_fallback' : 'local_clean',
    texts: liteParseTexts(page),
  };
}

const QUALITY_SEVERITY: ExhibitParseQuality[] = [
  'local_clean',
  'cloud_clean',
  'local_complex_layout_fallback',
  'unresolved_scanned_page',
];

function exhibitQuality(pages: readonly PageDraft[]): ExhibitParseQuality {
  if (pages.length > 0 && pages.every((p) => p.parseQuality === 'unresolved_scanned_page')) {
    return 'unresolved_image_only_exhibit';
  }
  let worst: ExhibitParseQuality = 'local_clean';
  for (const page of pages) {
    if (QUALITY_SEVERITY.indexOf(page.parseQuality) > QUALITY_SEVERITY.indexOf(worst)) worst = page.parseQuality;
  }
  return worst;
}

// ---------------------------------------------------------------------------
// Cloud error classification
// ---------------------------------------------------------------------------

const PERMANENT_REJECTION_STATUSES = new Set([400, 413, 415, 422]);

/** HTTP status of a permanent document rejection (`400`/`413`/`415`/`422`), or null when transient/non-terminal. */
function permanentRejectionStatus(error: unknown): number | null {
  if (error instanceof PollingTimeoutError || error instanceof PollingError) return null;
  if (error instanceof APIError && typeof error.status === 'number') {
    return PERMANENT_REJECTION_STATUSES.has(error.status) ? error.status : null;
  }
  return null; // 401/402/403/408/429, 5xx, connection/timeout/abort and other network failures are non-terminal
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// ---------------------------------------------------------------------------
// Disk cache
// ---------------------------------------------------------------------------

type CacheKind = 'clean' | 'degraded' | 'rejected_4xx';

function cachePathFor(cacheDir: string, pdfSha256: string, digest: string, kind: CacheKind): string {
  return join(cacheDir, pdfSha256, `${digest}.${kind}.json`);
}

async function readCachedArtifact(path: string): Promise<ParsedExhibitArtifact | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = ParsedExhibitArtifactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null; // corrupt JSON: ignore and rebuild
  }
}

async function writeArtifactAtomic(
  path: string,
  artifact: ParsedExhibitArtifact,
  commit: (renameFile: () => Promise<void>) => Promise<void> = (renameFile) => renameFile(),
): Promise<void> {
  const validated = ParsedExhibitArtifactSchema.parse(artifact);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    await commit(() => rename(tmp, path));
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

function statusFromRejection(artifact: ParsedExhibitArtifact): number | null {
  const match = /HTTP (\d{3})/.exec(artifact.errorMessage ?? '');
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/** A real pooled LiteParse with {@link LITEPARSE_CONSTRUCTOR_OPTIONS}. Call `close()` when done. */
export function createDefaultLiteParse(): LiteParse {
  return new LiteParse({ ...LITEPARSE_CONSTRUCTOR_OPTIONS });
}

export interface ParseExhibitPdfOptions {
  pdfBuffer: Buffer | Uint8Array;
  filingAccession: string;
  exhibitSeq: string;
  /** Upload filename for LlamaParse. Default `<exhibitSeq>.pdf`. */
  filename?: string;
  /** Default `data/cache/parsed-exhibits` (resolved against cwd). */
  cacheDir?: string;
  /** For ingest, coordinates publication of live inputs with sample bootstrap. */
  commit?: (renameFile: () => Promise<void>) => Promise<void>;
  /**
   * An adapter instance (caller owns its lifecycle) or a factory (created per call, closed after
   * parsing). Default: {@link createDefaultLiteParse}.
   */
  liteParse?: LiteParseAdapter | (() => LiteParseAdapter);
  /** Injected LlamaCloud client. `null` disables cloud escalation even when an API key is set. */
  cloudClient?: LlamaCloudClientLike | null;
  /** Default `process.env.LLAMA_CLOUD_API_KEY`. */
  llamaCloudApiKey?: string;
  cloudPolling?: CloudPollingOptions;
  now?: () => Date;
}

export interface ParseExhibitPdfResult {
  artifact: ParsedExhibitArtifact;
  /** Cache file backing this artifact, or null for uncached withheld results. */
  cachePath: string | null;
  fromCache: boolean;
  resolvedExhibitsDigest: string;
}

export async function parseExhibitPdf(options: ParseExhibitPdfOptions): Promise<ParseExhibitPdfResult> {
  const { pdfBuffer, filingAccession, exhibitSeq } = options;
  const now = options.now ?? (() => new Date());
  const cacheDir = resolve(options.cacheDir ?? DEFAULT_PARSED_EXHIBITS_CACHE_DIR);
  const apiKey = options.llamaCloudApiKey ?? process.env.LLAMA_CLOUD_API_KEY;
  const cloudEnabled = options.cloudClient !== null && (options.cloudClient !== undefined || Boolean(apiKey));
  const parserConfigDigest = computeParserConfigDigest(cloudEnabled);
  const pdfSha256 = sha256Buffer(pdfBuffer);

  const baseArtifact = (fields: {
    parseState: ExhibitParseState;
    parseQuality: ExhibitParseQuality;
    totalPages: number | null;
    errorMessage?: string | null;
    pages?: ExhibitPageResult[];
    blocks?: ExhibitBlock[];
  }): ParsedExhibitArtifact => ({
    schemaVersion: PARSED_EXHIBIT_SCHEMA_VERSION,
    pdfSha256,
    parserConfigDigest,
    parseState: fields.parseState,
    totalPages: fields.totalPages,
    parseQuality: fields.parseQuality,
    errorMessage: fields.errorMessage ?? null,
    pages: fields.pages ?? [],
    blocks: fields.blocks ?? [],
    createdAt: now().toISOString(),
  });
  const result = (artifact: ParsedExhibitArtifact, cachePath: string | null, fromCache: boolean): ParseExhibitPdfResult => ({
    artifact,
    cachePath,
    fromCache,
    resolvedExhibitsDigest: computeResolvedExhibitsDigest(artifact.blocks),
  });

  // 1. Size guard before LiteParse/PDFium sees the bytes.
  if (pdfBuffer.byteLength > PDF_MAX_BYTES) {
    const artifact = baseArtifact({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_too_large',
      totalPages: null,
      errorMessage: `PDF is ${pdfBuffer.byteLength} bytes (limit ${PDF_MAX_BYTES})`,
    });
    return result(artifact, null, false);
  }

  // 2. Cache: clean → terminal rejection → (degraded: fall through and retry).
  const cleanPath = cachePathFor(cacheDir, pdfSha256, parserConfigDigest, 'clean');
  const degradedPath = cachePathFor(cacheDir, pdfSha256, parserConfigDigest, 'degraded');
  const rejectedPath = cachePathFor(cacheDir, pdfSha256, parserConfigDigest, 'rejected_4xx');

  const cachedClean = await readCachedArtifact(cleanPath);
  if (cachedClean) return result(rebindArtifactBlocks(cachedClean, filingAccession, exhibitSeq), cleanPath, true);
  const cachedRejected = await readCachedArtifact(rejectedPath);
  if (cachedRejected) {
    throw new PermanentCloudRejectionError(cachedRejected, statusFromRejection(cachedRejected), rejectedPath);
  }

  // 3. Local parse.
  let parsed: LiteParseResultLike;
  try {
    parsed = await runLiteParse(options.liteParse, pdfBuffer);
  } catch (error) {
    const artifact = baseArtifact({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_parse_failed',
      totalPages: null,
      errorMessage: errorMessageOf(error),
    });
    return result(artifact, null, false);
  }
  if (parsed.pageErrors && parsed.pageErrors.length > 0) {
    const artifact = baseArtifact({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_parse_failed',
      totalPages: parsed.totalPages,
      errorMessage: parsed.pageErrors.map((e) => `p${e.pageNum}: ${e.message}`).join('; '),
    });
    return result(artifact, null, false);
  }
  if (parsed.totalPages > PDF_MAX_PAGES) {
    // Never cite a truncated slice of an oversized exhibit.
    const artifact = baseArtifact({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_too_many_pages',
      totalPages: parsed.totalPages,
      errorMessage: `PDF has ${parsed.totalPages} pages (limit ${PDF_MAX_PAGES})`,
    });
    return result(artifact, null, false);
  }

  // 4. Per-page escalation decision.
  const hardPages = cloudEnabled
    ? parsed.pages
        .filter((p) => p.complexity?.needsOcr === true || p.complexity?.layout?.isComplex === true)
        .map((p) => p.pageNum)
    : [];

  const assemble = (drafts: PageDraft[], parseState: ExhibitParseState, errorMessage: string | null) => {
    const pages: ExhibitPageResult[] = [];
    const blocks: ExhibitBlock[] = [];
    for (const draft of drafts) {
      draft.texts.forEach((text, blockIndex) => {
        blocks.push({
          id: exhibitBlockId(filingAccession, exhibitSeq, draft.pageNum, blockIndex),
          filingAccession,
          exhibitSeq,
          pageNum: draft.pageNum,
          blockIndex,
          text,
          sha256: sha256String(text),
          parseQuality: draft.parseQuality,
        });
      });
      pages.push({
        pageNum: draft.pageNum,
        needsOcr: draft.needsOcr,
        isComplexLayout: draft.isComplexLayout,
        parseQuality: draft.parseQuality,
        blockCount: draft.texts.length,
      });
    }
    return baseArtifact({
      parseState,
      parseQuality: exhibitQuality(drafts),
      totalPages: parsed.totalPages,
      errorMessage,
      pages,
      blocks,
    });
  };

  const localDrafts = parsed.pages.map(localPageDraft);
  if (hardPages.length === 0) {
    const artifact = assemble(localDrafts, 'clean', null);
    await writeArtifactAtomic(cleanPath, artifact, options.commit);
    await rm(degradedPath, { force: true });
    return result(artifact, cleanPath, false);
  }

  // 5. LlamaParse v2 escalation for the hard pages only.
  const client = options.cloudClient ?? (new LlamaCloud({ apiKey }) satisfies LlamaCloudClientLike);
  let response: CloudParseResponse;
  try {
    response = await runCloudParse(client, {
      pdfBuffer,
      filename: options.filename ?? `${exhibitSeq}.pdf`,
      hardPages,
      polling: { ...DEFAULT_CLOUD_POLLING, ...options.cloudPolling },
    });
  } catch (error) {
    const status = permanentRejectionStatus(error);
    if (status !== null) {
      const artifact = baseArtifact({
        parseState: 'rejected_4xx',
        parseQuality: 'rejected_cloud_4xx',
        totalPages: parsed.totalPages,
        errorMessage: `LlamaParse HTTP ${status}: ${errorMessageOf(error)}`,
      });
      await writeArtifactAtomic(rejectedPath, artifact, options.commit);
      await rm(degradedPath, { force: true });
      throw new PermanentCloudRejectionError(artifact, status, rejectedPath);
    }
    const artifact = assemble(localDrafts, 'degraded_cloud_failed', errorMessageOf(error));
    await writeArtifactAtomic(degradedPath, artifact, options.commit);
    return result(artifact, degradedPath, false);
  }

  const hard = new Set(hardPages);
  const missingPages: number[] = [];
  const drafts = parsed.pages.map((page, index): PageDraft => {
    const local = localDrafts[index]!;
    if (!hard.has(page.pageNum)) return local;
    const texts = cloudPageTexts(response, page.pageNum);
    if (!texts) {
      missingPages.push(page.pageNum);
      return local;
    }
    return { ...local, parseQuality: 'cloud_clean', texts };
  });

  if (missingPages.length > 0) {
    // Partial cloud result: keep local fallbacks for the missing pages and retry next run.
    const artifact = assemble(
      drafts,
      'degraded_cloud_failed',
      `LlamaParse returned no result for page(s) ${missingPages.join(',')}`,
    );
    await writeArtifactAtomic(degradedPath, artifact, options.commit);
    return result(artifact, degradedPath, false);
  }

  const artifact = assemble(drafts, 'clean', null);
  await writeArtifactAtomic(cleanPath, artifact, options.commit);
  await rm(degradedPath, { force: true });
  return result(artifact, cleanPath, false);
}

async function runLiteParse(
  liteParse: ParseExhibitPdfOptions['liteParse'],
  pdfBuffer: Buffer | Uint8Array,
): Promise<LiteParseResultLike> {
  if (liteParse !== undefined && typeof liteParse !== 'function') return liteParse.parse(pdfBuffer);
  const lite: LiteParseAdapter = liteParse ? liteParse() : createDefaultLiteParse();
  try {
    return await lite.parse(pdfBuffer);
  } finally {
    await lite.close?.();
  }
}

async function runCloudParse(
  client: LlamaCloudClientLike,
  args: { pdfBuffer: Buffer | Uint8Array; filename: string; hardPages: number[]; polling: CloudPollingOptions },
): Promise<CloudParseResponse> {
  let fileId: string | undefined;
  let jobId: string | undefined;
  try {
    const file = await toFile(args.pdfBuffer, args.filename, { type: 'application/pdf' });
    fileId = (await client.files.create({ file, purpose: 'parse' })).id;
    jobId = (
      await client.parsing.create({
        file_id: fileId,
        tier: LLAMA_CLOUD_TIER,
        version: LLAMA_CLOUD_VERSION,
        page_ranges: { target_pages: args.hardPages.join(',') },
      })
    ).id;
    return await client.parsing.waitForCompletion(jobId, { expand: ['items', 'markdown', 'text'] }, args.polling);
  } finally {
    // Each cleanup is isolated: neither masks the primary error nor skips the other.
    if (jobId !== undefined) {
      try {
        await client.parsing.delete(jobId);
      } catch {
        /* best-effort */
      }
    }
    if (fileId !== undefined) {
      try {
        await client.files.delete(fileId);
      } catch {
        /* best-effort */
      }
    }
  }
}
