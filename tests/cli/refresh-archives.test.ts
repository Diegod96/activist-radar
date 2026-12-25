import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { selectRefreshInputs } from '../../src/cli/refresh-inputs.ts';
import { archiveWindow, contiguousThroughQuarter } from '../../src/cli/refresh-state.ts';
import { isForm13fInput, MANIFEST_FILE, mergeForm13fBundles } from '../../src/db/builder.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { buildForm13fBulkZipUrl, buildQuarterlyMasterIdxUrl } from '../../src/sec/edgar-index.ts';
import { buildZip } from '../ingest/form4/helpers.ts';
import {
  INDEX_Q2, INDEX_Q3, ARCHIVE, SEED, ACCESSION_13F, ACCESSION_13F_Q2, index, initial13fRow, archive, fixture,
} from './helpers/refresh.ts';

describe('incremental refresh', () => {
  it('reconciles rolling 13F windows across both spanned calendar-quarter master indexes and decouples 13F 404 outages', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    // Out-of-window May (Q2) and Sep (Q3) filings must not be required in 01jun2026-31aug2026_form13f.zip;
    // in-window June (Q2) and August (Q3) filings must both be reconciled.
    const mayRow = '1517137|Seed|13F-HR|2026-05-15|edgar/data/1517137/0001517137-26-000008.txt';
    const junRow = `1517137|Seed|13F-HR/A|2026-06-15|edgar/data/1517137/${ACCESSION_13F_Q2}.txt`;
    const sepRow = '1517137|Seed|13F-HR|2026-09-10|edgar/data/1517137/0001517137-26-000010.txt';
    f.routes.set(INDEX_Q2, index(mayRow, junRow));
    f.routes.set(INDEX_Q3, index(initial13fRow, sepRow));

    // When the 13F archive returns 404, 13D and Form 4 still publish with a visible warning.
    f.statuses.set(ARCHIVE, 404);
    const without13f = await f.run();
    expect(without13f).toMatchObject({
      status: 'success',
      stage: 'complete',
      error: null,
      warnings: ['Form 13F archive 2026-Q3 skipped: SEC returned HTTP 404.'],
    });
    expect(without13f.releaseId).toBeTruthy();
    expect(await f.checkpoint(without13f.releaseId!)).toMatchObject({
      throughDate: '2026-11-15',
      throughQuarter: null,
      archives: {},
    });

    // Once the ZIP appears without the June seed accession from QTR2/master.idx, reconciliation rejects it with a warning.
    f.statuses.clear();
    const missingJun = await f.run();
    expect(missingJun).toMatchObject({
      status: 'success',
      stage: 'complete',
      releaseId: without13f.releaseId,
      warnings: [expect.stringContaining('missing seed accessions')],
    });
    expect(await f.checkpoint(without13f.releaseId!)).toMatchObject({ throughQuarter: null, archives: {} });

    // Once the ZIP contains both June (Q2) and August (Q3) seed accessions, reconciliation succeeds even without May/Sep.
    const table = (header: string, ...rows: string[]) => Buffer.from(`${header.replaceAll('|', '\t')}\n${rows.map((r) => r.replaceAll('|', '\t')).join('\n')}\n`);
    f.routes.set(ARCHIVE, buildZip([
      {
        name: 'SUBMISSION.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT',
          `${ACCESSION_13F_Q2}|15-JUN-2026|13F-HR/A|${SEED}|31-MAR-2026`,
          `${ACCESSION_13F}|14-AUG-2026|13F-HR|${SEED}|30-JUN-2026`,
        ),
      },
      {
        name: 'COVERPAGE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE',
          `${ACCESSION_13F_Q2}|Seed Capital|13F HOLDINGS REPORT`,
          `${ACCESSION_13F}|Seed Capital|13F HOLDINGS REPORT`,
        ),
      },
      {
        name: 'SUMMARYPAGE.tsv',
        method: 0,
        data: table(
          'ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL',
          `${ACCESSION_13F_Q2}|1|1000`,
          `${ACCESSION_13F}|1|1000`,
        ),
      },
      {
        name: 'INFOTABLE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE',
          `${ACCESSION_13F_Q2}|1|Example Corp|COM|000111222|1000|100|SH`,
          `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`,
        ),
      },
    ]));
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(recovered.releaseId).not.toBe(without13f.releaseId);
    expect(await f.checkpoint(recovered.releaseId!)).toMatchObject({
      throughQuarter: '2026-Q3',
      archives: { '2026-Q3': { checkedOn: '2026-11-16' } },
    });
  }, 15_000);

  it('starts archive eligibility on the 21st UTC day after each rolling window ends', () => {
    expect(() => archiveWindow(null, '2023-10-20', '2023-Q3', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2023-10-21', '2023-Q3', 1)).toMatchObject({ first: '2023-Q3', through: '2023-Q3', due: [2023 * 4 + 2] });
    expect(() => archiveWindow(null, '2026-09-20', '2026-Q3', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2026-09-21', '2026-Q3', 1)).toMatchObject({ first: '2026-Q3', through: '2026-Q3', due: [2026 * 4 + 2] });
    expect(() => archiveWindow(null, '2026-12-20', '2026-Q4', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2026-12-21', '2026-Q4', 1)).toMatchObject({ first: '2026-Q4', through: '2026-Q4', due: [2026 * 4 + 3] });
  });

  it('retains failed historical rechecks in pendingArchiveRetries even after newer quarters advance', () => {
    const sha = 'a'.repeat(64);
    const checkpoint = {
      version: 1 as const,
      seedHash: sha,
      activeAiProfile: null,
      firstDate: '2026-09-01',
      throughDate: '2026-09-22',
      seen: {},
      firstQuarter: '2026-Q1',
      throughQuarter: '2026-Q3',
      archives: {
        '2026-Q1': { sha256: sha, checkedOn: '2026-09-01', bundlePath: 'raw/13f/form13f-refresh-2026q1-a.json' },
        '2026-Q2': { sha256: sha, checkedOn: '2026-09-22', bundlePath: 'raw/13f/form13f-refresh-2026q2-a.json' },
        '2026-Q3': { sha256: sha, checkedOn: '2026-09-22', bundlePath: 'raw/13f/form13f-refresh-2026q3-a.json' },
      },
      pendingArchiveRetries: ['2026-Q1'],
    };
    // 2026-Q1 is outside [through - 1, end] (Q2..Q3), yet stays due because it is in pendingArchiveRetries.
    expect(archiveWindow(checkpoint, '2026-09-23', undefined, 2).due).toEqual([2026 * 4 + 0]);
    expect(contiguousThroughQuarter('2026-Q1', checkpoint.archives)).toBe('2026-Q3');
    // Gap at Q2 prevents throughQuarter from jumping to Q3.
    const gapped = { '2026-Q1': checkpoint.archives['2026-Q1'], '2026-Q3': checkpoint.archives['2026-Q3'] };
    expect(contiguousThroughQuarter('2026-Q1', gapped)).toBe('2026-Q1');
    expect(contiguousThroughQuarter('2026-Q2', { '2026-Q3': checkpoint.archives['2026-Q3'] })).toBeNull();
  });

  it('keeps throughQuarter contiguous on mixed-success multi-quarter ingestion and reuses later archives on recovery', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    const INDEX_Q1 = buildQuarterlyMasterIdxUrl(2026, 1);
    const ARCHIVE_Q2 = buildForm13fBulkZipUrl(2026, 2);
    f.routes.set(INDEX_Q1, index('1517137|Seed|10-K|2026-03-10|edgar/data/1517137/0001517137-26-000098.txt'));
    // First serve a wrong-window ZIP (August filing) for Q2 (Mar-May) and verify refresh rejects it cleanly.
    f.routes.set(ARCHIVE_Q2, archive('Wrong Window Seed Capital', '14-AUG-2026', '30-JUN-2026'));
    const wrongWindow = await runRefresh(['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2'], f.runtime);
    expect(wrongWindow).toMatchObject({
      status: 'success',
      stage: 'complete',
      warnings: [expect.stringContaining('Form 13F archive 2026-Q2 skipped:')],
    });
    expect(await f.checkpoint(wrongWindow.releaseId!)).toMatchObject({
      firstQuarter: '2026-Q2',
      throughQuarter: null,
      pendingArchiveRetries: ['2026-Q2'],
    });
    expect((await f.checkpoint(wrongWindow.releaseId!))?.archives['2026-Q2']).toBeUndefined();
    expect((await f.checkpoint(wrongWindow.releaseId!))?.archives['2026-Q3']).toBeTruthy();

    // Now serve a valid May 15 filing in Q2: refresh retries only Q2 (reusing Q3) and advances throughQuarter to 2026-Q3.
    f.routes.set(ARCHIVE_Q2, archive('Q2 Seed Capital', '15-MAY-2026', '31-MAR-2026'));
    f.requested.length = 0;
    const recovered = await runRefresh(['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2'], f.runtime);
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(f.requested.filter(({ url }) => url === ARCHIVE)).toHaveLength(0);
    expect(f.requested.filter(({ url }) => url === ARCHIVE_Q2)).toHaveLength(1);
    const recoveredCheckpoint = await f.checkpoint(recovered.releaseId!);
    expect(recoveredCheckpoint).toMatchObject({
      firstQuarter: '2026-Q2',
      throughQuarter: '2026-Q3',
    });
    expect(recoveredCheckpoint?.pendingArchiveRetries).toBeUndefined();
    expect(recoveredCheckpoint?.archives['2026-Q2']).toBeTruthy();
    expect(recoveredCheckpoint?.archives['2026-Q3']).toBeTruthy();
  }, 15_000);

  it('replaces superseded rolling manual 13F bulk bundles when refresh adopts an authoritative window edition', async () => {
    const f = await fixture();
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const manualRolling = `raw/13f/form13f-bulk-01jun2026-31aug2026_form13f-${shaA}.json`;
    const authoritative = `raw/13f/form13f-refresh-2026q3-form13f-2026q3-${shaB}.json`;
    const manifest = ReleaseManifestSchema.parse({
      releaseId: 'manual-rolling-base',
      builtAt: '2026-11-15T00:00:00.000Z',
      schemaVersion: 'phase4.0',
      sourceMode: 'edgar_release',
      activeAiProfile: null,
      inputs: [{ path: manualRolling, kind: 'raw', sha256: shaA, bytes: 2 }],
      stats: { watchlistCount: 0, withheldCount: 0, filingCount: 0 },
    });
    const checkpoint = {
      version: 1 as const,
      seedHash: shaA,
      activeAiProfile: null,
      firstDate: '2026-11-10',
      throughDate: '2026-11-15',
      seen: {},
      firstQuarter: '2026-Q3',
      throughQuarter: '2026-Q3',
      archives: { '2026-Q3': { sha256: shaB, checkedOn: '2026-11-16', bundlePath: authoritative } },
    };
    await mkdir(join(f.dir, 'stage', 'raw', '13f'), { recursive: true });
    await writeFile(join(f.dir, 'stage', authoritative), '{}');
    const selected = await selectRefreshInputs(join(f.dir, 'stage'), [authoritative], manifest, checkpoint);
    expect([...selected.keys()]).toEqual([authoritative]);
    expect(selected.has(manualRolling)).toBe(false);
  });

  it('defaults 13F refresh to seed_only mode and allows selecting full_universe mode for peer pricing', async () => {
    const PEER = '0001900099';
    const PEER_ACC = '0001900099-26-000001';
    const table = (header: string, ...rows: string[]) => Buffer.from(`${header.replaceAll('|', '\t')}\n${rows.map((r) => r.replaceAll('|', '\t')).join('\n')}\n`);
    const mixedZip = buildZip([
      {
        name: 'SUBMISSION.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT',
          `${PEER_ACC}|13-AUG-2026|13F-HR|${PEER}|30-JUN-2026`,
          `${ACCESSION_13F}|14-AUG-2026|13F-HR|${SEED}|30-JUN-2026`,
        ),
      },
      {
        name: 'COVERPAGE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE',
          `${PEER_ACC}|Peer Capital LLC|13F HOLDINGS REPORT`,
          `${ACCESSION_13F}|Seed Capital|13F HOLDINGS REPORT`,
        ),
      },
      {
        name: 'SUMMARYPAGE.tsv',
        method: 0,
        data: table(
          'ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL',
          `${PEER_ACC}|1|1000`,
          `${ACCESSION_13F}|1|1000`,
        ),
      },
      {
        name: 'INFOTABLE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE',
          `${PEER_ACC}|1|Example Corp|COM|000111222|1000|100|SH`,
          `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`,
        ),
      },
    ]);

    const seedOnly = await fixture({ keepDatabaseOpen: true });
    seedOnly.routes.set(ARCHIVE, mixedZip);
    const seedRes = await seedOnly.run();
    expect(seedRes.status).toBe('success');
    const seedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, seedRes.releaseId!, MANIFEST_FILE), 'utf8')));
    const seedRaw = await Promise.all(seedManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(seedManifest.inputs, new Map(seedRaw)).filings.map((f) => f.managerCik)).toEqual([SEED]);
    expect((await seedOnly.checkpoint(seedRes.releaseId!))?.archives['2026-Q3']?.mode).toBe('seed_only');

    // Switching the same volume from seed_only to full_universe reparses the unchanged ZIP immediately.
    const switchedToFull = await seedOnly.run('--13f-mode', 'full_universe');
    expect(switchedToFull.status).toBe('success');
    expect(switchedToFull.releaseId).not.toBe(seedRes.releaseId);
    const switchedFullManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, switchedToFull.releaseId!, MANIFEST_FILE), 'utf8')));
    const switchedFullRaw = await Promise.all(switchedFullManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(switchedFullManifest.inputs, new Map(switchedFullRaw)).filings.map((f) => f.managerCik)).toEqual([SEED, PEER]);
    expect((await seedOnly.checkpoint(switchedToFull.releaseId!))?.archives['2026-Q3']?.mode).toBe('full_universe');

    // Switching back from full_universe to seed_only reparses and drops peers again.
    const switchedBack = await seedOnly.run('--13f-mode', 'seed_only');
    expect(switchedBack.status).toBe('success');
    const switchedBackManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, switchedBack.releaseId!, MANIFEST_FILE), 'utf8')));
    const switchedBackRaw = await Promise.all(switchedBackManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(switchedBackManifest.inputs, new Map(switchedBackRaw)).filings.map((f) => f.managerCik)).toEqual([SEED]);

    // In seed_only mode with zero expected seed filings, reject empty 4-table ZIPs and wrong-window peer-only ZIPs.
    const noSeed = await fixture();
    noSeed.routes.set(INDEX_Q3, index(initial13fRow.replace('13F-HR', '10-K')));
    noSeed.routes.set(ARCHIVE, buildZip([
      { name: 'SUBMISSION.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tFILING_DATE\tSUBMISSIONTYPE\tCIK\tPERIODOFREPORT\n') },
      { name: 'COVERPAGE.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tFILINGMANAGER_NAME\tREPORTTYPE\n') },
      { name: 'SUMMARYPAGE.tsv', method: 0, data: Buffer.from('ACCESSION_NUMBER\tTABLEENTRYTOTAL\tTABLEVALUETOTAL\n') },
      { name: 'INFOTABLE.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tINFOTABLE_SK\tNAMEOFISSUER\tTITLEOFCLASS\tCUSIP\tVALUE\tSSHPRNAMT\tSSHPRNAMTTYPE\n') },
    ]));
    const emptyZipRes = await noSeed.run();
    expect(emptyZipRes).toMatchObject({ status: 'success', warnings: [expect.stringContaining('2026-Q3 skipped')] });
    expect((await noSeed.checkpoint(emptyZipRes.releaseId!))?.archives['2026-Q3']).toBeUndefined();

    // Peer-only ZIP with an out-of-window May filing for Q3 (Jun-Aug) is also rejected before certifying Q3.
    noSeed.routes.set(ARCHIVE, buildZip([
      { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${PEER_ACC}|15-MAY-2026|13F-HR|${PEER}|31-MAR-2026`) },
      { name: 'COVERPAGE.tsv', method: 8, data: table('ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE', `${PEER_ACC}|Peer Capital LLC|13F HOLDINGS REPORT`) },
      { name: 'SUMMARYPAGE.tsv', method: 0, data: table('ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL', `${PEER_ACC}|1|1000`) },
      { name: 'INFOTABLE.tsv', method: 8, data: table('ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE', `${PEER_ACC}|1|Example Corp|COM|000111222|1000|100|SH`) },
    ]));
    const wrongWindowPeerRes = await noSeed.run();
    expect(wrongWindowPeerRes).toMatchObject({ status: 'success', warnings: [expect.stringContaining('2026-Q3 skipped')] });
    expect((await noSeed.checkpoint(wrongWindowPeerRes.releaseId!))?.archives['2026-Q3']).toBeUndefined();

    expect(await seedOnly.run('--13f-mode', 'bogus')).toMatchObject({ status: 'failed', stage: 'config' });
  });
});
