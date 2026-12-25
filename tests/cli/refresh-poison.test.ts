import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ingestForm4Filings } from '../../src/cli/ingest.ts';
import { SecFetcher, SecHttpError } from '../../src/sec/fetcher.ts';
import { IncompleteSecResponseError } from '../../src/cli/refresh-index.ts';
import {
  INDEX_Q4, ACCESSION_13D, INDEX_13D, XML_13D, FORM4_A, FORM4_B, form4Url, form4Row, index, initial13dRow,
  schedule13dXml, fixture, poisonRows, manifestOf,
} from './helpers/refresh.ts';

describe('poison filings', () => {
  it('skips a filing on its third failure while healthy filings publish, and does not request it again', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    f.statuses.set(form4Url(FORM4_B), 404);
    for (const count of [1, 2]) {
      const failed = await f.run();
      expect(failed).toMatchObject({ status: 'failed', stage: 'form4', releaseId: null });
      expect(failed.warnings).toBeUndefined();
      expect(await poisonRows(f.releases)).toEqual([{ accession: FORM4_B, failure_count: count, skipped_at: null }]);
    }
    const warnings = [`Skipped poison form4 filing ${FORM4_B} after 3 failures: SEC returned HTTP 404.`];
    const third = await f.run();
    expect(third).toMatchObject({ status: 'success', warnings });
    expect(await poisonRows(f.releases)).toEqual([{ accession: FORM4_B, failure_count: 3, skipped_at: '2026-11-16T12:00:00.000Z' }]);
    expect((await f.checkpoint(third.releaseId!))?.seen['2026-11-13']).toEqual({ '13d': [ACCESSION_13D], form4: [FORM4_A] });
    const bundle = (await manifestOf(f.releases, third.releaseId!)).inputs.find(({ path }) => path.startsWith('raw/form4/'))!;
    expect(JSON.parse(await readFile(join(f.dir, bundle.path), 'utf8'))).toMatchObject([{ accession: FORM4_A }]);

    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'success', releaseId: third.releaseId, warnings });
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  });

  it('skips a lone malformed Form 4 on its third failure', async () => {
    const f = await fixture();
    f.routes.set(form4Url(FORM4_A), '<XML>not a Form 4</XML>');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4' });
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4' });
    const warnings = [`Skipped poison form4 filing ${FORM4_A} after 3 failures: No <ownershipDocument> element found`];
    const third = await f.run();
    expect(third).toMatchObject({ status: 'success', warnings });
    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'success', releaseId: third.releaseId, warnings });
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  }, 60_000);

  it('counts malformed 13D filings, and forgets a filing that recovers before the threshold', async () => {
    const f = await fixture();
    f.routes.set(XML_13D, 'not a filing');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d' });
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d' });
    expect(await poisonRows(f.releases)).toEqual([{ accession: ACCESSION_13D, failure_count: 2, skipped_at: null }]);
    f.routes.set(XML_13D, schedule13dXml);
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(await poisonRows(f.releases)).toEqual([]);
  }, 60_000);

  it.each([['index page', INDEX_13D], ['XML', XML_13D]])('never skips a 13D whose %s is truncated', async (_label, url) => {
    const f = await fixture();
    f.routes.set(url, '<cut');
    f.headers.set(url, { 'content-length': '9999' });
    for (let attempt = 0; attempt < 4; attempt++) expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: null });
    expect(await poisonRows(f.releases)).toEqual([]);
  });

  it('blames only permanent statuses and parse errors on the filing', async () => {
    const f = await fixture();
    const classify = async (outcome: unknown) => {
      const fetcher = SecFetcher.fromEnv(f.runtime.env, f.runtime.sec);
      vi.spyOn(fetcher, 'fetch').mockImplementation(async (url) => {
        if (url === INDEX_Q4) return new Response(index(form4Row(FORM4_A)));
        if (typeof outcome === 'string') return new Response(outcome);
        throw outcome;
      });
      return (await ingestForm4Filings({ dataDir: f.dir, fetcher, indexUrls: [INDEX_Q4] })).failures[0];
    };
    const http = (status: number) => new SecHttpError('https://www.sec.gov/x', status, 1);
    for (const error of [
      http(429), http(500), http(503), http(403), new IncompleteSecResponseError('partial'), new DOMException('slow', 'TimeoutError'),
      new TypeError('fetch failed'), Object.assign(new Error('system'), { code: 'ENOSPC' }), new Error('never seen before'),
    ]) expect(await classify(error), String(error)).toMatchObject({ accession: FORM4_A, message: expect.any(String), retryable: true });
    for (const outcome of [http(400), http(404), http(410), http(422), 'no document here', '<XML><ownershipDocument></ownershipDocument></XML>']) {
      expect(await classify(outcome), String(outcome)).toMatchObject({ retryable: false });
    }
    expect(await classify(http(404))).toMatchObject({ httpStatus: 404 });
  });
});
