import { canonicalJson, sha256String } from '../shared/hash.ts';

export const SAMPLE_EXTRACTION_TIMESTAMP = '2026-12-01T15:00:00.000Z';

// Hash the hand-written catalysts so a real extraction for the same campaign is unaffected.
const LEGACY_CATALYST_DIGESTS: ReadonlyMap<string, string> = new Map([
  ['0001864843:0001510281', '387df783147e3139868bade4a7b4875218599f25ddaa3d36bc28ef9559a2139c'],
  ['0001944048:0001517137', 'c0dac4a263c0de8ecf71a29cbc0e45d96ddd289dccf10d60336bcf2294ae8f30'],
  ['0000092380:0001791786', 'd7268973813695caef88ecf9a9ac44eb0f47cbb4b33968c2f433fe9cc0c45b2d'],
]);

export function isSyntheticDemoExtraction(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const sidecar = value as Record<string, unknown>;
  if (sidecar.syntheticDemo === true) return true;
  if (sidecar.extractedAt !== SAMPLE_EXTRACTION_TIMESTAMP || sidecar.status !== 'citations_valid' ||
      typeof sidecar.campaignKey !== 'string' || !Array.isArray(sidecar.catalysts)) return false;
  const digest = LEGACY_CATALYST_DIGESTS.get(sidecar.campaignKey);
  return digest !== undefined && sha256String(canonicalJson(sidecar.catalysts)) === digest;
}
