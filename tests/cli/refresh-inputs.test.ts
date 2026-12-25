import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { linkFiles } from '../../src/cli/refresh-files.ts';
import { buildRelease, isCompanyTickersInput, isForm13fInput, MANIFEST_FILE, mergeForm13fBundles, readCurrentPointer } from '../../src/db/builder.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { buildFilingDocumentUrl, buildFilingIndexUrl } from '../../src/sec/edgar-index.ts';
import {
  INDEX_Q4, ARCHIVE, SEED, FORM4_A, form4Row, index, initial13dRow, schedule13dXml, archive, fixture,
} from './helpers/refresh.ts';

describe('incremental refresh', () => {
  it('uses the rolled-back manifest and archive digest without bringing back an inactive quarter edition', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    const first = await f.run();
    expect(first.status).toBe('success');
    const manifestPath = join(f.releases, first.releaseId!, MANIFEST_FILE);
    const firstManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    const firstCheckpoint = await f.checkpoint(first.releaseId!);
    f.setToday('2026-11-23');
    f.routes.set(ARCHIVE, archive('Corrected Seed Capital'));
    const corrected = await f.run();
    expect(corrected.status).toBe('success');
    const correctedCheckpoint = await f.checkpoint(corrected.releaseId!);
    expect(correctedCheckpoint?.archives['2026-Q3']?.sha256).not.toEqual(firstCheckpoint?.archives['2026-Q3']?.sha256);

    expect(await rollbackSnapshot({
      dataDir: f.dir,
      expectedCurrent: corrected.releaseId!,
      targetReleaseId: first.releaseId!,
    })).toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
    f.routes.set(ARCHIVE, archive());
    const refreshed = await f.run();
    expect(refreshed.status).toBe('success');
    const refreshedManifestPath = join(f.releases, refreshed.releaseId!, MANIFEST_FILE);
    const refreshedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(refreshedManifestPath, 'utf8')));
    const refreshedCheckpoint = await f.checkpoint(refreshed.releaseId!);
    expect(refreshedCheckpoint?.archives['2026-Q3']).toMatchObject({
      sha256: firstCheckpoint?.archives['2026-Q3']?.sha256,
      bundlePath: firstCheckpoint?.archives['2026-Q3']?.bundlePath,
    });
    const raw = await Promise.all(refreshedManifest.inputs.filter(isForm13fInput)
      .map(async ({ path }) => [path, await readFile(join(f.dir, path))] as const));
    expect(raw).toHaveLength(1);
    expect(mergeForm13fBundles(refreshedManifest.inputs, new Map(raw)).filings).toMatchObject([{ managerName: 'Seed Capital' }]);
    const reader = new SnapshotManager({ releasesDir: f.releases });
    try {
      await reader.start();
      const published = await reader.getManagerHoldings(SEED, { quarter: '2026Q2' });
      expect(published?.data.manager.managerName).toBe('Seed Capital');
    } finally {
      await reader.close();
    }
    await expect(readFile(join(f.dir, correctedCheckpoint!.archives['2026-Q3']!.bundlePath))).resolves.toBeInstanceOf(Buffer);
    const datedTickerSupport = isCompanyTickersInput({ kind: 'raw', path: 'raw/13f/company_tickers-2026-11-16.json' });
    const tickers = firstManifest.inputs.filter(isCompanyTickersInput);
    expect(tickers).toHaveLength(1);
    if (datedTickerSupport) expect(tickers[0]!.path).toMatch(/company_tickers-\d{4}-\d{2}-\d{2}-[a-f0-9]{64}\.json$/);
    expect(refreshedManifest.inputs.filter(isCompanyTickersInput)).toEqual(tickers);
    const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: refreshedManifestPath, releaseId: 'replay-refresh-fixture' });
    expect(replay.inputs.filter(isCompanyTickersInput)).toEqual(tickers);
    expect(replay.inputs.filter(isForm13fInput)).toEqual(refreshedManifest.inputs.filter(isForm13fInput));
  });

  it('preserves a committed journal across rollback and publishes a new edition of the same PDF', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const accession = '0001517137-26-000005';
    const pdfUrl = buildFilingDocumentUrl(SEED, accession, 'letter.pdf');
    const filing = `1517137|Seed|SCHEDULE 13D|2026-11-16|edgar/data/1517137/${accession}.txt`;
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), filing));
    f.routes.set(buildFilingIndexUrl(SEED, accession), `
      Accepted</div><div class="info">2026-11-16 16:30:00</div>
      <table class="tableFile" summary="Document Format Files">
      <tr><td>2</td><td>Letter</td><td><a href="${new URL(pdfUrl).pathname}">letter.pdf</a></td><td>EX-99.1</td><td>100</td></tr>
      </table>`);
    f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
    f.routes.set(pdfUrl, Buffer.from('%PDF-1.4 fixture parsed by the injected local adapter'));
    const parse = vi.fn(async () => ({ totalPages: 1, pages: [{ pageNum: 1, text: 'The board received a letter.' }] }));
    const runtime = { ...f.runtime, liteParse: { parse } };
    f.setToday('2026-11-17');
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    try {
      const published = await runRefresh(f.args, runtime);
      expect(published.status).toBe('success');
      const manifestText = await readFile(join(f.releases, published.releaseId!, MANIFEST_FILE), 'utf8');
      const publishedManifest = ReleaseManifestSchema.parse(JSON.parse(manifestText));
      const original = publishedManifest.inputs.find(({ kind }) => kind === 'parsed_exhibit')!;
      const saved = join(f.dir, 'displaced-manifest.json');
      await writeFile(saved, manifestText);
      const originalBytes = await readFile(join(f.dir, original.path), 'utf8');
      expect(JSON.parse(originalBytes).createdAt).toBe('2026-11-17T12:00:00.000Z');

      // Restore the stage links and journal left by a crash immediately after publication.
      const initial = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8')));
      const initialPaths = new Set(initial.inputs.map(({ path }) => path));
      const paths = publishedManifest.inputs.map(({ path }) => path).filter((path) => !initialPaths.has(path));
      const stageDir = join(f.releases, '.refresh', 'attempt');
      await linkFiles(f.dir, stageDir, paths);
      await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: published.releaseId, paths }));
      expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: published.releaseId!, targetReleaseId: first.releaseId! }))
        .toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
      expect(await readCurrentPointer(f.releases)).toMatchObject({ releaseId: first.releaseId, previousReleaseId: null });

      f.setToday('2026-11-18');
      vi.setSystemTime(new Date('2026-11-18T12:00:00Z'));
      const refreshed = await runRefresh(f.args, runtime);
      expect(refreshed.status).toBe('success');
      expect(parse).toHaveBeenCalledTimes(2);
      const refreshedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, refreshed.releaseId!, MANIFEST_FILE), 'utf8')));
      const replacement = refreshedManifest.inputs.filter(({ kind }) => kind === 'parsed_exhibit');
      expect(replacement).toHaveLength(1);
      expect(replacement[0]!.path).not.toBe(original.path);
      expect(JSON.parse(await readFile(join(f.dir, replacement[0]!.path), 'utf8')).createdAt).toBe('2026-11-18T12:00:00.000Z');
      expect(await readFile(join(f.dir, original.path), 'utf8')).toBe(originalBytes);
      await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
      const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: saved, releaseId: 'replay-displaced-pdf' });
      expect(replay.inputs).toEqual(publishedManifest.inputs);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it.each(['missing', 'changed'] as const)('fails before contacting the SEC when a retained input is %s', async (problem) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8')));
    const path = join(f.dir, manifest.inputs.find((input) => input.path.startsWith('raw/form4/'))!.path);
    if (problem === 'missing') await rm(path);
    else {
      const before = await readFile(path, 'utf8');
      await writeFile(path, `${before.slice(0, -1)} `);
    }
    f.setToday('2026-11-24');
    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'config', releaseId: first.releaseId, error: expect.stringContaining('retained input') });
    expect(f.requested).toEqual([]);
  });

  it('only attests a clean selection and keeps a pre-existing unknown release unknown', async () => {
    const clean = await fixture();
    const cleanResult = await clean.run();
    expect(cleanResult.status).toBe('success');
    const cleanManifest = JSON.parse(await readFile(join(clean.releases, cleanResult.releaseId!, MANIFEST_FILE), 'utf8'));
    expect(cleanManifest.sourceMode).toBe('edgar_release');

    const manual = await fixture();
    await mkdir(join(manual.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(manual.dir, 'raw/form4/manual.json'), '[]');
    await buildRelease({ dataDir: manual.dir, releaseId: 'manual-unknown' });
    const blended = await manual.run();
    expect(blended.status).toBe('success');
    const blendedManifest = JSON.parse(await readFile(join(manual.releases, blended.releaseId!, MANIFEST_FILE), 'utf8'));
    expect(blendedManifest.sourceMode ?? 'unknown').toBe('unknown');
    expect(blendedManifest.inputs).toContainEqual(expect.objectContaining({ path: 'raw/form4/manual.json' }));
  });

  it.each(['manual build', 'manifest replay'] as const)('carries verified EDGAR provenance from a %s with no checkpoint', async (base) => {
    const f = await fixture();
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(f.dir, 'raw/form4/manual.json'), '[]');
    let prior = await buildRelease({ dataDir: f.dir, releaseId: 'attested-base', sourceMode: 'edgar_release' });
    if (base === 'manifest replay') {
      prior = await buildRelease({ dataDir: f.dir, releaseId: 'replayed-base', fromManifestPath: join(f.releases, prior.releaseId, MANIFEST_FILE) });
    }
    expect(await f.checkpoint(prior.releaseId)).toBeNull();
    expect(prior.sourceMode).toBe('edgar_release');
    const result = await f.run();
    expect(result.status).toBe('success');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, result.releaseId!, MANIFEST_FILE), 'utf8')));
    expect(manifest.sourceMode).toBe('edgar_release');
    expect(manifest.inputs).toContainEqual(prior.inputs[0]);
  });

  it('rejects the isolated sample release before ingest', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    expect(sample?.releaseId).toBeTruthy();
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'config', releaseId: sample?.releaseId });
    expect(f.requested).toEqual([]);
    expect(await readCurrentPointer(f.releases)).toEqual(sample);
  });

  it('verifies the selected bytes under the builder lock and rejects missing paths', async () => {
    const f = await fixture();
    const path = 'raw/form4/expected.json';
    const inputHashes = new Map([[path, sha256String('[]')]]);
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await expect(buildRelease({ dataDir: f.dir, inputHashes, fromManifestPath: 'unused.json' })).rejects
      .toThrow('Cannot combine manifest replay and input hashes');
    await expect(buildRelease({ dataDir: f.dir, inputHashes })).rejects.toThrow('A selected build input is missing');
    await writeFile(join(f.dir, path), '[]');
    await expect(buildRelease({ dataDir: f.dir, inputHashes,
      onLockAcquired: () => writeFile(join(f.dir, path), '[ ]'),
    })).rejects.toThrow('A selected build input changed');
    expect(await readCurrentPointer(f.releases)).toBeNull();
  });
});
