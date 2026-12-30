/** Builds releases from synthetic bundles and returns what the site then answers. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportReleaseSnapshot } from '../../../src/cli/export-demo.ts';
import { buildRelease } from '../../../src/db/builder.ts';
import { fixture, fixtureFiles } from '../../restore/fixture.ts';

/** Input files by path under the data directory. */
export type Files = Map<string, unknown>;

/** The inputs of the frozen releases P, A and B together. */
export const releaseFiles = (): Files =>
  new Map((['p', 'a', 'b'] as const).flatMap((name) => [...fixtureFiles(name)].map(([path, text]): [string, unknown] => [path, JSON.parse(text)])));

/** Runs the real parse, merge and build over these files in PGlite, and returns every API response. */
export async function derive(files: Files) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-filings-'));
  try {
    for (const [path, content] of files) {
      await mkdir(dirname(join(dataDir, path)), { recursive: true });
      await writeFile(join(dataDir, path), `${JSON.stringify(content)}\n`);
    }
    await buildRelease({ dataDir, releaseId: 'filings', builtAt: '2026-12-24T12:00:00.000Z', activeAiProfile: fixture.activeAiProfile, sourceMode: 'unknown' });
    return await exportReleaseSnapshot(dataDir, join(dataDir, 'export.json'));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}
