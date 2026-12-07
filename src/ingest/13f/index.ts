/**
 * Form 13F pipeline entry point: raw bundle → ingestion gates (Gate A unit scale, Gate B
 * denominator, amendment chain) → deterministic cohort analytics (six-condition portfolio gate,
 * conviction, split-adjusted deltas, pairwise overlap). No LLM math anywhere.
 */
import type { z } from 'zod';
import type { Form13fBundleInput, Form13fBundleInputSchema } from '../../shared/contracts.ts';
import { evaluate13fBundle, type Evaluate13fBundleOptions, type Form13fBundleEvaluation } from './gates.ts';
import { compute13fCohortAnalytics, type Computed13fCohort } from './portfolio.ts';

export * from './gates.ts';
export * from './portfolio.ts';
export * from './coverage-chain.ts';
export * from './security-resolver.ts';

export interface Form13fPipelineResult {
  evaluated: Form13fBundleEvaluation;
  cohort: Computed13fCohort;
}

/** Runs `evaluate13fBundle` then `compute13fCohortAnalytics` over the bundle's split events. */
export function run13fPipeline(
  bundle: Form13fBundleInput | z.input<typeof Form13fBundleInputSchema>,
  options: Evaluate13fBundleOptions = {},
): Form13fPipelineResult {
  const evaluated = evaluate13fBundle(bundle, options);
  const cohort = compute13fCohortAnalytics(evaluated.managerQuarters, bundle.splitEvents ?? []);
  return { evaluated, cohort };
}
