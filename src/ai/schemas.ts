/**
 * Thesis extraction schemas, prompt construction and the deterministic citation verifier.
 *
 * Two schemas exist on purpose: `Thesis13DWireSchema` is what providers see (no length, regex,
 * or numeric constraints, so OpenAI strict JSON Schema, Anthropic and Gemini all accept it), and
 * `Thesis13DStrictSchema` (shared contracts) is what the verifier enforces on every response.
 */
import { z } from 'zod';
import {
  ActionStanceSchema,
  type CampaignDetail,
  CatalystTypeSchema,
  type Thesis13D,
  Thesis13DStrictSchema,
} from '../shared/contracts.ts';

export {
  ActionStanceSchema,
  CatalystTypeSchema,
  PARAGRAPH_ID_REGEX,
  Thesis13DStrictSchema,
  ThesisCatalystStrictSchema,
  type ActionStance,
  type CatalystType,
  type Thesis13D,
  type ThesisCatalyst,
} from '../shared/contracts.ts';

export const MIN_PARAGRAPH_IDS_PER_CATALYST = 1;
export const MAX_PARAGRAPH_IDS_PER_CATALYST = 5;

// ---------------------------------------------------------------------------
// Wire schema (sent to providers)
// ---------------------------------------------------------------------------

export const ThesisCatalystWireSchema = z.object({
  catalystType: CatalystTypeSchema.describe('Closed catalyst category explicitly stated in the cited paragraphs.'),
  actionStance: ActionStanceSchema.describe('Activist stance explicitly supported by the cited paragraphs.'),
  summary: z
    .string()
    .describe('Concise, factual summary of the stated catalyst with no invented numbers or calculations.'),
  paragraphIds: z.array(z.string()).describe('Exact allowed paragraph IDs supporting this catalyst.'),
});

export const Thesis13DWireSchema = z.object({
  catalysts: z
    .array(ThesisCatalystWireSchema)
    .describe('Extracted activist catalysts grounded strictly in the allowed paragraphs; empty array if none are stated.'),
});

// ---------------------------------------------------------------------------
// Cross-provider JSON Schema portability linter
// ---------------------------------------------------------------------------

/** Keywords rejected or unsupported by at least one of OpenAI strict, Anthropic, or Gemini. */
const NON_PORTABLE_KEYWORDS = [
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'oneOf',
  'not',
  'patternProperties',
  'propertyNames',
  'dependentRequired',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'allOf',
  'prefixItems',
] as const;

const NUMERIC_TYPES = new Set(['number', 'integer']);

export interface JsonSchemaLintResult {
  valid: boolean;
  issues: string[];
  jsonSchema: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Converts a Zod schema with `z.toJSONSchema` and reports every construct that would not survive
 * all three providers' structured-output validators, plus any numeric field (the extraction
 * contract carries text and citations only).
 */
