import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ParseTimeoutError } from '@llamaindex/liteparse';
import { APIError, BadRequestError, InternalServerError, RateLimitError } from '@llamaindex/llama-cloud';
import { PollingTimeoutError } from '@llamaindex/llama-cloud/core/polling';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LITEPARSE_CONSTRUCTOR_OPTIONS,
  PDF_MAX_BYTES,
  PermanentCloudRejectionError,
  computeParserConfigDigest,
  computeResolvedExhibitsDigest,
  normalizeWhitespace,
  parseExhibitPdf,
  serializeTableMarkdown,
  type CloudParseResponse,
  type LiteParseAdapter,
  type LiteParseResultLike,
  type LlamaCloudClientLike,
} from '../../../src/ingest/13d/pdf-pipeline.ts';
import { ParsedExhibitArtifactSchema } from '../../../src/shared/contracts.ts';
import { sha256Buffer, sha256String } from '../../../src/shared/hash.ts';

const ACCESSION = 'A1';
const SEQ = 'EX99.1';
const NOW = () => new Date('2026-12-06T00:00:00.000Z');

/** A minimal, valid one-page PDF (Helvetica text, correct xref offsets). */
function buildPdf(lines: string[]): Buffer {
  const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const content = ['BT', '/F1 12 Tf', '14 TL', '72 720 Td', ...lines.map((l) => `(${escape(l)}) Tj T*`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** p1 clean digital, p2 scanned (`needsOcr`), p3 complex table (`!needsOcr && layout.isComplex`). */
function threePageResult(): LiteParseResultLike {
  return {
    totalPages: 3,
    pageErrors: [],
    pages: [
      {
        pageNum: 1,
        complexity: { needsOcr: false, layout: { isComplex: false } },
        blocks: [
          { kind: 'rule' },
          { kind: 'heading', text: 'Exhibit 99.1   Letter to the Board' },
          { kind: 'figure' },
          { kind: 'paragraph', text: 'We urge the Board to  explore a sale.' },
        ],
      },
      { pageNum: 2, complexity: { needsOcr: true, layout: { isComplex: false } }, blocks: [] },
      {
        pageNum: 3,
        complexity: { needsOcr: false, layout: { isComplex: true } },
        blocks: [
          { kind: 'rule' },
          {
            kind: 'table',
            header: [{ text: 'Holder' }, { text: 'Shares' }],
            rows: [[{ text: 'Fund A' }, { text: '1,000' }]],
          },
          { kind: 'grid_fallback', lines: ['Date    Price', '1/2     $10'] },
        ],
      },
    ],
  };
}

function cloudResponse(): CloudParseResponse {
  return {
    items: {
      pages: [
        {
          success: true,
          page_number: 2,
          page_height: 792,
          page_width: 612,
          items: [
            { type: 'header', md: 'Confidential', items: [] },
            { type: 'text', md: 'Scanned letter, paragraph one.', value: 'Scanned letter,  paragraph one.' },
            { type: 'image', md: '![](img.png)', url: 'img.png', caption: '' },
            { type: 'heading', md: '## Our Demands', value: 'Our Demands', level: 2 },
          ],
        },
        {
          success: true,
          page_number: 3,
          page_height: 792,
          page_width: 612,
          items: [{ type: 'table', md: '', csv: '', html: '', rows: [['Holder', 'Shares'], ['Fund A', 1000]] }],
        },
      ],
    },
  };
}

function fakeLite(result: LiteParseResultLike = threePageResult()) {
  const lite = { parse: vi.fn(async () => result), close: vi.fn() } satisfies LiteParseAdapter;
  const factory = vi.fn(() => lite);
  return { lite, factory };
}

function fakeCloud(wait: () => Promise<CloudParseResponse> = async () => cloudResponse()) {
  const client = {
    files: {
      create: vi.fn(async () => ({ id: 'file-1' })),
      delete: vi.fn(async () => undefined),
    },
    parsing: {
      create: vi.fn(async () => ({ id: 'job-1' })),
      waitForCompletion: vi.fn(wait),
      delete: vi.fn(async () => ({})),
    },
  } satisfies LlamaCloudClientLike;
  return client;
}

const PDF = Buffer.from('%PDF-1.4 fake three-page fixture bytes');
const PDF_SHA = sha256Buffer(PDF);

let cacheDir: string;
beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'pdf-pipeline-'));
});
afterEach(async () => {
  await rm(cacheDir, { recursive: true, force: true });
});

