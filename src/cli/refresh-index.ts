import { z } from 'zod';
import { buildQuarterlyMasterIdxUrl, FORM4_FORMS, FORM13F_FORMS, SCHEDULE_13D_FORMS } from '../sec/edgar-index.ts';
import { SecFetcher } from '../sec/fetcher.ts';
import type { MasterIdxEntry } from '../sec/edgar-index.ts';
import { quarterNumber } from './refresh-state.ts';

const INDEX_HEADER = 'CIK|Company Name|Form Type|Date Filed|Filename';
const RELEVANT_FORMS = new Set([...SCHEDULE_13D_FORMS, ...FORM4_FORMS, ...FORM13F_FORMS]);
const INDEX_DATE = z.iso.date();
const FILTERED_INDEX = 'refresh:master.idx';

export class IncompleteSecResponseError extends Error {}

function validateIndex(text: string, expectedLength: string | null, requestedQuarter: number): void {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((line) => line.trim() === INDEX_HEADER);
  const divider = lines.findIndex((line, index) => index > header && /^-{5,}\s*$/.test(line));
  if (header < 0 || divider < 0 || !text.endsWith('\n')
    || (expectedLength !== null && Buffer.byteLength(text) !== Number(expectedLength))) {
    throw new IncompleteSecResponseError('SEC returned an incomplete or invalid master index.');
  }
  let hasQuarterRows = false;
  for (const row of lines.slice(divider + 1)) {
    if (!row.trim()) continue;
    const fields = row.split('|').map((field) => field.trim());
    const [cik, , form, date, path] = fields;
    if (fields.length !== 5 || fields.some((field) => !field)) {
      throw new IncompleteSecResponseError('SEC returned a truncated master index row.');
    }
    const relevant = RELEVANT_FORMS.has(form!);
    if (hasQuarterRows && !relevant) continue;
    const isoDate = date!.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const validRow = /^\d{1,10}$/.test(cik!) && Number(cik) > 0 && INDEX_DATE.safeParse(isoDate).success
      && /^edgar\/data\/\d{1,10}\/\d{10}-\d{2}-\d{6}\.txt$/i.test(path!);
    if (relevant && !validRow) {
      throw new IncompleteSecResponseError('SEC returned a malformed relevant master index row.');
    }
    if (validRow && quarterNumber(new Date(isoDate)) === requestedQuarter) hasQuarterRows = true;
  }
  if (!hasQuarterRows) throw new IncompleteSecResponseError('SEC master index contains no filing rows for the requested quarter.');
}

function contentLength(response: Response): string | null {
  const encoding = response.headers.get('content-encoding');
  return encoding && encoding !== 'identity' ? null : response.headers.get('content-length');
}

/** Ingest APIs reuse the validated in-memory index and the one rate-limited SEC transport. */
export class RefreshFetcher extends SecFetcher {
  private readonly indexCache = new Map<string, string>();
  private selectedIndex = INDEX_HEADER;
  archive: { url: string; data: Buffer } | undefined;

  async index(year: number, quarter: 1 | 2 | 3 | 4): Promise<string> {
    const url = buildQuarterlyMasterIdxUrl(year, quarter);
    const cached = this.indexCache.get(url);
    if (cached !== undefined) return cached;
    const response = await super.fetch(url);
    if (response.status !== 200 || response.headers.has('content-range')) {
      await response.body?.cancel();
      throw new IncompleteSecResponseError('SEC returned a partial master index response.');
    }
    const text = await response.text();
    validateIndex(text, contentLength(response), year * 4 + quarter - 1);
    this.indexCache.set(url, text);
    return text;
  }

  select(rows: MasterIdxEntry[]): string[] {
    this.selectedIndex = [INDEX_HEADER, '-----', ...rows.map((e) =>
      [e.cik, e.companyName, e.formType, e.dateFiled, e.filename].join('|'))].join('\n');
    return [FILTERED_INDEX];
  }

  override async fetch(url: string, init?: RequestInit): Promise<Response> {
    if (url === FILTERED_INDEX) return new Response(this.selectedIndex);
    if (this.indexCache.has(url)) return new Response(this.indexCache.get(url));
    const response = await super.fetch(url, init);
    if (response.status !== 200 || response.headers.has('content-range')) {
      await response.body?.cancel();
      throw new IncompleteSecResponseError('SEC returned a partial filing response.');
    }
    return response;
  }

  override async fetchBuffer(url: string, init?: RequestInit): Promise<Buffer> {
    if (this.archive?.url === url) return this.archive.data;
    const response = await this.fetch(url, init);
    const bytes = Buffer.from(await response.arrayBuffer());
    const expectedLength = contentLength(response);
    if (expectedLength !== null && bytes.length !== Number(expectedLength)) {
      throw new IncompleteSecResponseError('SEC returned an incomplete filing response.');
    }
    return bytes;
  }
}
