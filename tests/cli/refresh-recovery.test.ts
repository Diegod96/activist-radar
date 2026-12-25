import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingestForm4Filings } from '../../src/cli/ingest.ts';
import { SecFetcher } from '../../src/sec/fetcher.ts';
import { cleanAttempt, linkFiles, markPublicationIntent, promoteAttempt } from '../../src/cli/refresh-files.ts';
import { buildRelease, MANIFEST_FILE, readCurrentPointer } from '../../src/db/builder.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import {
  INDEX_Q4, INTERRUPTED_ID, FORM4_A, FORM4_B, form4Row, index, initial13dRow, fixture, stageInput,
} from './helpers/refresh.ts';

describe('incremental refresh', () => {
  it.each(['current', 'previous', 'pruned'] as const)('keeps legacy replay inputs when the adopting release is %s', async (adopter) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const firstText = await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8');
    const firstManifest = ReleaseManifestSchema.parse(JSON.parse(firstText));
    const savedFirst = join(f.dir, 'saved-a.json');
    await writeFile(savedFirst, firstText);

    f.setToday('2026-11-17');
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    const second = await f.run();
    expect(second.status).toBe('success');
    const secondManifestPath = join(f.releases, second.releaseId!, MANIFEST_FILE);
    const secondText = await readFile(secondManifestPath, 'utf8');
    const secondManifest = ReleaseManifestSchema.parse(JSON.parse(secondText));
    const savedSecond = join(f.dir, 'saved-b.json');
    await writeFile(savedSecond, secondText);
    const firstPaths = new Set(firstManifest.inputs.map((input) => input.path));
    const newInputs = secondManifest.inputs.filter((input) => !firstPaths.has(input.path));
    expect(newInputs).toEqual([expect.objectContaining({ path: expect.stringMatching(/^raw\/form4\//) })]);
    const stageDir = join(f.releases, '.refresh', 'attempt');
    const paths = newInputs.map(({ path }) => path);
    await linkFiles(f.dir, stageDir, paths);
    await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: second.releaseId, paths }));
    const inputPath = join(f.dir, newInputs[0]!.path);
    const bytes = await readFile(inputPath, 'utf8');

    expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: second.releaseId!, targetReleaseId: first.releaseId! }))
      .toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
    const adopted = await buildRelease({ dataDir: f.dir, fromManifestPath: savedSecond, releaseId: 'replayed-b' });
    await expect(readFile(secondManifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    if (adopter !== 'current') await buildRelease({ dataDir: f.dir, fromManifestPath: savedFirst, releaseId: 'replayed-a-once' });
    if (adopter === 'pruned') {
      await buildRelease({ dataDir: f.dir, fromManifestPath: savedFirst, releaseId: 'replayed-a-twice' });
      await expect(readFile(join(f.releases, adopted.releaseId, MANIFEST_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const before = await readCurrentPointer(f.releases);
    if (adopter === 'current') expect(before?.releaseId).toBe(adopted.releaseId);
    if (adopter === 'previous') expect(before?.previousReleaseId).toBe(adopted.releaseId);

    f.statuses.set(INDEX_Q4, 503);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: before?.releaseId, error: 'SEC returned HTTP 503.' });
      expect(await readFile(inputPath, 'utf8')).toBe(bytes);
      expect(await readCurrentPointer(f.releases)).toEqual(before);
    }
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: savedSecond, releaseId: 'replayed-b-after-recovery' });
    expect(replay.inputs).toEqual(secondManifest.inputs);
  }, 60_000);

  it.each(['partial', 'missing'] as const)('converges after an interrupted legacy promotion with a %s manifest', async (manifestState) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const path = 'raw/form4/interrupted-legacy.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: INTERRUPTED_ID, paths: [path] }));
    if (manifestState === 'partial') {
      const releaseDir = join(f.releases, INTERRUPTED_ID);
      await mkdir(releaseDir);
      await writeFile(join(releaseDir, MANIFEST_FILE), '{"releaseId":');
    }
    f.setToday('2026-11-17');
    const recovered = await f.run();
    expect(recovered).toMatchObject({ status: 'success', stage: 'complete' });
    expect(recovered.releaseId).not.toBe(first.releaseId);
    expect(await f.run()).toEqual(recovered);
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, recovered.releaseId!, MANIFEST_FILE), 'utf8')));
    expect(manifest.inputs.map((input) => input.path)).not.toContain(path);
  }, 60_000);

  it('retains inputs when the versioned journal records publication intent without a release directory', async () => {
    const f = await fixture();
    const path = 'raw/form4/pre-pointer-intent.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    const lock = await acquireBuildLock(f.releases);
    try {
      await markPublicationIntent(stageDir, INTERRUPTED_ID);
    } finally {
      await lock.release();
    }
    await expect(readFile(join(f.releases, INTERRUPTED_ID, MANIFEST_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    await cleanAttempt(stageDir, f.dir);
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains promoted links adopted by a manual build after the pointer returns to its original value', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const before = await readCurrentPointer(f.releases);
    const path = 'raw/form4/adopted-by-manual-build.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    const adopted = await buildRelease({ dataDir: f.dir, releaseId: 'adopted' });
    expect(adopted.inputs.map((input) => input.path)).toContain(path);
    const saved = join(f.dir, 'saved-adopted.json');
    await writeFile(saved, JSON.stringify(adopted));
    expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: adopted.releaseId, targetReleaseId: first.releaseId! }))
      .toMatchObject({ status: 'rolled_back' });
    expect(await readCurrentPointer(f.releases)).toEqual(before);
    f.statuses.set(INDEX_Q4, 503);
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: first.releaseId });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const replay = await buildRelease({ dataDir: f.dir, releaseId: 'replayed-adopted', fromManifestPath: saved });
    expect(replay.inputs).toEqual(adopted.inputs);
  });

  it.each(['current', 'previous'] as const)('protects a restored input referenced by the %s release', async (slot) => {
    const f = await fixture();
    const path = 'raw/form4/restored.json';
    await mkdir(dirname(join(f.dir, path)), { recursive: true });
    await writeFile(join(f.dir, path), '[]');
    await buildRelease({ dataDir: f.dir, releaseId: 'references-input' });
    if (slot === 'previous') await buildRelease({ dataDir: f.dir, releaseId: 'empty-current', inputHashes: new Map() });
    await rm(join(f.dir, path));
    const stageDir = await stageInput(f.dir, path, '[]');
    await cleanAttempt(stageDir, f.dir);
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves an identical manual Form 4 import after interrupted promotion and an SEC outage', async () => {
    const f = await fixture();
    const stage = join(f.releases, '.refresh', 'attempt');
    const fetcher = SecFetcher.fromEnv(f.runtime.env, f.runtime.sec);
    const ingest = (dataDir: string) => ingestForm4Filings({ dataDir, fetcher, indexUrls: [INDEX_Q4] });
    const staged = await ingest(stage);
    const path = relative(stage, staged.bundle!.path);
    const contents = await readFile(staged.bundle!.path, 'utf8');
    const lock = await acquireBuildLock(f.releases);
    try {
      await promoteAttempt(stage, f.dir, INTERRUPTED_ID, [path]);
    } finally {
      await lock.release();
    }
    expect(await ingest(f.dir)).toMatchObject({
      ingested: 1, failures: [], bundle: { path: join(f.dir, path), filingCount: 1 },
    });
    f.statuses.set(INDEX_Q4, 503);
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: 'SEC returned HTTP 503.' });
    await expect(readdir(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe(contents);
    const manual = await buildRelease({ dataDir: f.dir, releaseId: 'manual-import' });
    expect(manual.inputs).toContainEqual(expect.objectContaining({ path, sha256: sha256String(contents) }));
  });

  it('cleans only its new links when recovering an unpublished attempt', async () => {
    const f = await fixture();
    const stage = join(f.releases, '.refresh', 'attempt');
    const newPath = 'raw/form4/new.json';
    const existingPath = 'raw/form4/existing.json';
    await mkdir(join(stage, 'raw/form4'), { recursive: true });
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(stage, newPath), 'new');
    await writeFile(join(stage, existingPath), 'other');
    await writeFile(join(f.dir, existingPath), 'existing');
    const lock = await acquireBuildLock(f.releases);
    try {
      await promoteAttempt(stage, f.dir, INTERRUPTED_ID, [newPath, existingPath]);
      await expect(cleanAttempt(stage, f.dir)).rejects.toThrow('Another build holds the release lock');
      expect(await readFile(join(f.dir, newPath), 'utf8')).toBe('new');
    } finally {
      await lock.release();
    }
    await cleanAttempt(stage, f.dir);
    expect(await readdir(join(f.dir, 'raw/form4'))).toEqual(['existing.json']);
    expect(await readFile(join(f.dir, existingPath), 'utf8')).toBe('existing');
  });

  it('cleans unpublished links after a failed build reserves its own release ID', async () => {
    const f = await fixture();
    const path = 'raw/form4/failed-build.json';
    const stage = join(f.releases, '.refresh', 'attempt');
    await mkdir(dirname(join(stage, path)), { recursive: true });
    await writeFile(join(stage, path), '[]');
    await expect(buildRelease({
      dataDir: f.dir,
      releaseId: INTERRUPTED_ID,
      onLockAcquired: () => promoteAttempt(stage, f.dir, INTERRUPTED_ID, [path]),
      onBeforeCommit: () => { throw new Error('Test failure before publication intent'); },
    })).rejects.toThrow('Test failure before publication intent');
    expect(await readCurrentPointer(f.releases)).toBeNull();
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await cleanAttempt(stage, f.dir);
    await expect(readFile(join(f.dir, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readdir(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
