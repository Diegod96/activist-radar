import { describe, expect, it } from 'vitest';
import {
  INDEX_Q4, FORM4_A, FORM4_B, form4Url, form4Row, index, initial13dRow, form4Xml, fixture, poisonRows,
} from './helpers/refresh.ts';

describe('poison filings', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  it.each<[string, (f: Fixture, url: string) => void]>([
    ['returns HTTP 503', (f, url) => f.statuses.set(url, 503)],
    ['returns HTTP 429', (f, url) => f.statuses.set(url, 429)],
    ['returns HTTP 403', (f, url) => f.statuses.set(url, 403)],
    ['returns HTTP 206', (f, url) => f.statuses.set(url, 206)],
    ['fails with an unrecognized transport error', (f, url) => f.routes.delete(url)],
    ['returns a truncated HTTP 200', (f, url) => {
      f.routes.set(url, form4Xml.slice(0, 80));
      f.headers.set(url, { 'content-length': String(Buffer.byteLength(form4Xml)) });
    }],
  ])('never skips a lone filing that %s, and holds the window for it', async (_label, breakFiling) => {
    const f = await fixture({ keepDatabaseOpen: true });
    const first = await f.run();
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    breakFiling(f, form4Url(FORM4_B));
    for (const day of ['17', '18', '19', '20']) {
      f.setToday(`2026-11-${day}`);
      expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4', releaseId: first.releaseId });
    }
    expect(await poisonRows(f.releases)).toEqual([]);
    expect(await f.checkpoint(first.releaseId!)).toMatchObject({ throughDate: '2026-11-15' });
    f.statuses.clear();
    f.headers.clear();
    f.routes.set(form4Url(FORM4_B), form4Xml);
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect((await f.checkpoint(recovered.releaseId!))?.seen['2026-11-13']?.form4).toContain(FORM4_B);
  }, 15_000);
});