export function lintCrossProviderJsonSchema(schema: z.ZodType): JsonSchemaLintResult {
  const jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
  const issues: string[] = [];
  const defs = {
    ...(isRecord(jsonSchema.$defs) ? jsonSchema.$defs : {}),
    ...(isRecord(jsonSchema.definitions) ? jsonSchema.definitions : {}),
  };

  const resolveRef = (ref: string): { name: string; node: unknown } | null => {
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
    if (!match) return null;
    const name = match[1]!;
    return { name, node: defs[name] };
  };

  const walk = (node: unknown, path: string, refStack: ReadonlyArray<string>): void => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${path}[${i}]`, refStack));
      return;
    }
    if (!isRecord(node)) return;

    for (const keyword of NON_PORTABLE_KEYWORDS) {
      if (keyword in node) issues.push(`${path}: non-portable keyword "${keyword}"`);
    }

    const types = Array.isArray(node.type) ? node.type : [node.type];
    for (const type of types) {
      if (typeof type === 'string' && NUMERIC_TYPES.has(type)) {
        issues.push(`${path}: numeric field (type "${type}") is not allowed in the extraction wire schema`);
      }
    }

    if (types.includes('object')) {
      const properties = isRecord(node.properties) ? node.properties : null;
      if (!properties) {
        issues.push(`${path}: object schema must declare "properties"`);
      } else {
        const required = Array.isArray(node.required) ? new Set(node.required) : new Set<unknown>();
        for (const key of Object.keys(properties)) {
          if (!required.has(key)) issues.push(`${path}: property "${key}" must be listed in "required"`);
        }
      }
      if (node.additionalProperties !== false) {
        issues.push(`${path}: object schema must set "additionalProperties": false`);
      }
    }

    if (typeof node.$ref === 'string') {
      const resolved = resolveRef(node.$ref);
      if (!resolved || resolved.node === undefined) {
        issues.push(`${path}: unresolvable $ref "${node.$ref}"`);
      } else if (refStack.includes(resolved.name)) {
        issues.push(`${path}: recursive $ref cycle through "${resolved.name}"`);
      } else {
        walk(resolved.node, `${path}->$defs.${resolved.name}`, [...refStack, resolved.name]);
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === '$defs' || key === 'definitions' || key === '$ref') continue;
      if (key === 'properties' && isRecord(value)) {
        for (const [prop, child] of Object.entries(value)) walk(child, `${path}.${prop}`, refStack);
      } else if (isRecord(value) || Array.isArray(value)) {
        walk(value, `${path}.${key}`, refStack);
      }
    }
  };

  walk(jsonSchema, '$', []);
  return { valid: issues.length === 0, issues, jsonSchema };
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = [
  'You extract activist investor catalysts from Schedule 13D Item 4 text and exhibits.',
  'Rules:',
  '1. Extract ONLY catalysts that are explicitly stated in the numbered allowed paragraphs. Do not use outside knowledge.',
  `2. Cite ONLY exact paragraph IDs copied from the allowed list, between ${MIN_PARAGRAPH_IDS_PER_CATALYST} and ${MAX_PARAGRAPH_IDS_PER_CATALYST} IDs per catalyst, with no duplicates.`,
  '3. Do NOT compute, infer, estimate or add any numeric metrics, scores, percentages or calculations.',
  '4. If no activist catalyst is stated, return {"catalysts": []}.',
  '5. Respect extraction_scope: "incremental_amendment_only" means extract ONLY from the provided incremental paragraphs; do not assume any prior baseline text exists or still applies. "full_current_state" means the provided paragraphs are the complete current state.',
  '6. Use only the allowed catalystType and actionStance values. Keep each summary short and factual.',
].join('\n');

export interface ExtractionMessages {
  system: string;
  user: string;
  promptChars: number;
}

/** Deterministic system/user prompt over the campaign's current evidence (the allowed paragraphs). */
export function buildExtractionMessages(
  detail: CampaignDetail,
  verifierErrors: ReadonlyArray<string>,
): ExtractionMessages {
  const { campaign } = detail;
  const lines = [
    'Campaign metadata:',
    `- campaignKey: ${campaign.campaignKey}`,
    `- issuerName: ${campaign.issuerName}`,
    `- ticker: ${campaign.ticker ?? 'n/a'}`,
    `- leadActivistName: ${campaign.leadActivistName}`,
    `- extraction_scope: ${campaign.extractionScope}`,
    '',
    'Allowed paragraphs (cite these IDs exactly):',
    ...detail.currentActiveEvidence.map((p) => `[${p.id}] (${p.sourceKind}, p${p.pageNum}): ${p.text}`),
  ];
  if (verifierErrors.length > 0) {
    lines.push(
      '',
      'Your previous answer failed deterministic verification. Correct every error below and answer again:',
      ...verifierErrors.map((error) => `- ${error}`),
    );
  }
  const user = lines.join('\n');
  return { system: SYSTEM_PROMPT, user, promptChars: SYSTEM_PROMPT.length + user.length };
}

/** Rough provider-agnostic token estimate (~4 characters per token). */
export function estimatePromptInputTokens(promptChars: number): number {
  return Math.ceil(promptChars / 4);
}

// ---------------------------------------------------------------------------
// Deterministic verifier
// ---------------------------------------------------------------------------

export type ThesisVerificationResult = { ok: true; data: Thesis13D } | { ok: false; errors: string[] };

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.length === 0 ? '(root)' : path.map((p) => (typeof p === 'number' ? `[${p}]` : String(p))).join('.');
}

/** Citation checks that do not depend on the strict schema passing (useful retry feedback). */
function citationErrors(parsedOutput: unknown, allowedParagraphIds: ReadonlySet<string>): string[] {
  if (!isRecord(parsedOutput) || !Array.isArray(parsedOutput.catalysts)) return [];
  const errors: string[] = [];
  parsedOutput.catalysts.forEach((catalyst, index) => {
    if (!isRecord(catalyst) || !Array.isArray(catalyst.paragraphIds)) return;
    const seen = new Set<string>();
    for (const id of catalyst.paragraphIds) {
      if (typeof id !== 'string') continue;
      if (seen.has(id)) errors.push(`catalysts[${index}].paragraphIds: duplicate paragraph ID "${id}"`);
      seen.add(id);
      if (!allowedParagraphIds.has(id)) {
        errors.push(`catalysts[${index}].paragraphIds: "${id}" is not one of the allowed paragraph IDs`);
      }
    }
  });
  return errors;
}

/**
 * Verifies a model response: refusals and missing output fail, the strict schema must pass, and
 * every cited paragraph ID must be unique within its catalyst and present in `allowedParagraphIds`.
 * A valid empty `{ catalysts: [] }` passes.
 */
export function verifyThesisExtraction(
  parsedOutput: unknown,
  refusalReason: string | null,
  allowedParagraphIds: ReadonlySet<string>,
): ThesisVerificationResult {
  if (refusalReason !== null) {
    return { ok: false, errors: [`Model refused or failed to produce structured output: ${refusalReason}`] };
  }
  if (parsedOutput === null || parsedOutput === undefined) {
    return { ok: false, errors: ['Missing structured tool call / parsed output'] };
  }
  const parsed = Thesis13DStrictSchema.safeParse(parsedOutput);
  const errors = parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`);
  errors.push(...citationErrors(parsedOutput, allowedParagraphIds));
  if (errors.length > 0 || !parsed.success) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, data: parsed.data };
}
