import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { RawCampaignInputSchema } from '../db/builder.ts';
import { canonicalJson } from '../shared/hash.ts';
import {
  ActionStanceSchema,
  CatalystTypeSchema,
  PARAGRAPH_ID_REGEX,
  Thesis13DWireSchema,
  verifyThesisExtraction,
} from './schemas.ts';

const EvalExpectedCatalystSchema = z
  .object({
    catalystType: CatalystTypeSchema,
    actionStance: ActionStanceSchema,
    requiredParagraphIds: z.array(z.string().regex(PARAGRAPH_ID_REGEX)).min(1).optional(),
  })
  .strict();
type EvalExpectedCatalyst = z.infer<typeof EvalExpectedCatalystSchema>;

const EvalCaseSchema = z
  .object({
    caseId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    description: z.string().min(1),
    tags: z.array(z.string().min(1)),
    campaign: RawCampaignInputSchema,
    expectedCatalysts: z.array(EvalExpectedCatalystSchema),
  })
  .strict();
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const EvalDatasetSchema = z
  .object({
    datasetVersion: z.string().min(1),
    description: z.string().min(1),
    cases: z.array(EvalCaseSchema).min(1),
  })
  .strict()
  .superRefine((dataset, ctx) => {
    const seen = new Set<string>();
    dataset.cases.forEach(({ caseId }, index) => {
      if (seen.has(caseId)) {
        ctx.addIssue({ code: 'custom', path: ['cases', index, 'caseId'], message: 'duplicate caseId' });
      }
      seen.add(caseId);
    });
  });

export async function loadEvalDataset(path: string) {
  return EvalDatasetSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

export type Score = 0 | 1;

export interface EvalCaseGrade {
  schemaAndCitationsValid: Score;
  catalystStanceExactMatch: Score;
  requiredCitationsCovered: Score;
  overallExactMatch: Score;
  reasons: Array<'no_structured_output' | 'invalid_schema_or_citations' | 'catalyst_stance_mismatch' | 'missing_required_citations'>;
}

type CatalystPair = Pick<EvalExpectedCatalyst, 'catalystType' | 'actionStance'>;
const pairKey = (c: CatalystPair): string => `${c.catalystType}:${c.actionStance}`;

function coversRequiredCitations(
  expected: ReadonlyArray<EvalExpectedCatalyst>,
  predicted: ReadonlyArray<CatalystPair & { paragraphIds: string[] }>,
): boolean {
  const candidates = expected.map((gold) =>
    predicted.flatMap((actual, index) =>
      pairKey(gold) === pairKey(actual) &&
      (gold.requiredParagraphIds ?? []).every((id) => actual.paragraphIds.includes(id))
        ? [index]
        : [],
    ),
  );
  const assigned = new Map<number, number>();

  // Reassign earlier matches when necessary so duplicate catalyst pairs are order-independent.
  const assign = (goldIndex: number, visited: Set<number>): boolean => {
    for (const candidate of candidates[goldIndex]!) {
      if (visited.has(candidate)) continue;
      visited.add(candidate);
      const previous = assigned.get(candidate);
      if (previous === undefined || assign(previous, visited)) {
        assigned.set(candidate, goldIndex);
        return true;
      }
    }
    return false;
  };
  return candidates.every((_, index) => assign(index, new Set()));
}

/** Grades the final model output without copying any model-provided values into the report. */
export function gradeEvalCase(
  expected: ReadonlyArray<EvalExpectedCatalyst>,
  allowedParagraphIds: ReadonlySet<string>,
  output: unknown,
): EvalCaseGrade {
  const wire = Thesis13DWireSchema.safeParse(output);
  const schemaAndCitationsValid = verifyThesisExtraction(output, null, allowedParagraphIds).ok ? 1 : 0;
  const catalystStanceExactMatch =
    wire.success &&
    canonicalJson(expected.map(pairKey).sort()) === canonicalJson(wire.data.catalysts.map(pairKey).sort())
      ? 1
      : 0;
  const requiredCitationsCovered = wire.success && coversRequiredCitations(expected, wire.data.catalysts) ? 1 : 0;
  const overallExactMatch = schemaAndCitationsValid && catalystStanceExactMatch && requiredCitationsCovered ? 1 : 0;

  const reasons: EvalCaseGrade['reasons'] = [];
  if (output == null) reasons.push('no_structured_output');
  else if (!schemaAndCitationsValid) reasons.push('invalid_schema_or_citations');
  if (!catalystStanceExactMatch) reasons.push('catalyst_stance_mismatch');
  if (!requiredCitationsCovered) reasons.push('missing_required_citations');
  return { schemaAndCitationsValid, catalystStanceExactMatch, requiredCitationsCovered, overallExactMatch, reasons };
}
