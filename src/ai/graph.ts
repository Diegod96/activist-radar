/**
 * Seven-node LangGraph state machine for one campaign's thesis extraction (Plan §4).
 *
 *   START → prepare_scope_and_cache_key ─┬─ empty scope ─────────────→ END (skipped_empty_scope)
 *                                        ├─ prompt too large ────────→ mark_withheld_oversize → END
 *                                        └─ lookup_sidecar_cache ─┬─ cached valid ──→ verify_extraction
 *                                                                 ├─ cached withheld → END (unless retryWithheld)
 *                                                                 └─ miss ──────────→ extract_catalysts_llm
 *   extract_catalysts_llm → verify_extraction ─┬─ pass (fresh) ───→ write_sidecar_cache → END
 *                                              ├─ pass (cached) ──→ END
 *                                              ├─ fail, attempt<2 → extract_catalysts_llm (targeted retry)
 *                                              └─ fail, attempt≥2 → mark_withheld_content → END
 *
 * Every channel is last-value overwrite. Transient HTTP errors are retried only by the
 * `extract_catalysts_llm` node `retryPolicy` (models are built with `maxRetries: 0`); a run that
 * exhausts those retries throws and writes no sidecar.
 */
import { randomUUID } from 'node:crypto';
import { END, MemorySaver, START, StateGraph, StateSchema, type BaseCheckpointSaver } from '@langchain/langgraph';
import { z } from 'zod';
import {
  type CampaignDetail,
  type CampaignExtractionSidecar,
  type CampaignExtractionStatus,
  CampaignExtractionStatusSchema,
  ExtractionScopeSchema,
  Thesis13DStrictSchema,
} from '../shared/contracts.ts';
import {
  MAX_EXTRACTION_PROMPT_CHARS,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  type PinnedAiProfile,
} from '../shared/ai-profile.ts';
import { type ReconstructCampaignInput, deriveParserConfigDigest } from '../ingest/13d/state-machine.ts';
import {
  CorruptCacheError,
  DEFAULT_EXTRACTIONS_CACHE_DIR,
  extractionSidecarPath,
  readExtractionSidecar,
  reconstructCampaignForExtraction,
  writeExtractionSidecarAtomic,
} from './cache.ts';
import { type ExtractionModelInvoker, createLangChainExtractor, isTransientHttpError } from './providers.ts';
import { buildExtractionMessages, verifyThesisExtraction } from './schemas.ts';

export { MemorySaver };

export const NODE_PREPARE_SCOPE_AND_CACHE_KEY = 'prepare_scope_and_cache_key';
export const NODE_LOOKUP_SIDECAR_CACHE = 'lookup_sidecar_cache';
export const NODE_EXTRACT_CATALYSTS_LLM = 'extract_catalysts_llm';
export const NODE_VERIFY_EXTRACTION = 'verify_extraction';
export const NODE_WRITE_SIDECAR_CACHE = 'write_sidecar_cache';
export const NODE_MARK_WITHHELD_CONTENT = 'mark_withheld_content';
export const NODE_MARK_WITHHELD_OVERSIZE = 'mark_withheld_oversize';

export const EXTRACTION_GRAPH_NODES = [
  NODE_PREPARE_SCOPE_AND_CACHE_KEY,
  NODE_LOOKUP_SIDECAR_CACHE,
  NODE_EXTRACT_CATALYSTS_LLM,
  NODE_VERIFY_EXTRACTION,
  NODE_WRITE_SIDECAR_CACHE,
  NODE_MARK_WITHHELD_CONTENT,
  NODE_MARK_WITHHELD_OVERSIZE,
] as const;

/** Total LLM attempts per run before content is withheld (one targeted retry). */
export const MAX_EXTRACTION_ATTEMPTS = 2;
/** LangGraph node retry attempts for transient HTTP failures. */
export const TRANSIENT_RETRY_MAX_ATTEMPTS = 3;

const AllowedParagraphSchema = z.object({
  id: z.string(),
  sha256: z.string(),
  text: z.string(),
  sourceKind: z.string(),
  pageNum: z.number(),
});
export type AllowedParagraph = z.infer<typeof AllowedParagraphSchema>;

/** All plain-schema fields are LastValue channels: every write overwrites. */
export const ExtractionGraphState = new StateSchema({
  campaignInput: z.custom<ReconstructCampaignInput>(),
  detail: z.custom<CampaignDetail | null>().default(null),
  campaignKey: z.string().default(''),
  allowedParagraphs: z.array(AllowedParagraphSchema).default(() => []),
  extractionScope: ExtractionScopeSchema.default('full_current_state'),
  cacheKey: z.string().default(''),
  fromCache: z.boolean().default(false),
  attempt: z.number().default(0),
  parsedOutput: z.unknown().default(null),
  refusalReason: z.string().nullable().default(null),
  verifierErrors: z.array(z.string()).default(() => []),
  outcomeStatus: CampaignExtractionStatusSchema.default('pending_extraction'),
  promptChars: z.number().default(0),
  cachedSidecar: z.custom<CampaignExtractionSidecar | null>().default(null),
  sidecarPath: z.string().nullable().default(null),
});
type State = typeof ExtractionGraphState.State;
type Update = typeof ExtractionGraphState.Update;

