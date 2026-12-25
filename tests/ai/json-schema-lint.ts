/** Test-only linter: does a Zod schema survive every provider's structured-output validator? */
import { z } from 'zod';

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

interface JsonSchemaLintResult {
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
