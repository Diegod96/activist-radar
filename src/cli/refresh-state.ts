import { open, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { canOpenDb, type DbLocationOptions } from '../db/builder.ts';
import { openDatabase, type SqlExecutor } from '../db/pg-client.ts';
import { form13fArchiveWindow, XML_13D_MANDATE_DATE } from '../sec/edgar-index.ts';
import { syncDirectory } from './refresh-files.ts';

export const REFRESH_CHECKPOINT_FILE = 'refresh-checkpoint.json';
/** Runs a filing may fail before refresh skips it with a warning. */
export const POISON_FAILURE_THRESHOLD = 3;
export const DEFAULT_RETAINED_13F_QUARTERS = 5;
const DAY_MS = 86_400_000;
const RECHECK_13F_DAYS = 7;
const ARCHIVE_LAG_DAYS = 21;
const MIN_QUARTER = 2023 * 4;
const ISO_DATE = z.iso.date();
const QUARTER = z.string().regex(/^\d{4}-Q[1-4]$/);
const ACCESSIONS = z.array(z.string().regex(/^\d{10}-\d{2}-\d{6}$/));
const ArchiveModeSchema = z.enum(['seed_only', 'full_universe']);
export type ArchiveIngestMode = z.infer<typeof ArchiveModeSchema>;
const ArchiveSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  checkedOn: ISO_DATE,
  bundlePath: z.string(),
  mode: ArchiveModeSchema.optional(),
});
const CheckpointSchema = z.object({
  version: z.literal(1),
  seedHash: z.string().regex(/^[0-9a-f]{64}$/),
  activeAiProfile: z.string().min(1).nullable(),
  firstDate: ISO_DATE,
  throughDate: ISO_DATE,
  seen: z.record(ISO_DATE, z.object({ '13d': ACCESSIONS, form4: ACCESSIONS })),
  firstQuarter: QUARTER,
  /** The quarter coverage began at, kept once retention has moved `firstQuarter` forward. */
  initialQuarter: QUARTER.optional(),
  throughQuarter: QUARTER.nullable(),
  archives: z.record(QUARTER, ArchiveSchema),
  pendingArchiveRetries: z.array(QUARTER).optional(),
});

export type Checkpoint = z.infer<typeof CheckpointSchema>;
export type DailySource = keyof Checkpoint['seen'][string];

export function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function shiftDay(date: string, days: number): string {
  return isoDay(new Date(Date.parse(date) + days * DAY_MS));
}

export function quarterNumber(date: Date): number {
  return date.getUTCFullYear() * 4 + Math.floor(date.getUTCMonth() / 3);
}

export function parseQuarter(value: string): number {
  QUARTER.parse(value);
  return Number(value.slice(0, 4)) * 4 + Number(value[6]) - 1;
}

export function quarterParts(number: number): { id: string; year: number; quarter: 1 | 2 | 3 | 4 } {
  const year = Math.floor(number / 4);
  const quarter = (number % 4 + 1) as 1 | 2 | 3 | 4;
  return { id: `${year}-Q${quarter}`, year, quarter };
}

export function dateWindow(
  checkpoint: Checkpoint | null, today: string, from: string | undefined, maxDays: number, overlapDays: number,
): { first: string; start: string; end: string; retainFrom: string } {
  const cutoff = shiftDay(today, -1);
  const first = checkpoint?.firstDate ?? from ?? [shiftDay(today, -7), XML_13D_MANDATE_DATE].sort()[1]!;
  ISO_DATE.parse(first);
  const through = checkpoint?.throughDate;
  if (first < XML_13D_MANDATE_DATE || first > cutoff || (through && (through > cutoff || through < first))) {
    throw new Error('Invalid refresh date range');
  }
  const next = through ? shiftDay(through, 1) : first;
  const start = [first, shiftDay(next, -overlapDays)].sort()[1]!;
  const end = [cutoff, shiftDay(next, maxDays - 1)].sort()[0]!;
  const retainFrom = [first, shiftDay(end, 1 - overlapDays)].sort()[1]!;
  return { first, start, end, retainFrom };
}

function latestEligibleArchiveQuarter(today: string): number {
  let q = quarterNumber(new Date(today));
  while (q >= MIN_QUARTER) {
    const { year, quarter } = quarterParts(q);
    if (shiftDay(form13fArchiveWindow(year, quarter).endDate, ARCHIVE_LAG_DAYS) <= today) {
      return q;
    }
    q--;
  }
  return MIN_QUARTER - 1;
}

/** Highest contiguous quarter covered in `archives` starting at `firstQuarter`, or `null` if `firstQuarter` is absent. */
export function contiguousThroughQuarter(firstQuarter: string, archives: Checkpoint['archives']): string | null {
  let q = parseQuarter(firstQuarter);
  let last: number | null = null;
  while (archives[quarterParts(q).id]) {
    last = q;
    q++;
  }
  return last !== null ? quarterParts(last).id : null;
}

/** Drops quarters before `cutoff` and advances `firstQuarter` so they are not downloaded again. */
export function pruneCheckpointArchives(checkpoint: Checkpoint, cutoff: string | null): void {
  if (cutoff === null) return;
  if (checkpoint.firstQuarter < cutoff) {
    checkpoint.initialQuarter ??= checkpoint.firstQuarter;
    checkpoint.firstQuarter = cutoff;
  }
  checkpoint.archives = Object.fromEntries(Object.entries(checkpoint.archives).filter(([id]) => id >= cutoff));
  const pending = checkpoint.pendingArchiveRetries?.filter((id) => id >= cutoff);
  if (pending?.length) checkpoint.pendingArchiveRetries = pending;
  else delete checkpoint.pendingArchiveRetries;
}