export interface CreateExtractionGraphOptions {
  profile: PinnedAiProfile;
  /** Defaults to `data/cache/extractions`. */
  cacheDir?: string;
  /** Skip sidecar reads and writes for independent evaluation cases. */
  useCache?: boolean;
  /** Defaults to the digest derived from the campaign's exhibits. */
  parserConfigDigest?: string;
  /** Re-extract campaigns whose cached sidecar is `withheld_extraction_failed`. Default false. */
  retryWithheld?: boolean;
  /** Injected invoker (tests); defaults to a lazily built LangChain extractor for `profile`. */
  modelInvoker?: ExtractionModelInvoker;
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** Omit in production; unit tests pass `new MemorySaver()`. */
  checkpointer?: BaseCheckpointSaver;
  retryInitialIntervalMs?: number;
  retryBackoffFactor?: number;
  retryJitter?: boolean;
  retryLogWarning?: boolean;
  /** Clock for `extractedAt` (tests). */
  now?: () => Date;
}

export interface CampaignExtractionRunResult {
  campaignKey: string;
  outcomeStatus: CampaignExtractionStatus;
  cacheKey: string;
  attempt: number;
  fromCache: boolean;
  verifierErrors: string[];
  parsedOutput: unknown;
  refusalReason: string | null;
  promptChars: number;
  sidecarPath: string | null;
}

