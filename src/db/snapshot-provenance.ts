import type { FilingCoverage, ManifestInput, SnapshotSourceMode } from '../shared/contracts.ts';

export const SAMPLE_INPUTS_DIR = 'sample-inputs';
export const SAMPLE_EXTRACTION_TIMESTAMP = '2026-12-01T15:00:00.000Z';

const LEGACY_SAMPLE_PATHS = new Set(['raw/13d/phase1-campaigns.json', 'raw/form4/phase3-form4.json', 'raw/13f/phase4-13f.json']);
// The old bootstrap wrote the test fixtures directly to raw/ and added synthetic Form 4 rows.
const LEGACY_ENRICHED_FORM4_SHA256 = '707967d38172006c596350ad868b15b62876d6ebf82ddf6cc3748309c38dfc9d';
const LEGACY_COPIED_FIXTURE_SHA256 = new Set([
  'df3bb5c605f0ee87dbaaa3624607aab65561850cb292b162d8d1aa5c4de98d08',
  '389a16b0ae27eb8c827c2daab5b2572d9034d3baa08eb946007428edcc21f34e',
]);
const LEGACY_SAMPLE_CAMPAIGNS = new Set(['0001944048:0001517137', '0000092380:0001791786', '0001864843:0001510281']);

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
    (sourceMode === 'edgar_release' && LEGACY_COPIED_FIXTURE_SHA256.has(input.sha256)) ||
    (input.kind === 'extraction' && isSyntheticExtraction(contents.get(input.path))),
  );
  if (contaminated.length > 0) {
    throw new Error(`Sample inputs in live roots: ${contaminated.map(({ path }) => path).join(', ')}. See docs/snapshot-provenance.md.`);
  }
}

function isSyntheticExtraction(bytes: Buffer | undefined): boolean {
  if (!bytes) return false;
  try {
    const sidecar = JSON.parse(bytes.toString('utf8'));
    return sidecar?.syntheticDemo === true || (
      sidecar?.extractedAt === SAMPLE_EXTRACTION_TIMESTAMP &&
      sidecar.status === 'citations_valid' &&
      LEGACY_SAMPLE_CAMPAIGNS.has(sidecar.campaignKey)
    );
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
