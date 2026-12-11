import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeForm13fBundle } from '../../../src/cli/ingest.ts';
import { mergeForm13fBundles } from '../../../src/db/builder.ts';
import { parseForm13fBundle } from '../../../src/ingest/13f/bundle-codec.ts';
import { Form13fBundleInputSchema, type Form13fFilingRawInput } from '../../../src/shared/contracts.ts';
import { sha256Buffer } from '../../../src/shared/hash.ts';

const PATH = 'raw/13f/test.json';
const LEGACY = await readFile(new URL('../../fixtures/phase4-13f.json', import.meta.url));

function syntheticFiling(managerCik: string, isSeedCohort: boolean): Form13fFilingRawInput {
  return {
    accessionNumber: `${managerCik}-26-000001`,
    managerCik,
    managerName: 'Crème 😀 {[]} "capital" \\',
    formType: '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    periodOfReport: '2026-09-30',
    filingDate: '2026-11-13',
    edgarAcceptanceTime: '2026-11-13T23:59:59.000Z',
    timestampPrecision: 'filing_date',
    amendmentNo: null,
    amendmentType: null,
    isConfidentialOmitted: 'N',
    tableEntryTotal: 1,
    tableValueTotal: 1000,
    sourceUrl: 'https://example.org/13f',
    isSeedCohort,
    holdings: [{
      cusip: '000111222',
      nameOfIssuer: 'Acme',
      titleOfClass: 'COM',
      value: 1000,
      sshPrnamt: 100,
      sshPrnamtType: 'SH',
      putCall: null,
    }],
  };
}

describe('13F bundle decoding', () => {
  it('merges a native bundle with both cohort and peer filings when whole-buffer decoding fails', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-codec-'));
    try {
      const seed = syntheticFiling('0000000001', true);
      const peer = syntheticFiling('0000000002', false);
      const written = await writeForm13fBundle(dataDir, 'form13f-test', [peer, seed]);
      expect(written).toMatchObject({ filingCount: 2, seedFilingCount: 1 });

      const data = await readFile(written.path);
      const sha256 = sha256Buffer(data);
      expect(basename(written.path)).toBe(`form13f-test-${sha256}.json`);
      const expected = Form13fBundleInputSchema.parse(JSON.parse(data.toString('utf8')));
      expect(expected.filings).toEqual([seed, peer]);
      const maxValueBytes = Math.max(...expected.filings.map((filing) => Buffer.byteLength(JSON.stringify(filing))));
      expect(data.length).toBeGreaterThan(maxValueBytes);
      const originalToString = data.toString.bind(data);
      vi.spyOn(data, 'toString').mockImplementation((encoding, start = 0, end = data.length) => {
        if (end - start > maxValueBytes) throw new RangeError('Simulated Node string limit');
        return originalToString(encoding, start, end);
      });

      expect(() => JSON.parse(data.toString('utf8'))).toThrow('Simulated Node string limit');
      const path = relative(dataDir, written.path);
      expect(parseForm13fBundle(path, data, maxValueBytes)).toEqual(expected);
      expect(mergeForm13fBundles(
        [{ kind: 'raw', path, sha256, bytes: data.length }],
        new Map([[path, data]]),
      ).filings).toEqual([seed, peer]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('matches legacy parsing for pretty-printed bundles including every optional array', () => {
    expect(LEGACY.length).toBeGreaterThan(4096);
    const expected = Form13fBundleInputSchema.parse(JSON.parse(LEGACY.toString('utf8')));
    expect(parseForm13fBundle(PATH, LEGACY, 4096)).toEqual(expected);
  });

  it('preserves JSON key escaping, last-key-wins behavior and schema defaults', () => {
    const filing = { ...syntheticFiling('0000000001', true), isSeedCohort: undefined };
    const json = String.raw`{
      "filings": [null],
      "unknown": [{"nested": [null, ",]}", true, -1.23e+4]}],
      "__proto__": {"schemaVersion": "ignored"},
      "f\u0069lings": [${JSON.stringify(filing)}]
    }`;
    expect(parseForm13fBundle(PATH, Buffer.from(json))).toEqual({
      filings: [{ ...filing, isSeedCohort: true }],
    });
  });

  it('reports an oversized individual filing with the input path', () => {
    const filing = JSON.stringify(syntheticFiling('0000000001', true));
    const data = Buffer.from(`{"filings":[${filing}]}`);
    const maxValueBytes = Buffer.byteLength(filing) - 1;
    expect(() => parseForm13fBundle(PATH, data, maxValueBytes)).toThrow(
      new RegExp(`raw/13f/test\\.json: .*exceeds the ${maxValueBytes}-byte decode limit`),
    );
  });

  it.each([
    '',
    '{"filings":[]',
    '{"filings":[]}, {"filings":[]}',
    '{"filings":[],}',
    '{"filings":[null,]}',
    '{"filings":[null null]}',
    '{"filings":[] "optional":[]}',
    '{"optional":[{"nested":true,}],"filings":[]}',
    '{"optional":"unterminated',
  ])('rejects malformed JSON %j', (json) => {
    expect(() => parseForm13fBundle(PATH, Buffer.from(json))).toThrow(`Invalid JSON in build input ${PATH}`);
  });

  it.each([
    'null',
    '{}',
    '{"filings":{}}',
    '{"filings":[{"holdings":[]}]}',
    '{"filings":[],"form4PriceAnchors":[{"pricePerShare":0}]}',
  ])('rejects schema-invalid JSON %j', (json) => {
    expect(() => parseForm13fBundle(PATH, Buffer.from(json))).toThrow(`Build input ${PATH} failed validation`);
  });
});