/** Builds and compiles the 7-node extraction graph. */
export function createExtractionGraph(options: CreateExtractionGraphOptions) {
  const { profile } = options;
  const cacheDir = options.cacheDir ?? DEFAULT_EXTRACTIONS_CACHE_DIR;
  const useCache = options.useCache ?? true;
  const now = options.now ?? (() => new Date());
  let invoker = options.modelInvoker;
  const getInvoker = (): ExtractionModelInvoker =>
    (invoker ??= createLangChainExtractor(profile, { apiKey: options.apiKey, env: options.env, fetch: options.fetch }));

  const requireDetail = (state: State): CampaignDetail => {
    if (!state.detail) throw new Error('extraction graph: campaign detail missing (prepare node did not run)');
    return state.detail;
  };

  const writeSidecar = async (
    state: State,
    fields: Pick<CampaignExtractionSidecar, 'status' | 'catalysts' | 'verifierErrors' | 'refusalReason' | 'attemptCount'>,
  ): Promise<string> => {
    const detail = requireDetail(state);
    return writeExtractionSidecarAtomic(cacheDir, {
      schemaVersion: THESIS_13D_SCHEMA_VERSION,
      promptVersion: THESIS_13D_PROMPT_VERSION,
      verifierVersion: VERIFIER_VERSION,
      reconstructionVersion: RECONSTRUCTION_VERSION,
      parserConfigDigest: options.parserConfigDigest ?? deriveParserConfigDigest(detail),
      cacheKey: state.cacheKey,
      campaignKey: state.campaignKey,
      aiProfile: profile.profileId,
      provider: profile.provider,
      configuredPinnedModelId: profile.configuredPinnedModelId,
      structuredOutputMethod: profile.structuredOutputMethod,
      generationParams: { ...profile.generationParams },
      extractionScope: state.extractionScope,
      ...fields,
      extractedAt: now().toISOString(),
    });
  };

  // 1. Deterministic reconstruction, cache key and prompt-size gate.
  const prepareScopeAndCacheKey = (state: State): Update => {
    const { detail, extractionCacheKey } = reconstructCampaignForExtraction(
      state.campaignInput,
      profile,
      options.parserConfigDigest,
    );
    const allowedParagraphs = detail.currentActiveEvidence.map((p) => ({
      id: p.id,
      sha256: p.textSha256,
      text: p.text,
      sourceKind: p.sourceKind,
      pageNum: p.pageNum,
    }));
    const promptChars = allowedParagraphs.length === 0 ? 0 : buildExtractionMessages(detail, []).promptChars;
    return {
      detail,
      campaignKey: detail.campaign.campaignKey,
      allowedParagraphs,
      extractionScope: detail.campaign.extractionScope,
      cacheKey: extractionCacheKey,
      fromCache: false,
      attempt: 0,
      parsedOutput: null,
      refusalReason: null,
      verifierErrors: [],
      outcomeStatus: allowedParagraphs.length === 0 ? 'skipped_empty_scope' : 'pending_extraction',
      promptChars,
      cachedSidecar: null,
      sidecarPath: null,
    };
  };

  // 2. Sidecar cache lookup (corrupt files throw CorruptCacheError).
  const lookupSidecarCache = async (state: State): Promise<Update> => {
    if (!useCache) return {};
    const sidecar = await readExtractionSidecar(cacheDir, state.cacheKey);
    if (sidecar === null) return { fromCache: false };
    const sidecarPath = extractionSidecarPath(cacheDir, state.cacheKey);
    switch (sidecar.status) {
      case 'citations_valid':
        return {
          fromCache: true,
          parsedOutput: { catalysts: sidecar.catalysts },
          refusalReason: null,
          cachedSidecar: sidecar,
          sidecarPath,
        };
      case 'withheld_input_too_large':
        throw new CorruptCacheError(
          sidecarPath,
          `cached withheld_input_too_large sidecar does not match prompt length (${state.promptChars} <= ${MAX_EXTRACTION_PROMPT_CHARS})`,
        );
      case 'withheld_extraction_failed':
        if (options.retryWithheld) {
          return { fromCache: false, attempt: 0, verifierErrors: [], refusalReason: null, parsedOutput: null };
        }
        return {
          fromCache: true,
          cachedSidecar: sidecar,
          verifierErrors: sidecar.verifierErrors,
          refusalReason: sidecar.refusalReason,
          outcomeStatus: 'withheld_extraction_failed',
          sidecarPath,
        };
    }
  };

  // 3. The only node that calls a model; retried by retryPolicy on transient HTTP errors only.
  const extractCatalystsLlm = async (state: State): Promise<Update> => {
    const { system, user, promptChars } = buildExtractionMessages(requireDetail(state), state.verifierErrors);
    const { parsedOutput, refusalReason } = await getInvoker()({ system, user, profile });
    return { attempt: state.attempt + 1, fromCache: false, parsedOutput, refusalReason, promptChars };
  };

  // 4. Deterministic verifier; always overwrites verifierErrors.
  const verifyExtraction = (state: State): Update => {
    const allowedIds = new Set(state.allowedParagraphs.map((p) => p.id));
    const result = verifyThesisExtraction(state.parsedOutput, state.refusalReason, allowedIds);
    if (result.ok) {
      return {
        verifierErrors: [],
        parsedOutput: result.data,
        ...(state.fromCache ? { outcomeStatus: 'citations_valid' as const } : {}),
      };
    }
    if (state.fromCache) {
      throw new CorruptCacheError(
        extractionSidecarPath(cacheDir, state.cacheKey),
        `cached citations_valid sidecar fails verification (${result.errors.join('; ')})`,
      );
    }
    return { verifierErrors: [...result.errors] };
  };

  // 5. Persist a verified extraction.
  const writeSidecarCache = async (state: State): Promise<Update> => {
    if (!useCache) return { outcomeStatus: 'citations_valid' };
    const { catalysts } = Thesis13DStrictSchema.parse(state.parsedOutput);
    const sidecarPath = await writeSidecar(state, {
      status: 'citations_valid',
      catalysts,
      verifierErrors: [],
      refusalReason: null,
      attemptCount: state.attempt,
    });
    return { outcomeStatus: 'citations_valid', sidecarPath };
  };

  // 6. Persist a failed extraction so later runs do not re-spend tokens on it.
  const markWithheldContent = async (state: State): Promise<Update> => {
    if (!useCache) return { outcomeStatus: 'withheld_extraction_failed' };
    const sidecarPath = await writeSidecar(state, {
      status: 'withheld_extraction_failed',
      catalysts: [],
      verifierErrors: state.verifierErrors,
      refusalReason: state.refusalReason,
      attemptCount: state.attempt,
    });
    return { outcomeStatus: 'withheld_extraction_failed', sidecarPath };
  };

  // 7. Persist an oversize withhold (zero LLM calls); idempotent so existing sidecar bytes stay immutable.
  const markWithheldOversize = async (state: State): Promise<Update> => {
    const verifierErrors = [
      `Extraction prompt is ${state.promptChars} characters, above the ${MAX_EXTRACTION_PROMPT_CHARS}-character limit`,
    ];
    if (!useCache) return { outcomeStatus: 'withheld_input_too_large', verifierErrors };
    const sidecarPath = extractionSidecarPath(cacheDir, state.cacheKey);
    const existing = await readExtractionSidecar(cacheDir, state.cacheKey);
    if (existing !== null) {
      if (existing.status !== 'withheld_input_too_large') {
        throw new CorruptCacheError(sidecarPath, `expected withheld_input_too_large sidecar, found ${existing.status}`);
      }
      return {
        fromCache: true,
        cachedSidecar: existing,
        outcomeStatus: 'withheld_input_too_large',
        verifierErrors: existing.verifierErrors,
        sidecarPath,
      };
    }
    await writeSidecar(state, {
      status: 'withheld_input_too_large',
      catalysts: [],
      verifierErrors,
      refusalReason: null,
      attemptCount: 0,
    });
    return { fromCache: false, outcomeStatus: 'withheld_input_too_large', verifierErrors, sidecarPath };
  };

  const routeAfterPrepare = (state: State) => {
    if (state.outcomeStatus === 'skipped_empty_scope') return END;
    if (state.promptChars > MAX_EXTRACTION_PROMPT_CHARS) return NODE_MARK_WITHHELD_OVERSIZE;
    return NODE_LOOKUP_SIDECAR_CACHE;
  };

  const routeAfterLookup = (state: State) => {
    if (state.outcomeStatus === 'withheld_extraction_failed') return END;
    return state.fromCache ? NODE_VERIFY_EXTRACTION : NODE_EXTRACT_CATALYSTS_LLM;
  };

  const routeAfterVerify = (state: State) => {
    if (state.verifierErrors.length === 0) return state.fromCache ? END : NODE_WRITE_SIDECAR_CACHE;
    return state.attempt < MAX_EXTRACTION_ATTEMPTS ? NODE_EXTRACT_CATALYSTS_LLM : NODE_MARK_WITHHELD_CONTENT;
  };

  const graph = new StateGraph(ExtractionGraphState)
    .addNode(NODE_PREPARE_SCOPE_AND_CACHE_KEY, prepareScopeAndCacheKey)
    .addNode(NODE_LOOKUP_SIDECAR_CACHE, lookupSidecarCache)
    .addNode(NODE_EXTRACT_CATALYSTS_LLM, extractCatalystsLlm, {
      retryPolicy: {
        maxAttempts: TRANSIENT_RETRY_MAX_ATTEMPTS,
        retryOn: isTransientHttpError,
        initialInterval: options.retryInitialIntervalMs ?? 500,
        backoffFactor: options.retryBackoffFactor ?? 2,
        jitter: options.retryJitter ?? true,
        logWarning: options.retryLogWarning,
      },
    })
    .addNode(NODE_VERIFY_EXTRACTION, verifyExtraction)
    .addNode(NODE_WRITE_SIDECAR_CACHE, writeSidecarCache)
    .addNode(NODE_MARK_WITHHELD_CONTENT, markWithheldContent)
    .addNode(NODE_MARK_WITHHELD_OVERSIZE, markWithheldOversize)
    .addEdge(START, NODE_PREPARE_SCOPE_AND_CACHE_KEY)
    .addConditionalEdges(NODE_PREPARE_SCOPE_AND_CACHE_KEY, routeAfterPrepare, [
      END,
      NODE_MARK_WITHHELD_OVERSIZE,
      NODE_LOOKUP_SIDECAR_CACHE,
    ])
    .addConditionalEdges(NODE_LOOKUP_SIDECAR_CACHE, routeAfterLookup, [
      END,
      NODE_VERIFY_EXTRACTION,
      NODE_EXTRACT_CATALYSTS_LLM,
    ])
    .addEdge(NODE_EXTRACT_CATALYSTS_LLM, NODE_VERIFY_EXTRACTION)
    .addConditionalEdges(NODE_VERIFY_EXTRACTION, routeAfterVerify, [
      END,
      NODE_WRITE_SIDECAR_CACHE,
      NODE_EXTRACT_CATALYSTS_LLM,
      NODE_MARK_WITHHELD_CONTENT,
    ])
    .addEdge(NODE_WRITE_SIDECAR_CACHE, END)
    .addEdge(NODE_MARK_WITHHELD_CONTENT, END)
    .addEdge(NODE_MARK_WITHHELD_OVERSIZE, END);

  return options.checkpointer ? graph.compile({ checkpointer: options.checkpointer }) : graph.compile();
}

export type ExtractionGraph = ReturnType<typeof createExtractionGraph>;

/** Runs one campaign through the extraction graph and returns its final state. */
export async function runCampaignExtraction(
  campaignInput: ReconstructCampaignInput,
  options: CreateExtractionGraphOptions & { graph?: ExtractionGraph; threadId?: string },
): Promise<CampaignExtractionRunResult> {
  const graph = options.graph ?? createExtractionGraph(options);
  const threadId = options.threadId ?? `${campaignInput.campaignKey}:${randomUUID()}`;
  const final = await graph.invoke({ campaignInput }, { configurable: { thread_id: threadId } });
  return {
    campaignKey: final.campaignKey,
    outcomeStatus: final.outcomeStatus,
    cacheKey: final.cacheKey,
    attempt: final.attempt,
    fromCache: final.fromCache,
    verifierErrors: final.verifierErrors,
    parsedOutput: final.parsedOutput,
    refusalReason: final.refusalReason,
    promptChars: final.promptChars,
    sidecarPath: final.sidecarPath,
  };
}
