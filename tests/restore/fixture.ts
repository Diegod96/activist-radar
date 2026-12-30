/** Loads the frozen releases P, A and B. `inputs.json` is what they are built from, `expected.json` what they must produce. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchiveCoverage } from '../../src/cli/refresh-inputs.ts';
import { writeCheckpointToDb, type Checkpoint } from '../../src/cli/refresh-state.ts';
import { buildRelease, type BuildReleaseOptions } from '../../src/db/builder.ts';
import type { ReleaseManifest } from '../../src/shared/contracts.ts';

export type FixtureName = 'p' | 'a' | 'b';

interface FixtureRelease {
  releaseId: string;
  builtAt: string;
  checkpoint: Checkpoint;
  /** Files this release adds to the one before it. */
  files: Record<string, unknown>;
}

const FIXTURES = new URL('../fixtures/ar-restore/', import.meta.url);
export const EXPECTED_FILE = fileURLToPath(new URL('expected.json', FIXTURES));
export const fixture = JSON.parse(await readFile(new URL('inputs.json', FIXTURES), 'utf8')) as {
  activeAiProfile: string;
  releases: Record<FixtureName, FixtureRelease>;
};

/** The exact bytes of each file that `name` adds, by path under the data directory. */
export function fixtureFiles(name: FixtureName): Map<string, string> {
  return new Map(Object.entries(fixture.releases[name].files).map(([path, content]) => [path, `${JSON.stringify(content)}\n`]));
}

export async function writeFixtureFiles(dataDir: string, name: FixtureName): Promise<void> {
  for (const [path, content] of fixtureFiles(name)) {
    await mkdir(dirname(join(dataDir, path)), { recursive: true });
    await writeFile(join(dataDir, path), content);
  }
}

/** What a guest is told about a release. The sequence is null outside protected reads. */
export function guestMetadata({ releaseId, builtAt, sourceMode, filingCoverage }: ReleaseManifest, servedSequence: number | null) {
  return { releaseId, builtAt, sourceMode, filingCoverage, servedSequence };
}

export type Reservation = NonNullable<BuildReleaseOptions['reservation']>;

/** Options that commit a fixture release and its checkpoint in one transaction, under `reservation`. Write its files first. */
export function fixtureBuild(dataDir: string, name: FixtureName, reservation?: Reservation): BuildReleaseOptions {
  const { releaseId, builtAt, checkpoint } = fixture.releases[name];
  return {
    dataDir, releaseId, builtAt, activeAiProfile: fixture.activeAiProfile, sourceMode: 'unknown', reservation,
    onBeforeCommit: (conn) => writeCheckpointToDb(conn, releaseId, checkpoint),
  };
}

/** Writes the files, then builds and commits. The first release needs no reservation; later ones do once a baseline is admitted. */
export async function commitFixture(dataDir: string, name: FixtureName, reservation?: Reservation): Promise<ReleaseManifest> {
  await writeFixtureFiles(dataDir, name);
  const manifest = await buildRelease(fixtureBuild(dataDir, name, reservation));
  checkArchiveCoverage(fixture.releases[name].checkpoint, manifest);
  return manifest;
}