function cacheFile(cloudEnabled: boolean, kind: 'clean' | 'degraded' | 'rejected_4xx'): string {
  return join(cacheDir, PDF_SHA, `${computeParserConfigDigest(cloudEnabled)}.${kind}.json`);
}

describe('canonical text helpers', () => {
  it('normalizes whitespace per line and keeps line breaks', () => {
    expect(normalizeWhitespace(' a \tb \r\n\r\n  c​ ')).toBe('a b\nc');
  });

  it('serializes LiteParse and LlamaParse tables to markdown', () => {
    expect(serializeTableMarkdown({ kind: 'table', header: [{ text: 'A|B' }], rows: [[{ text: ' 1 ' }]] })).toBe(
      '| A\\|B |\n| --- |\n| 1 |',
    );
    expect(serializeTableMarkdown({ type: 'table', rows: [['x', 'y'], [1, null]], md: 'ignored' })).toBe(
      '| x | y |\n| --- | --- |\n| 1 |  |',
    );
    expect(serializeTableMarkdown({ kind: 'code', lines: ['a', 'b'] })).toBe('a\nb');
    expect(serializeTableMarkdown({ kind: 'figure' })).toBeUndefined();
  });

  it('digests parser config and resolved blocks deterministically', () => {
    expect(computeParserConfigDigest(true)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeParserConfigDigest(true)).not.toBe(computeParserConfigDigest(false));
    const a = { id: 'x-p1-b0', sha256: sha256String('a') };
    const b = { id: 'x-p1-b1', sha256: sha256String('b') };
    expect(computeResolvedExhibitsDigest([a, b])).toBe(
      sha256Buffer(Buffer.from(`[{"id":"x-p1-b0","sha256":"${a.sha256}"},{"id":"x-p1-b1","sha256":"${b.sha256}"}]`)),
    );
    expect(computeResolvedExhibitsDigest([a, b])).not.toBe(computeResolvedExhibitsDigest([b, a]));
  });
});

describe('real @llamaindex/liteparse@2.22.0', () => {
  it('pins the pooled constructor options', () => {
    expect(LITEPARSE_CONSTRUCTOR_OPTIONS).toEqual({
      ocrEnabled: false,
      extractBlocks: true,
      includeComplexity: true,
      poolSize: 1,
      parseTimeoutMs: 30_000,
      maxPages: 150,
    });
  });

  it('parses a generated 1-page PDF with the default pooled instance', { timeout: 60_000 }, async () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `Item 4 line ${i}: The Reporting Persons acquired the Shares for investment purposes.`,
    );
    const { artifact } = await parseExhibitPdf({
      pdfBuffer: buildPdf(lines),
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      now: NOW,
    });

    expect(artifact.parseState).toBe('clean');
    expect(artifact.totalPages).toBe(1);
    expect(artifact.pages).toEqual([
      { pageNum: 1, needsOcr: false, isComplexLayout: false, parseQuality: 'local_clean', blockCount: artifact.blocks.length },
    ]);
    expect(artifact.blocks.length).toBeGreaterThan(0);
    expect(artifact.blocks[0]).toMatchObject({ id: 'A1-EX99.1-p1-b0', pageNum: 1, blockIndex: 0, parseQuality: 'local_clean' });
    expect(artifact.blocks[0]!.text).toContain('Item 4 line 0: The Reporting Persons acquired the Shares');
  });
});

