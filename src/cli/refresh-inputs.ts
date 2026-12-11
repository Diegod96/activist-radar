import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { MANIFEST_FILE, type BuildReleaseOptions } from '../db/builder.ts';
import { ReleaseManifestSchema } from '../shared/contracts.ts';
import { sha256File } from '../shared/hash.ts';
import { quarterParts, type Checkpoint } from './refresh-state.ts';

export type RefreshBuildOptions = BuildReleaseOptions & { sourceMode?: 'edgar_release' };

// Accept the provenance field when the AR-4 builder is present and replay older manifests too.
const RefreshManifestSchema = ReleaseManifestSchema.extend({
  sourceMode: z.enum(['edgar_release', 'sample_fixtures', 'unknown']).optional(),
});

type RefreshManifest = z.infer<typeof RefreshManifestSchema>;

export async function verifyRetainedManifest(dataDir: string, releasesDir: string, releaseId: string): Promise<RefreshManifest> {
  const manifest = RefreshManifestSchema.parse(JSON.parse(await readFile(join(releasesDir, releaseId, MANIFEST_FILE), 'utf8')));
  if (manifest.releaseId !== releaseId || manifest.sourceMode === 'sample_fixtures') throw new Error('Invalid active release');
  const paths = new Set<string>();
  for (const input of manifest.inputs) {
    const path = input.path;
    if (!/^(raw|cache\/(parsed-exhibits|extractions)|config)\//.test(path)
      || path.split('/').some((part) => !part || part.startsWith('.') || part.includes('\\')) || paths.has(path)) {
      throw new Error('Invalid retained manifest input');
    }
    paths.add(path);
    const absolute = join(dataDir, path);
    const info = await lstat(absolute);
    if (!info.isFile() || info.size !== input.bytes || await sha256File(absolute) !== input.sha256) {
      throw new Error('Retained input is missing or changed');
    }
  }
  return manifest;
}

export function archiveBundlePrefix(year: number, quarter: number): string {
  return `raw/13f/form13f-refresh-${year}q${quarter}-`;
}

export function checkArchiveCoverage(checkpoint: Checkpoint, manifest: RefreshManifest): void {
  const paths = new Set(manifest.inputs.map((input) => input.path));
  for (const [id, archive] of Object.entries(checkpoint.archives)) {
    const number = Number(id.slice(0, 4)) * 4 + Number(id[6]) - 1;
    const { year, quarter } = quarterParts(number);
    if (!archive.bundlePath.startsWith(archiveBundlePrefix(year, quarter)) || !paths.has(archive.bundlePath)) {
      throw new Error('The checkpoint archive is absent from the active manifest');
    }
  }
}

export async function selectRefreshInputs(
  stageDir: string, staged: string[], manifest: RefreshManifest | null, checkpoint: Checkpoint,
): Promise<ReadonlyMap<string, string>> {
  const archives = new Map(Object.entries(checkpoint.archives).map(([id, archive]) => [
    id.toLowerCase().replace('-', ''), archive.bundlePath,
  ]));
  const selected = new Map<string, string>();
  for (const input of manifest?.inputs ?? []) {
    const archive = /^raw\/13f\/form13f-refresh-(\d{4}q[1-4])-/.exec(input.path)
      ?? /^raw\/13f\/form13f-(?:bulk-)?(\d{4}q[1-4])(?:_form13f)?-[a-f0-9]{64}\.json$/.exec(input.path);
    const authoritative = archive && archives.get(archive[1]!);
    if (!authoritative || authoritative === input.path) selected.set(input.path, input.sha256);
  }
  for (const path of staged) {
    if (!selected.has(path)) selected.set(path, await sha256File(join(stageDir, path)));
  }
  return selected;
}