export function archiveWindow(
  checkpoint: Checkpoint | null, today: string, from: string | undefined, maxQuarters: number,
  targetMode?: ArchiveIngestMode,
): { first: string; through: string; due: number[] } {
  const eligible = latestEligibleArchiveQuarter(today);
  const first = parseQuarter(checkpoint?.firstQuarter ?? from ?? quarterParts(Math.max(MIN_QUARTER, eligible - 1)).id);
  const through = checkpoint?.throughQuarter ? parseQuarter(checkpoint.throughQuarter) : first - 1;
  if (first < MIN_QUARTER || first > eligible || through > eligible || through < first - 1) {
    throw new Error('Invalid refresh archive range');
  }
  const end = Math.min(eligible, through + maxQuarters);
  const dueSet = new Set<number>();
  for (const id of checkpoint?.pendingArchiveRetries ?? []) {
    const q = parseQuarter(id);
    if (q >= first && q <= eligible) dueSet.add(q);
  }
  if (targetMode !== undefined && checkpoint) {
    for (const [id, archive] of Object.entries(checkpoint.archives)) {
      const q = parseQuarter(id);
      if (q >= first && q <= eligible && (archive.mode ?? 'full_universe') !== targetMode) {
        dueSet.add(q);
      }
    }
  }
  for (let q = first; q <= end; q++) {
    const last = checkpoint?.archives[quarterParts(q).id];
    if (!last || (q >= Math.max(first, through - 1) && last.checkedOn <= shiftDay(today, -RECHECK_13F_DAYS))) {
      dueSet.add(q);
    }
  }
  const due = [...dueSet].sort((a, b) => a - b);
  return { first: quarterParts(first).id, through: quarterParts(end).id, due };
}

/** Reads a release's checkpoint from Postgres/PGlite, else from its local copy. */
export async function readCheckpoint(releaseDir: string, options?: DbLocationOptions): Promise<Checkpoint | null> {
  const releasesDir = dirname(releaseDir);
  if (canOpenDb(releasesDir, options)) {
    const db = await openDatabase({ databaseUrl: options?.databaseUrl, releasesDir });
    try {
      const rows = await db.withConnection((conn) => conn.query<{ checkpoint_json: unknown }>(
        'SELECT checkpoint_json FROM activist_radar.release_checkpoints WHERE release_id = $1',
        [basename(releaseDir)],
      ));
      const raw = rows[0]?.checkpoint_json;
      if (raw !== undefined) return CheckpointSchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
    } finally {
      await db.close();
    }
  }
  try {
    return CheckpointSchema.parse(JSON.parse(await readFile(join(releaseDir, REFRESH_CHECKPOINT_FILE), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Call inside the publish transaction so the checkpoint, manifest and pointer commit together. */
export async function writeCheckpointToDb(conn: SqlExecutor, releaseId: string, checkpoint: Checkpoint): Promise<void> {
  await conn.query(
    `INSERT INTO activist_radar.release_checkpoints (release_id, checkpoint_json, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (release_id) DO UPDATE SET checkpoint_json = EXCLUDED.checkpoint_json, updated_at = now()`,
    [releaseId, JSON.stringify(CheckpointSchema.parse(checkpoint))],
  );
}

export async function writeCheckpoint(releaseDir: string, checkpoint: Checkpoint): Promise<void> {
  const file = await open(join(releaseDir, REFRESH_CHECKPOINT_FILE), 'wx');
  try {
    await file.writeFile(`${JSON.stringify(CheckpointSchema.parse(checkpoint))}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(releaseDir);
}

export interface PoisonFiling {
  source: DailySource;
  failureCount: number;
  lastError: string;
  skipped: boolean;
}

export async function readPoisonFilings(conn: SqlExecutor): Promise<Map<string, PoisonFiling>> {
  const rows = await conn.query<{
    accession: string; source: DailySource; failure_count: number; last_error: string; skipped_at: string | null;
  }>('SELECT accession, source, failure_count, last_error, skipped_at FROM activist_radar.refresh_poison_filings');
  return new Map(rows.map((row) => [row.accession, {
    source: row.source,
    failureCount: row.failure_count,
    lastError: row.last_error,
    skipped: row.skipped_at !== null,
  }]));
}

/** Counts one more failure, and marks the filing skipped once it reaches the threshold. */
export async function recordPoisonFailure(
  conn: SqlExecutor, source: DailySource, accession: string, error: string, now: string,
): Promise<PoisonFiling> {
  const [row] = await conn.query<{ failure_count: number; skipped_at: string | null }>(
    `INSERT INTO activist_radar.refresh_poison_filings AS p
       (accession, source, failure_count, last_error, first_failed_at, last_failed_at, skipped_at)
     VALUES ($1, $2, 1, $3, $4, $4, CASE WHEN 1 >= $5::INTEGER THEN $4 END)
     ON CONFLICT (accession) DO UPDATE SET
       source = EXCLUDED.source,
       failure_count = p.failure_count + 1,
       last_error = EXCLUDED.last_error,
       last_failed_at = EXCLUDED.last_failed_at,
       skipped_at = COALESCE(p.skipped_at, CASE WHEN p.failure_count + 1 >= $5::INTEGER THEN EXCLUDED.last_failed_at END)
     RETURNING failure_count, skipped_at`,
    [accession, source, error, now, POISON_FAILURE_THRESHOLD],
  );
  return { source, failureCount: row!.failure_count, lastError: error, skipped: row!.skipped_at !== null };
}

export async function clearPoisonFilings(conn: SqlExecutor, accessions: string[]): Promise<void> {
  await conn.query('DELETE FROM activist_radar.refresh_poison_filings WHERE accession = ANY($1::TEXT[])', [accessions]);
}
