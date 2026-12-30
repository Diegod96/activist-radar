/**
 * `pnpm build [--data-dir <path>] [--from-manifest <path>] [--source edgar_release|unknown] [--ai-profile <id>] [--release-id <id>]`
 *
 * Exit codes: 0 published, 1 build failed, 2 another build holds the lock,
 * 3 `--from-manifest` verification failed (missing or mutated input).
 */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, ManifestVerificationError, releasesDirFor } from '../db/builder.ts';
import { BuildLockHeldError } from '../db/lock.ts';
import { PublicationError } from '../db/publication.ts';
import { assertUnreservedWorkAllowed } from './refresh-files.ts';

const EXIT_BUILD_FAILED = 1;
const EXIT_LOCK_HELD = 2;
const EXIT_MANIFEST_MISMATCH = 3;

export async function runBuild(args: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'data-dir': { type: 'string' },
        'from-manifest': { type: 'string' },
        'ai-profile': { type: 'string' },
        'release-id': { type: 'string' },
        source: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    console.error(`[build] ${(error as Error).message}`);
    return EXIT_BUILD_FAILED;
  }
  const dataDir = values['data-dir'] ?? (process.env.ACTIVIST_DATA_DIR || 'data');

  try {
    const source = values.source;
    if (source !== undefined && source !== 'edgar_release' && source !== 'unknown') {
      throw new Error('--source must be edgar_release or unknown');
    }
    if (source !== undefined && values['from-manifest']) {
      throw new Error('--from-manifest preserves the source in the manifest and cannot be combined with --source');
    }
    const databaseUrl = process.env.DIRECT_URL || process.env.DATABASE_URL || undefined;
    const manifest = await buildRelease({
      dataDir,
      databaseUrl,
      onLockAcquired: async () => { await assertUnreservedWorkAllowed(releasesDirFor(dataDir), databaseUrl); },
      fromManifestPath: values['from-manifest'],
      activeAiProfile: values['ai-profile'] ?? (process.env.ACTIVIST_AI_PROFILE || null),
      releaseId: values['release-id'],
      sourceMode: source,
    });
    console.log(
      JSON.stringify(
        {
          releaseId: manifest.releaseId,
          builtAt: manifest.builtAt,
          sourceMode: manifest.sourceMode,
          filingCoverage: manifest.filingCoverage,
          releaseDir: resolve(join(releasesDirFor(dataDir), manifest.releaseId)),
          activeAiProfile: manifest.activeAiProfile,
          inputCount: manifest.inputs.length,
          stats: manifest.stats,
          fromManifest: values['from-manifest'] ?? null,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    if (error instanceof BuildLockHeldError) {
      console.error(`[build] lock held: ${error.message}`);
      return EXIT_LOCK_HELD;
    }
    if (error instanceof ManifestVerificationError) {
      console.error(`[build] ${error.message}`);
      return EXIT_MANIFEST_MISMATCH;
    }
    if (error instanceof PublicationError) {
      console.error(`[build] blocked: ${error.message}`);
      return EXIT_BUILD_FAILED;
    }
    console.error(`[build] failed: ${(error as Error).stack ?? String(error)}`);
    return EXIT_BUILD_FAILED;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await runBuild(process.argv.slice(2));
