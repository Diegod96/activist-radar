import type { FilingCoverage, ManifestInput, SnapshotSourceMode } from '../shared/contracts.ts';
import { canonicalJson, sha256String } from '../shared/hash.ts';
import { isSyntheticDemoExtraction } from '../ai/sample-provenance.ts';

export const SAMPLE_INPUTS_DIR = 'sample-inputs';

const LEGACY_SAMPLE_PATHS = new Set(['raw/13d/phase1-campaigns.json', 'raw/form4/phase3-form4.json', 'raw/13f/phase4-13f.json']);
// The old bootstrap wrote the test fixtures directly to raw/ and added synthetic Form 4 rows.
const LEGACY_ENRICHED_FORM4_SHA256 = '707967d38172006c596350ad868b15b62876d6ebf82ddf6cc3748309c38dfc9d';
const LEGACY_COPIED_FIXTURE_SHA256 = new Set([
  'df3bb5c605f0ee87dbaaa3624607aab65561850cb292b162d8d1aa5c4de98d08',
  '389a16b0ae27eb8c827c2daab5b2572d9034d3baa08eb946007428edcc21f34e',
]);
const FORM4_FIXTURE_ACCESSIONS = new Set([
  '0001910001-26-000101', '0001910002-26-000102', '0001910002-26-000103',
  '0001910003-26-000104', '0001910003-26-000105', '0001910004-26-000106',
  '0001910005-26-000107', '0001920001-26-000201', '0001920002-26-000202',
  '0001930001-26-000301', '0001930002-26-000302', '0001940001-26-000401',
  '0001940003-26-000402', '0001950001-26-000501', '0001950001-26-000502',
  '0001960001-26-000601', '0001960002-26-000602',
]);

// Bounded checks for small known demo bundles. The normal build scan streams other raw files.
const MAX_FIXTURE_BYTES = 128 * 1024;
const LEGACY_BUNDLE_DIGESTS = [
  { anchor: '0000921895-25-000811', digest: '04bb0a026429fdea0fd7bc8032ae62928437a3d1b05cd73c751894116b4b345e' },
  { anchor: '0001517137-26-000012', digest: '02049372be94a553f0da6447900e22bd49f3ea708ad61b5890ae6a8366e4a5fe' },
];

export function assertNoSampleInputs(
  inputs: ManifestInput[],
  contents: ReadonlyMap<string, Buffer>,
  sourceMode: SnapshotSourceMode,
): void {
  if (sourceMode === 'sample_fixtures') return;
  const contaminated = inputs.filter((input) =>
    input.path.startsWith(`${SAMPLE_INPUTS_DIR}/`) ||
    LEGACY_SAMPLE_PATHS.has(input.path) ||
    input.sha256 === LEGACY_ENRICHED_FORM4_SHA256 ||
    LEGACY_COPIED_FIXTURE_SHA256.has(input.sha256) ||
    (input.kind === 'raw' && isReformattedFixture(contents.get(input.path))) ||
    (input.kind === 'extraction' && isSyntheticExtraction(contents.get(input.path))),
  );
  if (contaminated.length > 0) {
    throw new Error(`Sample inputs in live roots: ${contaminated.map(({ path }) => path).join(', ')}. See docs/snapshot-provenance.md.`);
  }
}

export function assertNotSampleForm4Filing(path: string, accession: string): void {
  if (FORM4_FIXTURE_ACCESSIONS.has(accession)) {
    throw new Error(`Sample inputs in live roots: ${path} contains simulated Form 4 filing ${accession}. See docs/snapshot-provenance.md.`);
  }
}

// Only the outer campaign list and 13F collections are unordered. Preserve the
// sequence within each record, including the filing history of a campaign.
function fixtureDigest(bundle: unknown): string {
  const sortedRecords = (rows: unknown[]) => rows.map(canonicalJson).sort();
  if (Array.isArray(bundle)) return sha256String(canonicalJson(sortedRecords(bundle)));
  const collections = Object.entries(bundle ?? {}).map(([key, value]) =>
    [key, Array.isArray(value) ? sortedRecords(value) : value],
  );
  return sha256String(canonicalJson(Object.fromEntries(collections)));
}

function isReformattedFixture(bytes: Buffer | undefined): boolean {
  if (!bytes || bytes.length > MAX_FIXTURE_BYTES) return false;
  const candidate = LEGACY_BUNDLE_DIGESTS.find(({ anchor }) => bytes.includes(anchor));
  if (!candidate) return false;
  try {
    return fixtureDigest(JSON.parse(bytes.toString('utf8'))) === candidate.digest;
  } catch {
    return false;
  }
}

function isSyntheticExtraction(bytes: Buffer | undefined): boolean {
  if (!bytes) return false;
  try {
    return isSyntheticDemoExtraction(JSON.parse(bytes.toString('utf8')));
  } catch {
    // The builder reports malformed sidecars through its usual validation.
    return false;
  }
}

export function filingDateRange(filings: Iterable<{ filingDate: string }>): FilingCoverage['schedule13d'] {
  let earliest: string | undefined;
  let latest: string | undefined;
  for (const { filingDate } of filings) {
    if (earliest === undefined || filingDate < earliest) earliest = filingDate;
    if (latest === undefined || filingDate > latest) latest = filingDate;
  }
  return earliest && latest ? { earliest, latest } : null;
}
