import type { HealthResponse } from '../../src/server/app.ts';

/** `/api/health` body for an EDGAR release unless another mode is supplied, or for none when `releaseId` is null. */
export function health(
  releaseId: string | null,
  { builtAt = '2026-12-06T14:05:00.000Z', sourceMode = 'edgar_release', filingCoverage = null, servedSequence = null }: Partial<HealthResponse> = {},
): HealthResponse {
  if (releaseId === null) return { ok: true, releaseId, builtAt: null, sourceMode: null, filingCoverage: null, servedSequence: null };
  return { ok: true, releaseId, builtAt, sourceMode, filingCoverage, servedSequence };
}