describe('3-page exhibit (clean / scanned / complex table)', () => {
  it('escalates only p2,p3 to LlamaParse and caches the clean result', async () => {
    const { lite, factory } = fakeLite();
    const cloud = fakeCloud();
    const run1 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: factory,
      cloudClient: cloud,
      now: NOW,
    });

    expect(lite.parse).toHaveBeenCalledTimes(1);
    expect(lite.close).toHaveBeenCalledTimes(1);
    expect(cloud.files.create).toHaveBeenCalledWith({ file: expect.any(File), purpose: 'parse' });
    expect(cloud.parsing.create).toHaveBeenCalledWith({
      file_id: 'file-1',
      tier: 'cost_effective',
      version: '2026-11-09',
      page_ranges: { target_pages: '2,3' },
    });
    expect(cloud.parsing.waitForCompletion).toHaveBeenCalledWith(
      'job-1',
      { expand: ['items', 'markdown', 'text'] },
      expect.any(Object),
    );
    expect(cloud.parsing.delete).toHaveBeenCalledWith('job-1');
    expect(cloud.files.delete).toHaveBeenCalledWith('file-1');

    const { artifact } = run1;
    expect(artifact.parseState).toBe('clean');
    expect(artifact.pages.map((p) => [p.pageNum, p.parseQuality, p.blockCount])).toEqual([
      [1, 'local_clean', 2],
      [2, 'cloud_clean', 2],
      [3, 'cloud_clean', 1],
    ]);
    expect(artifact.blocks.map((b) => [b.id, b.parseQuality, b.text])).toEqual([
      ['A1-EX99.1-p1-b0', 'local_clean', 'Exhibit 99.1 Letter to the Board'],
      ['A1-EX99.1-p1-b1', 'local_clean', 'We urge the Board to explore a sale.'],
      ['A1-EX99.1-p2-b0', 'cloud_clean', 'Scanned letter, paragraph one.'],
      ['A1-EX99.1-p2-b1', 'cloud_clean', 'Our Demands'],
      ['A1-EX99.1-p3-b0', 'cloud_clean', '| Holder | Shares |\n| --- | --- |\n| Fund A | 1000 |'],
    ]);
    for (const block of artifact.blocks) expect(block.sha256).toBe(sha256String(block.text));
    expect(run1.resolvedExhibitsDigest).toBe(
      computeResolvedExhibitsDigest(artifact.blocks.map(({ id, sha256 }) => ({ id, sha256 }))),
    );
    expect(run1.cachePath).toBe(cacheFile(true, 'clean'));
    expect(ParsedExhibitArtifactSchema.parse(JSON.parse(await readFile(cacheFile(true, 'clean'), 'utf8')))).toEqual(
      artifact,
    );

    // Run 2: cache hit, zero LiteParse / cloud calls, block IDs re-stamped for another filing.
    const second = fakeLite();
    const cloud2 = fakeCloud();
    const run2 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: 'B2',
      exhibitSeq: 'EX99.3',
      cacheDir,
      liteParse: second.factory,
      cloudClient: cloud2,
    });
    expect(run2.fromCache).toBe(true);
    expect(second.factory).not.toHaveBeenCalled();
    expect(cloud2.files.create).not.toHaveBeenCalled();
    expect(cloud2.parsing.create).not.toHaveBeenCalled();
    expect(run2.artifact.blocks.map((b) => b.id)).toEqual([
      'B2-EX99.3-p1-b0',
      'B2-EX99.3-p1-b1',
      'B2-EX99.3-p2-b0',
      'B2-EX99.3-p2-b1',
      'B2-EX99.3-p3-b0',
    ]);
    expect(run2.artifact.blocks.every((b) => b.filingAccession === 'B2' && b.exhibitSeq === 'EX99.3')).toBe(true);
  });

  it('without LLAMA_CLOUD_API_KEY: p2 unresolved, p3 keeps LiteParse table blocks as complex fallback', async () => {
    expect(process.env.LLAMA_CLOUD_API_KEY).toBeUndefined();
    const { lite } = fakeLite();
    const { artifact, cachePath } = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: lite,
      now: NOW,
    });

    expect(lite.close).not.toHaveBeenCalled(); // caller-owned instance
    expect(cachePath).toBe(cacheFile(false, 'clean'));
    expect(artifact.parseState).toBe('clean');
    expect(artifact.parseQuality).toBe('unresolved_scanned_page');
    expect(artifact.pages.map((p) => [p.pageNum, p.parseQuality, p.blockCount])).toEqual([
      [1, 'local_clean', 2],
      [2, 'unresolved_scanned_page', 0],
      [3, 'local_complex_layout_fallback', 2],
    ]);
    expect(artifact.blocks.filter((b) => b.pageNum === 2)).toEqual([]);
    expect(artifact.blocks.filter((b) => b.pageNum === 3).map((b) => [b.id, b.parseQuality, b.text])).toEqual([
      ['A1-EX99.1-p3-b0', 'local_complex_layout_fallback', '| Holder | Shares |\n| --- | --- |\n| Fund A | 1,000 |'],
      ['A1-EX99.1-p3-b1', 'local_complex_layout_fallback', 'Date Price\n1/2 $10'],
    ]);
  });
});

