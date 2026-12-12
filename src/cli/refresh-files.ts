import { link, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MANIFEST_FILE, releasesDirFor } from '../db/builder.ts';
import { ReleaseManifestSchema, type CurrentReleasePointer } from '../shared/contracts.ts';
import { sha256File } from '../shared/hash.ts';

export const REFRESH_STATUS_FILE = 'refresh-status.json';
const JOURNAL_FILE = '.promotion.json';
const PromotionSchema = z.object({
  releaseId: z.string().regex(/^refresh-[0-9a-f-]{36}$/),
  paths: z.array(z.string().refine((value) => /^(raw|cache)\//.test(value)
    && value.split('/').every((part) => part && !part.startsWith('.') && !part.includes('\\')))),
});

export async function optional<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function collectFiles(dataDir: string, prefix: string): Promise<string[]> {
  const entries = await optional(readdir(join(dataDir, prefix), { withFileTypes: true }));
  const paths: string[] = [];
  for (const entry of entries ?? []) {
    if (entry.name.startsWith('.')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await collectFiles(dataDir, path));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

export async function linkFiles(source: string, dest: string, paths: string[]): Promise<void> {
  for (const relativePath of paths) {
    const target = join(dest, relativePath);
    await mkdir(dirname(target), { recursive: true });
    try {
      await link(join(source, relativePath), target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/** Parse-cache keys identify parser inputs, but a published artifact also freezes volatile metadata. */
export async function freezeParsedExhibits(stageDir: string): Promise<void> {
  for (const path of await collectFiles(stageDir, 'cache/parsed-exhibits')) {
    const artifact = join(stageDir, path);
    const sha256 = await sha256File(artifact);
    await rename(artifact, `${artifact.slice(0, -'.json'.length)}-${sha256}.json`);
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmpPath = join(dirname(path), `.refresh-${randomUUID()}.tmp`);
  try {
    const file = await open(tmpPath, 'wx');
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmpPath, path);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

/** Records the paths that did not exist before promotion, so an interrupted build can be retried. */
export async function promoteAttempt(stageDir: string, dataDir: string, releaseId: string, inputs: string[]): Promise<void> {
  const missing: string[] = [];
  for (const path of inputs) {
    if (await optional(lstat(join(dataDir, path))) === null) missing.push(path);
  }
  const journal = PromotionSchema.parse({ releaseId, paths: missing });
  await writeAtomic(join(stageDir, JOURNAL_FILE), JSON.stringify(journal));
  await syncDirectory(stageDir);
  await linkFiles(stageDir, dataDir, journal.paths);
  const dirs = new Set<string>();
  for (const path of journal.paths) {
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) dirs.add(join(dataDir, dir));
  }
  if (dirs.size > 0) dirs.add(dataDir);
  for (const dir of dirs) await syncDirectory(dir);
}

export async function cleanAttempt(stageDir: string, dataDir: string, pointer: CurrentReleasePointer | null): Promise<void> {
  const raw = await optional(readFile(join(stageDir, JOURNAL_FILE), 'utf8'));
  if (raw !== null) {
    const { releaseId, paths } = PromotionSchema.parse(JSON.parse(raw));
    if (releaseId !== pointer?.releaseId && releaseId !== pointer?.previousReleaseId) {
      const manifestPath = join(releasesDirFor(dataDir), releaseId, MANIFEST_FILE);
      const manifestText = await optional(readFile(manifestPath, 'utf8'));
      const protectedPaths = new Set<string>();
      if (manifestText !== null) {
        // Rollback can remove a published release from both pointer slots. Preserve its replay inputs.
        const manifest = ReleaseManifestSchema.parse(JSON.parse(manifestText));
        if (manifest.releaseId !== releaseId) throw new Error('The promotion journal release does not match its manifest');
        for (const input of manifest.inputs) protectedPaths.add(input.path);
      }
      for (const path of paths) {
        if (protectedPaths.has(path)) continue;
        const dest = join(dataDir, path);
        const destStat = await optional(lstat(dest, { bigint: true }));
        const stagedStat = await optional(stat(join(stageDir, path), { bigint: true }));
        if (destStat && stagedStat && destStat.dev === stagedStat.dev && destStat.ino === stagedStat.ino) {
          await rm(dest);
        }
      }
    }
  }
  await rm(stageDir, { recursive: true, force: true });
}

export async function checkStatusPath(releasesDir: string): Promise<void> {
  const existing = await optional(lstat(join(releasesDir, REFRESH_STATUS_FILE)));
  if (existing && !existing.isFile()) throw new Error('Invalid refresh status file');
  // Fail before ingestion/publication if the volume cannot persist an attempt result.
  const path = join(releasesDir, `.refresh-${randomUUID()}.tmp`);
  const file = await open(path, 'wx');
  try {
    await file.close();
  } finally {
    await rm(path, { force: true });
  }
}

export async function writeStatus(releasesDir: string, result: object): Promise<void> {
  await writeAtomic(join(releasesDir, REFRESH_STATUS_FILE), `${JSON.stringify(result)}\n`);
  await syncDirectory(releasesDir).catch(() => undefined);
}
