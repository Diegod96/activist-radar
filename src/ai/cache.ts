/**
 * Extraction sidecar cache: data/cache/extractions/<cacheKey>.json. Reads fail loudly on
 * corruption (never silently re-extract), and writes are atomic (temp file, fsync, rename).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type CampaignExtractionSidecar, CampaignExtractionSidecarSchema } from '../shared/contracts.ts';
import type { PinnedAiProfile } from '../shared/ai-profile.ts';
import { isSyntheticDemoExtraction } from './sample-provenance.ts';
import {
  type ReconstructCampaignInput,
  type ReconstructedCampaignWithCacheKey,
  reconstructCampaignAndCacheKey,
} from '../ingest/13d/state-machine.ts';
import { cacheKeyOptionsForProfile } from './config.ts';

export const DEFAULT_EXTRACTIONS_CACHE_DIR = 'data/cache/extractions';

export class CorruptCacheError extends Error {
  override readonly name = 'CorruptCacheError';
  readonly cachePath: string;
  readonly reason: string;

  constructor(cachePath: string, reason: string, remedy = 'Delete it and re-run `pnpm extract`.') {
    super(`Corrupt extraction cache file ${cachePath}: ${reason}. ${remedy}`);
    this.cachePath = cachePath;
    this.reason = reason;
  }
}

export function extractionSidecarPath(cacheDir: string, cacheKey: string): string {
  return join(cacheDir, `${cacheKey}.json`);
}

/**
 * Reads a sidecar, or null when none exists.
 * @throws CorruptCacheError on invalid JSON, schema failure or a cacheKey mismatch.
 */
export async function readExtractionSidecar(cacheDir: string, cacheKey: string): Promise<CampaignExtractionSidecar | null> {
  const path = extractionSidecarPath(cacheDir, cacheKey);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new CorruptCacheError(path, `invalid JSON (${(error as Error).message})`);
  }
  if (isSyntheticDemoExtraction(json)) {
    throw new CorruptCacheError(
      path,
      'contains a simulated demo extraction',
      'Move it outside the live cache and re-run `pnpm extract` on confirmed EDGAR inputs. See docs/snapshot-provenance.md.',
    );
  }
  const parsed = CampaignExtractionSidecarSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new CorruptCacheError(path, `schema validation failed (${issues})`);
  }
  if (parsed.data.cacheKey !== cacheKey) {
    throw new CorruptCacheError(path, `cacheKey ${parsed.data.cacheKey} does not match file name ${cacheKey}`);
  }
  return parsed.data;
}

/** Validates and atomically writes a sidecar; returns its final path. */
export async function writeExtractionSidecarAtomic(cacheDir: string, sidecar: CampaignExtractionSidecar): Promise<string> {
  const valid = CampaignExtractionSidecarSchema.parse(sidecar);
  await mkdir(cacheDir, { recursive: true });
  const finalPath = extractionSidecarPath(cacheDir, valid.cacheKey);
  const tmpPath = join(cacheDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    const handle = await open(tmpPath, 'w');
    try {
      await handle.writeFile(`${JSON.stringify(valid, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, finalPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return finalPath;
}

/** Reconstructs the campaign and derives the cache key pinned to `profile`. */
export function reconstructCampaignForExtraction(
  input: ReconstructCampaignInput,
  profile: PinnedAiProfile,
  parserConfigDigest?: string,
): ReconstructedCampaignWithCacheKey {
  return reconstructCampaignAndCacheKey(input, profile.profileId, cacheKeyOptionsForProfile(profile, parserConfigDigest));
}