describe('transient cloud failure → recovery', () => {
  it('writes .degraded.json on PollingTimeoutError, then promotes to .clean.json on retry', async () => {
    const cloud1 = fakeCloud(async () => {
      throw new PollingTimeoutError('job-1 did not finish in 300s');
    });
    cloud1.parsing.delete.mockRejectedValueOnce(new Error('delete failed')); // must not skip files.delete
    const run1 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud1,
      now: NOW,
    });

    expect(run1.artifact.parseState).toBe('degraded_cloud_failed');
    expect(run1.artifact.errorMessage).toContain('PollingTimeoutError');
    expect(run1.artifact.pages.map((p) => p.parseQuality)).toEqual([
      'local_clean',
      'unresolved_scanned_page',
      'local_complex_layout_fallback',
    ]);
    expect(run1.artifact.blocks.find((b) => b.pageNum === 3)?.id).toBe('A1-EX99.1-p3-b0');
    expect(cloud1.parsing.delete).toHaveBeenCalledWith('job-1');
    expect(cloud1.files.delete).toHaveBeenCalledWith('file-1');
    expect(existsSync(cacheFile(true, 'degraded'))).toBe(true);
    expect(existsSync(cacheFile(true, 'clean'))).toBe(false);

    const cloud2 = fakeCloud();
    const run2 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud2,
      now: NOW,
    });
    expect(cloud2.files.create).toHaveBeenCalledTimes(1);
    expect(run2.artifact.parseState).toBe('clean');
    expect(existsSync(cacheFile(true, 'clean'))).toBe(true);
    expect(existsSync(cacheFile(true, 'degraded'))).toBe(false);

    const cloud3 = fakeCloud();
    const lite3 = fakeLite();
    const run3 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: lite3.factory,
      cloudClient: cloud3,
    });
    expect(run3.fromCache).toBe(true);
    expect(run3.artifact).toEqual(run2.artifact);
    expect(lite3.factory).not.toHaveBeenCalled();
    expect(cloud3.files.create).not.toHaveBeenCalled();
    expect(cloud3.parsing.waitForCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['429', () => new RateLimitError(429, undefined, 'slow down', new Headers())],
    ['503', () => new InternalServerError(503, undefined, 'unavailable', new Headers())],
  ])('treats HTTP %s as transient', async (_label, makeError) => {
    const cloud = fakeCloud();
    cloud.parsing.create.mockRejectedValueOnce(makeError());
    const { artifact } = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud,
    });
    expect(artifact.parseState).toBe('degraded_cloud_failed');
    expect(cloud.parsing.delete).not.toHaveBeenCalled(); // no job was created
    expect(cloud.files.delete).toHaveBeenCalledWith('file-1');
    expect(existsSync(cacheFile(true, 'degraded'))).toBe(true);
  });
});

