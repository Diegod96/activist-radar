import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isForm4Input, readReleaseManifest, type DbLocationOptions } from '../db/builder.ts';
import { form13fArchiveStemToQuarterKey } from '../sec/edgar-index.ts';
import { ownerSetKey } from '../ingest/form4/reconciler.ts';
import { Form4FilingInputSchema, type Form4FilingInput, type ReleaseManifest } from '../shared/contracts.ts';
import { sha256File } from '../shared/hash.ts';
import { DEFAULT_RETAINED_13F_QUARTERS, quarterParts, shiftDay, type Checkpoint } from './refresh-state.ts';

export const DEFAULT_RETAINED_FORM4_DAYS = 180;
const FORM4_DAILY_BUNDLE = /^raw\/form4\/form4-daily-[a-f0-9]{64}\.json$/;
const FORM4_FILINGS = z.array(Form4FilingInputSchema);

/** Verifies the local input files against the active manifest, which Postgres holds even when this disk is new. */
export async function verifyRetainedManifest(
  dataDir: string, releasesDir: string, releaseId: string, options?: DbLocationOptions,
): Promise<ReleaseManifest> {
  const manifest = await readReleaseManifest(releasesDir, releaseId, options);
  if (!manifest || manifest.releaseId !== releaseId || manifest.sourceMode === 'sample_fixtures') throw new Error('Invalid active release');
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

export function checkArchiveCoverage(checkpoint: Checkpoint, manifest: ReleaseManifest): void {
  const paths = new Set(manifest.inputs.map((input) => input.path));
  for (const [id, archive] of Object.entries(checkpoint.archives)) {
    const number = Number(id.slice(0, 4)) * 4 + Number(id[6]) - 1;
    const { year, quarter } = quarterParts(number);
    if (!archive.bundlePath.startsWith(archiveBundlePrefix(year, quarter)) || !paths.has(archive.bundlePath)) {
      throw new Error('The checkpoint archive is absent from the active manifest');
    }
  }
}

function archiveQuarterKeyFromInputPath(path: string): string | null {
  const refresh = /^raw\/13f\/form13f-refresh-(\d{4}q[1-4])-/.exec(path);
  if (refresh) return refresh[1]!;
  const manual = /^raw\/13f\/form13f-(?:bulk-)?([^/]+?)(?:_form13f)?-[a-f0-9]{64}\.json$/.exec(path);
  return manual ? form13fArchiveStemToQuarterKey(manual[1]!) : null;
}

/** The oldest 13F quarter to retain, or null when everything known fits within `max` quarters. */
export function archiveCutoff(paths: string[], checkpoint: Checkpoint, max: number): string | null {
  const known = new Set([...Object.keys(checkpoint.archives), ...checkpoint.pendingArchiveRetries ?? []]);
  for (const path of paths) {
    const key = archiveQuarterKeyFromInputPath(path);
    if (key) known.add(key.toUpperCase().replace('Q', '-Q'));
  }
  const newest = [...known].sort().slice(-max);
  return newest.length < known.size ? newest[0]! : null;
}

interface Form4Bundle {
  expired: boolean;
  /** Every `(issuer, owners, original filing date)` group in the bundle: the unit the reconciler links within. */
  groups: Set<string>;
  /** The groups that this bundle's own amendments change. */
  amended: Set<string>;
}

/** Null when the bundle cannot be read as Form 4 filings. */
async function readForm4Bundle(root: string, path: string, cutoff: string): Promise<Form4Bundle | null> {
  let filings: Form4FilingInput[];
  try {
    filings = FORM4_FILINGS.parse(JSON.parse(await readFile(join(root, path), 'utf8')));
  } catch {
    return null;
  }
  const groups = new Set<string>();
  const amended = new Set<string>();
  for (const filing of filings) {
    const originalDate = filing.formType === '4' ? filing.filingDate : filing.dateOfOrigSub;
    if (originalDate === null) continue;
    const group = `${filing.issuerCik}|${ownerSetKey(filing)}|${originalDate}`;
    groups.add(group);
    // Only purchase and sale lines are reconciled by the build.
    if (filing.formType === '4/A' && filing.transactions.some((tx) => /^[PS]$/i.test(tx.transCode.trim()))) amended.add(group);
  }
  return { expired: filings.length > 0 && filings.every(({ filingDate }) => filingDate < cutoff), groups, amended };
}

/**
 * Daily bundles wholly older than `cutoff`, minus any that share an amended group with a kept bundle.
 * Splitting such a group would withhold a kept amendment, or bring back lines that an expired one had
 * corrected. Keeping a bundle can link further ones, so this repeats until nothing changes.
 */
async function expiredForm4Bundles(
  dataDir: string, retained: string[], stageDir: string, staged: string[], cutoff: string,
): Promise<Set<string>> {
  const expired = new Map<string, Form4Bundle>();
  const kept: Form4Bundle[] = [];
  const amended = new Set<string>();
  for (const [root, paths] of [[dataDir, retained], [stageDir, staged]] as const) {
    for (const path of paths) {
      if (!isForm4Input({ path, kind: 'raw' })) continue;
      const bundle = await readForm4Bundle(root, path, cutoff);
      if (!bundle) continue;
      for (const group of bundle.amended) amended.add(group);
      if (root === dataDir && bundle.expired && FORM4_DAILY_BUNDLE.test(path)) expired.set(path, bundle);
      else kept.push(bundle);
    }
  }
  const linked = new Set<string>();
  for (let bundle = kept.pop(); bundle; bundle = kept.pop()) {
    for (const group of bundle.groups) if (amended.has(group)) linked.add(group);
    if (kept.length > 0) continue;
    for (const [path, candidate] of expired) {
      if (![...candidate.groups].some((group) => linked.has(group))) continue;
      expired.delete(path);
      kept.push(candidate);
    }
  }
  return new Set(expired.keys());
}

export interface RefreshRetention {
  /** Where retained inputs live. Form 4 bundles are only pruned when it is given. */
  dataDir?: string;
  maxRetained13fQuarters?: number;
  maxRetainedForm4Days?: number;
}

export async function selectRefreshInputs(
  stageDir: string, staged: string[], manifest: ReleaseManifest | null, checkpoint: Checkpoint,
  {
    dataDir,
    maxRetained13fQuarters = DEFAULT_RETAINED_13F_QUARTERS,
    maxRetainedForm4Days = DEFAULT_RETAINED_FORM4_DAYS,
  }: RefreshRetention = {},
): Promise<ReadonlyMap<string, string>> {
  const archives = new Map(Object.entries(checkpoint.archives).map(([id, archive]) => [
    id.toLowerCase().replace('-', ''), archive.bundlePath,
  ]));
  const inputs = manifest?.inputs ?? [];
  const retained = inputs.map(({ path }) => path);
  const cutoff = archiveCutoff([...retained, ...staged], checkpoint, maxRetained13fQuarters);
  // Manual bulk imports are left alone.
  const expiredArchive = (path: string) => {
    const match = /^raw\/13f\/form13f-refresh-(\d{4})q([1-4])-/.exec(path);
    return match !== null && cutoff !== null && `${match[1]}-Q${match[2]}` < cutoff;
  };
  const expiredForm4 = dataDir === undefined ? new Set<string>()
    : await expiredForm4Bundles(dataDir, retained, stageDir, staged, shiftDay(checkpoint.throughDate, -maxRetainedForm4Days));

  const selected = new Map<string, string>();
  for (const input of inputs) {
    const quarter = archiveQuarterKeyFromInputPath(input.path);
    const authoritative = quarter ? archives.get(quarter) : undefined;
    if (authoritative && authoritative !== input.path) continue;
    if (!expiredArchive(input.path) && !expiredForm4.has(input.path)) selected.set(input.path, input.sha256);
  }
  for (const path of staged) {
    if (!selected.has(path) && !expiredArchive(path)) selected.set(path, await sha256File(join(stageDir, path)));
  }
  return selected;
}
