import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { exportReleaseSnapshot } from '../../src/cli/export-demo.ts';
import { releaseRef } from '../../src/db/publication.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { commitFixture, EXPECTED_FILE, fixture, fixtureFiles, guestMetadata } from './fixture.ts';

const NAMES = ['p', 'a', 'b'] as const;

it('names every content-addressed fixture file after its bytes', () => {
  for (const [path, content] of NAMES.flatMap((name) => [...fixtureFiles(name)])) {
    const digest = /^raw\/.*-([0-9a-f]{64})\.json$/.exec(path)?.[1];
    if (path.startsWith('raw/')) expect(digest, path).toBe(sha256String(content));
  }
});

it('builds the frozen manifests, digests and API responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ar-restore-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const expected: Record<string, unknown> = {};
  for (const name of NAMES) {
    const manifest = await commitFixture(dir, name);
    // Release metadata is compared with the manifest, apart from the content a rebuild must reproduce.
    const { releaseId, builtAt, sourceMode, filingCoverage, servedSequence, ...responses } = await exportReleaseSnapshot(dir, join(dir, 'export.json'));
    expect({ releaseId, builtAt, sourceMode, filingCoverage, servedSequence }).toEqual(guestMetadata(manifest, null));
    expected[name] = { ref: releaseRef({ manifest, checkpoint: fixture.releases[name].checkpoint }), manifest, responses };

    // The three features the drill depends on.
    const [campaign] = Object.values(responses.campaignDetails);
    expect(campaign!.filings.map((filing) => filing.formType)).toEqual(name === 'b' ? ['SCHEDULE 13D', 'SCHEDULE 13D/A'] : ['SCHEDULE 13D']);
    expect(responses.clustersByWindow['14d'].clusters).toHaveLength(name === 'p' ? 0 : 1);
    expect(responses.availableQuarters).toHaveLength(name === 'p' ? 1 : 2);
  }
  await expect(`${JSON.stringify(expected, null, 1)}\n`).toMatchFileSnapshot(EXPECTED_FILE);
});