describe('permanent 4xx rejection', () => {
  it('throws PermanentCloudRejectionError, writes .rejected_4xx.json and never re-uploads', async () => {
    const cloud1 = fakeCloud();
    cloud1.parsing.create.mockRejectedValueOnce(new BadRequestError(400, { detail: 'bad pdf' }, 'bad pdf', new Headers()));
    const error1 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud1,
      now: NOW,
    }).catch((e: unknown) => e);

    expect(error1).toBeInstanceOf(PermanentCloudRejectionError);
    const rejection = error1 as PermanentCloudRejectionError;
    expect(rejection.status).toBe(400);
    expect(rejection.artifact).toMatchObject({ parseState: 'rejected_4xx', parseQuality: 'rejected_cloud_4xx', blocks: [] });
    expect(rejection.artifact.errorMessage).toContain('HTTP 400');
    expect(cloud1.files.delete).toHaveBeenCalledWith('file-1');
    expect(existsSync(cacheFile(true, 'rejected_4xx'))).toBe(true);

    const cloud2 = fakeCloud();
    const lite2 = fakeLite();
    const error2 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: lite2.factory,
      cloudClient: cloud2,
    }).catch((e: unknown) => e);
    expect(error2).toBeInstanceOf(PermanentCloudRejectionError);
    expect((error2 as PermanentCloudRejectionError).status).toBe(400);
    expect(cloud2.files.create).not.toHaveBeenCalled();
    expect(cloud2.parsing.create).not.toHaveBeenCalled();
    expect(lite2.factory).not.toHaveBeenCalled();
  });

  it('treats auth/quota/timeout 4xx (401/408) as non-terminal degraded instead of poisoning .rejected_4xx.json (S5)', async () => {
    const cloud1 = fakeCloud();
    cloud1.parsing.create.mockRejectedValueOnce(new APIError(401, { detail: 'invalid api key' }, 'invalid api key', new Headers()));
    const run1 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud1,
    });
    expect(run1.artifact.parseState).toBe('degraded_cloud_failed');
    expect(existsSync(cacheFile(true, 'degraded'))).toBe(true);
    expect(existsSync(cacheFile(true, 'rejected_4xx'))).toBe(false);

    // Once credentials are fixed, run 2 recovers to .clean.json.
    const cloud2 = fakeCloud();
    const run2 = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite().lite,
      cloudClient: cloud2,
    });
    expect(run2.artifact.parseState).toBe('clean');
    expect(existsSync(cacheFile(true, 'clean'))).toBe(true);
    expect(existsSync(cacheFile(true, 'degraded'))).toBe(false);
  });
});

describe('pre-checks and guardrails', () => {
  it('withholds PDFs over 25 MB without touching LiteParse', async () => {
    const { factory } = fakeLite();
    const { artifact, cachePath } = await parseExhibitPdf({
      pdfBuffer: Buffer.alloc(PDF_MAX_BYTES + 1),
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: factory,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(cachePath).toBeNull();
    expect(artifact).toMatchObject({ parseState: 'withheld', parseQuality: 'withheld_exhibit_too_large', blocks: [] });
  });

  it('withholds the whole exhibit when totalPages > 150', async () => {
    const result = threePageResult();
    const { artifact } = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite({ ...result, totalPages: 151 }).lite,
      cloudClient: fakeCloud(),
    });
    expect(artifact).toMatchObject({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_too_many_pages',
      totalPages: 151,
      blocks: [],
    });
  });

  it('withholds on ParseTimeoutError and on page errors', async () => {
    const { lite, factory } = fakeLite();
    lite.parse.mockRejectedValueOnce(new ParseTimeoutError('parse timed out', '<42 bytes>', 30_000));
    const timedOut = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: factory,
    });
    expect(lite.close).toHaveBeenCalledTimes(1);
    expect(timedOut.artifact).toMatchObject({
      parseState: 'withheld',
      parseQuality: 'withheld_exhibit_parse_failed',
      blocks: [],
    });

    const withPageErrors = await parseExhibitPdf({
      pdfBuffer: PDF,
      filingAccession: ACCESSION,
      exhibitSeq: SEQ,
      cacheDir,
      liteParse: fakeLite({ ...threePageResult(), pageErrors: [{ pageNum: 2, message: 'bad xref' }] }).lite,
    });
    expect(withPageErrors.artifact).toMatchObject({ parseQuality: 'withheld_exhibit_parse_failed', blocks: [] });
    expect(withPageErrors.artifact.errorMessage).toContain('p2: bad xref');
  });
});
