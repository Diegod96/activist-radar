/**
 * Deterministic Schedule 13D amendment state machine.
 *
 * Classifies each `SCHEDULE 13D/A` Item 4 into one of four branches, then replays a campaign's
 * filings in acceptance order to build the permanent paragraph History and the
 * `currentActiveEvidence` subset that extraction and the UI may treat as current. Pure: no I/O,
 * no clocks, no LLM. `supersededByAccession` is write-once.
 */
import {
  type AmendmentClassificationBranch,
  type AmendmentTransition,
  type CampaignDetail,
  CampaignDetailSchema,
  type CampaignFiling,
  type CampaignParagraph,
  type CampaignUncertaintyState,
  type ExhibitBlock,
  type ExhibitParseQuality,
  ExhibitParseQualitySchema,
  type ExtractionScope,
  type FilingExhibit,
  type ParagraphEvidenceState,
  type ParagraphSourceKind,
  type ReportingPerson,
  type Schedule13dFormType,
} from '../../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../../shared/hash.ts';
import {
  DEFAULT_GENERATION_PARAMS,
  EXTRACTION_PARSER_CONFIG_DEFAULTS,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  tryParsePinnedAiProfile,
} from '../../shared/ai-profile.ts';

export const PRE_XML_LEGACY_BADGE = 'Pre-XML Legacy Base — Incremental Only';

/** Bumped whenever the extraction cache key's inputs or their meaning change. */
export const CAMPAIGN_EXTRACTION_CACHE_KEY_VERSION = '1';

/** Classification regexes only look at this many normalized characters of Item 4. */
export const CLASSIFICATION_WINDOW_CHARS = 400;

/** A quoted clause must be at least this long (normalized) to identify a target paragraph. */
export const MIN_QUOTED_CLAUSE_CHARS = 60;

/** Exhibit block qualities whose text may enter History and current evidence. */
export const IN_SCOPE_EXHIBIT_QUALITIES: ReadonlySet<ExhibitParseQuality> = new Set<ExhibitParseQuality>([
  'local_clean',
  'cloud_clean',
  'local_complex_layout_fallback',
]);

const CLEAN_EXHIBIT_QUALITIES: ReadonlySet<ExhibitParseQuality> = new Set<ExhibitParseQuality>([
  'local_clean',
  'cloud_clean',
]);

const ITEM4_EXHIBIT_SEQ = 'item4';
const ITEM4_PARSE_QUALITY: ExhibitParseQuality = 'local_clean';

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

const FULL_RESTATEMENT_RE =
  /(?<!\b(?:of|in|under)\s+)Item\s+4(?:\s+of\s+the\s+(?:Original\s+)?(?:Schedule\s+13D|Statement))?\s+is\s+hereby\s+amended\s+and\s+restated\s+in\s+its\s+entirety/i;
const UNIT_SCOPED_ITEM4_RE =
  /(?:paragraphs?|sentences?|sections?|clauses?|subparagraphs?|tables?)(?:\s+[\w()#-]{1,20}){0,3}\s+(?:of|in|under)\s+Item\s+4/i;
const PARTIAL_RESTATEMENT_RE = /Item\s+4.*(?:deleted|replaced|amended\s+and\s+restated)/i;
const IN_ITS_ENTIRETY_RE = /in\s+its\s+entirety/i;
const ADDITIVE_SUPPLEMENT_RE =
  /Item\s+4(?:\s+of\s+the\s+(?:Original\s+)?(?:Schedule\s+13D|Statement))?\s+is\s+hereby\s+(?:amended\s+and\s+supplemented|supplemented|amended\s+by\s+(?:adding|the\s+addition\s+of))/i;
const ORDINAL_TARGET_RE =
  /The\s+(first|second|third|fourth|fifth|\d+(?:st|nd|rd|th))\s+paragraph\s+of\s+Item\s+4/gi;
const QUOTED_CLAUSE_RE = /"([^"]+)"/g;

const ORDINAL_WORDS: Readonly<Record<string, number>> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5 };

/** States whose paragraphs a quoted clause may still target (everything not superseded). */
const QUOTE_CANDIDATE_STATES: ReadonlySet<ParagraphEvidenceState> = new Set<ParagraphEvidenceState>([
  'active',
  'verified_incremental',
  'uncertain_current_state',
]);

/**
 * Canonical text form for classification and quote matching: NFKC, curly double/single quotes
 * folded to straight ones, all whitespace runs collapsed to one space, trimmed.
 */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export type TargetResolutionMethod = 'ordinal' | 'quoted_clause';

export interface AmendmentClassificationResult {
  branch: Exclude<AmendmentClassificationBranch, 'initial'>;
  reason: string;
  /** The single paragraph a partial restatement retires, or null when none resolved uniquely. */
  resolvedTargetParagraphId: string | null;
  targetResolution: TargetResolutionMethod | null;
}

/**
 * Classifies one `SCHEDULE 13D/A` Item 4 into full restatement, partial restatement (with an
 * optional uniquely-resolved target), additive supplement, or indeterminate (fail-closed).
 */
export function classifyAmendmentItem4(
  item4Text: string,
  historyParagraphs: ReadonlyArray<CampaignParagraph>,
  uncertaintyState: CampaignUncertaintyState,
  options?: { allowOrdinal?: boolean },
): AmendmentClassificationResult {
  const normalized = normalizeText(item4Text);
  const head = normalized.slice(0, CLASSIFICATION_WINDOW_CHARS);
  const isUnitScoped = UNIT_SCOPED_ITEM4_RE.test(head);

  if (!isUnitScoped && FULL_RESTATEMENT_RE.test(head)) {
    return {
      branch: 'full_restatement',
      reason: 'Item 4 is amended and restated in its entirety.',
      resolvedTargetParagraphId: null,
      targetResolution: null,
    };
  }

  const hasDeletionCue = PARTIAL_RESTATEMENT_RE.test(head);
  if (hasDeletionCue && (isUnitScoped || !IN_ITS_ENTIRETY_RE.test(head))) {
    const ordinal = resolveOrdinalTarget(head, historyParagraphs, uncertaintyState, options?.allowOrdinal ?? true);
    const quoted = resolveQuotedTarget(normalized, historyParagraphs);
    const resolved = combineTargets(ordinal, quoted);
    return {
      branch: 'partial_restatement',
      reason: resolved.reason,
      resolvedTargetParagraphId: resolved.id,
      targetResolution: resolved.method,
    };
  }

  if (!hasDeletionCue && ADDITIVE_SUPPLEMENT_RE.test(head)) {
    return {
      branch: 'additive_supplement',
      reason: 'Item 4 is supplemented without deletion or replacement language.',
      resolvedTargetParagraphId: null,
      targetResolution: null,
    };
  }

  return {
    branch: 'indeterminate',
    reason: hasDeletionCue
      ? 'Item 4 mixes "in its entirety" with deletion/replacement wording that is not a recognized full restatement; failing closed.'
      : 'Item 4 amendment wording matches no recognized pattern; failing closed.',
    resolvedTargetParagraphId: null,
    targetResolution: null,
  };
}

interface TargetCandidate {
  /** Unique target id, null when nothing resolved, or 'ambiguous' when the method found >1. */
  id: string | null | 'ambiguous';
  detail: string;
}

function resolveOrdinalTarget(
  head: string,
  history: ReadonlyArray<CampaignParagraph>,
  uncertaintyState: CampaignUncertaintyState,
  allowOrdinal: boolean,
): TargetCandidate {
  const ordinals = [...head.matchAll(ORDINAL_TARGET_RE)].map((m) => parseOrdinal(m[1] ?? ''));
  if (ordinals.length === 0) return { id: null, detail: 'no ordinal paragraph reference' };
  if (uncertaintyState !== 'certain') {
    return { id: null, detail: 'ordinal reference ignored while the current Item 4 state is uncertain' };
  }
  if (!allowOrdinal) {
    return { id: null, detail: 'ordinal reference disabled after a prior partial restatement until a full restatement resets the baseline' };
  }
  const activeItem4 = history.filter((p) => p.sourceKind === 'item4' && p.state === 'active');
  const ids = new Set<string>();
  for (const ordinal of ordinals) {
    const target = ordinal === null ? undefined : activeItem4[ordinal - 1];
    if (!target) {
      return { id: null, detail: `ordinal reference is outside the ${activeItem4.length} active Item 4 paragraphs` };
    }
    ids.add(target.id);
  }
  if (ids.size > 1) return { id: 'ambiguous', detail: 'ordinal references name more than one paragraph' };
  const [id] = ids;
  return { id: id ?? null, detail: `ordinal paragraph ${ordinals[0]} of active Item 4` };
}

function parseOrdinal(token: string): number | null {
  const lower = token.toLowerCase();
  const word = ORDINAL_WORDS[lower];
  if (word !== undefined) return word;
  const digits = /^(\d+)/.exec(lower);
  const value = digits ? Number(digits[1]) : Number.NaN;
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function resolveQuotedTarget(normalized: string, history: ReadonlyArray<CampaignParagraph>): TargetCandidate {
  const clauses = [...normalized.matchAll(QUOTED_CLAUSE_RE)]
    .map((m) => normalizeText(m[1] ?? ''))
    .filter((clause) => clause.length >= MIN_QUOTED_CLAUSE_CHARS);
  if (clauses.length === 0) return { id: null, detail: `no quoted clause of at least ${MIN_QUOTED_CLAUSE_CHARS} characters` };

  const candidates = history
    .filter((p) => p.sourceKind === 'item4' && QUOTE_CANDIDATE_STATES.has(p.state))
    .map((p) => ({ id: p.id, text: normalizeText(p.text).toLowerCase() }));
  const ids = new Set<string>();
  for (const clause of clauses) {
    const needle = clause.toLowerCase();
    const matches = candidates.filter((c) => c.text.includes(needle));
    if (matches.length > 1) return { id: 'ambiguous', detail: `a quoted clause matches ${matches.length} paragraphs` };
    if (matches[0]) ids.add(matches[0].id);
  }
  if (ids.size > 1) return { id: 'ambiguous', detail: 'quoted clauses match different paragraphs' };
  const [id] = ids;
  return id ? { id, detail: 'quoted clause matches exactly one non-superseded paragraph' } : {
    id: null,
    detail: 'no quoted clause matches a non-superseded paragraph',
  };
}

function combineTargets(
  ordinal: TargetCandidate,
  quoted: TargetCandidate,
): { id: string | null; method: TargetResolutionMethod | null; reason: string } {
  const prefix = 'Item 4 is partially deleted/replaced';
  if (ordinal.id === 'ambiguous' || quoted.id === 'ambiguous') {
    const detail = ordinal.id === 'ambiguous' ? ordinal.detail : quoted.detail;
    return { id: null, method: null, reason: `${prefix}; target unresolved (${detail}).` };
  }
  if (ordinal.id && quoted.id && ordinal.id !== quoted.id) {
    return { id: null, method: null, reason: `${prefix}; target unresolved (ordinal and quoted clause disagree).` };
  }
  if (ordinal.id) return { id: ordinal.id, method: 'ordinal', reason: `${prefix}; target resolved by ${ordinal.detail}.` };
  if (quoted.id) return { id: quoted.id, method: 'quoted_clause', reason: `${prefix}; target resolved: ${quoted.detail}.` };
  return { id: null, method: null, reason: `${prefix}; target unresolved (${ordinal.detail}; ${quoted.detail}).` };
}

// ---------------------------------------------------------------------------
// Campaign reconstruction
// ---------------------------------------------------------------------------

export interface ReconstructFilingInput {
  accession: string;
  formType: Schedule13dFormType;
  amendmentNo: number;
  /** ISO date (YYYY-MM-DD). */
  filingDate: string;
  /** Private issuer identity evidence from the structured XML. */
  issuerCusipHash?: string;
  /** ISO date-time with offset; the primary replay ordering key. */
  edgarAcceptanceTime: string;
  previouslyFiledFlag: boolean;
  item4Text: string;
  /** Item 4 paragraphs in reading order. When empty, `item4Text` is split on blank lines. */
  item4Blocks: ReadonlyArray<string>;
  reportingPersons: ReadonlyArray<ReportingPerson>;
  exhibits: ReadonlyArray<FilingExhibit>;
  exhibitBlocks: ReadonlyArray<ExhibitBlock>;
  edgarUrl: string;
}

export interface ReconstructCampaignInput {
  campaignKey: string;
  issuerCik: string;
  ticker: string | null;
  issuerName: string;
  leadReportingGroupKey: string;
  leadActivistName: string;
  /** Whether the lead group previously reported on Schedule 13G for this issuer. Default false. */
  has13gSwitch?: boolean;
  filings: ReadonlyArray<ReconstructFilingInput>;
}

export type ReconstructedCampaign = CampaignDetail;

export interface ReconstructedCampaignWithCacheKey {
  detail: ReconstructedCampaign;
  activeAiProfile: string | null;
  /** SHA-256 over everything an extraction of this campaign's current evidence depends on. */
  extractionCacheKey: string;
}

interface MachineState {
  uncertainty: CampaignUncertaintyState;
  scope: ExtractionScope;
  preXmlLegacyBase: boolean;
  /** Once a partial restatement edits active Item 4, ordinal indices shift until a full restatement. */
  hasPartialRestatementSinceBaseline: boolean;
}

/** Sorts filings by (edgarAcceptanceTime ASC, amendmentNo ASC, accession ASC). */
export function sortCampaignFilings<T extends Pick<ReconstructFilingInput, 'edgarAcceptanceTime' | 'amendmentNo' | 'accession'>>(
  filings: ReadonlyArray<T>,
): T[] {
  return [...filings].sort((a, b) => {
    const byTime = acceptanceMillis(a.edgarAcceptanceTime) - acceptanceMillis(b.edgarAcceptanceTime);
    if (byTime !== 0) return byTime;
    if (a.amendmentNo !== b.amendmentNo) return a.amendmentNo - b.amendmentNo;
    return compareStrings(a.accession, b.accession);
  });
}

/** Replays a campaign's filings into History, current evidence and per-filing transitions. */
export function reconstructCampaign(input: ReconstructCampaignInput): ReconstructedCampaign {
  if (input.filings.length === 0) {
    throw new Error(`reconstructCampaign: campaign ${input.campaignKey} has no filings`);
  }
  const filings = sortCampaignFilings(input.filings);
  const history: CampaignParagraph[] = [];
  const transitions: AmendmentTransition[] = [];
  const outFilings: CampaignFiling[] = [];
  const state: MachineState = {
    uncertainty: 'certain',
    scope: 'full_current_state',
    preXmlLegacyBase: false,
    hasPartialRestatementSinceBaseline: false,
  };

  filings.forEach((filing, index) => {
    const isAmendment = filing.formType === 'SCHEDULE 13D/A' || filing.amendmentNo >= 1;
    const isFirst = index === 0;
    // A campaign that opens on an amendment has no known base: treat the prior state as uncertain.
    const before: CampaignUncertaintyState = isFirst && isAmendment ? 'uncertain_amendment_target' : state.uncertainty;
    const newParagraphs = buildFilingParagraphs(input.campaignKey, filing);
    const retired: string[] = [];
    const retireInto = (p: CampaignParagraph): void => {
      if (retire(p, filing.accession)) retired.push(p.id);
    };

    let branch: AmendmentClassificationBranch;
    let reason: string;
    let target: string | null = null;
    let newState: ParagraphEvidenceState;

    if (!isAmendment) {
      branch = 'initial';
      reason = isFirst
        ? 'Initial Schedule 13D establishes the full current state.'
        : 'A later initial Schedule 13D re-establishes the full current state; prior paragraphs are retired.';
      history.forEach(retireInto);
      setCertain(state);
      newState = 'active';
    } else {
      const result = classifyAmendmentItem4(filing.item4Text, history, before, {
        allowOrdinal: !state.hasPartialRestatementSinceBaseline,
      });
      branch = result.branch;
      reason = result.reason;
      target = result.resolvedTargetParagraphId;

      switch (result.branch) {
        case 'full_restatement': {
          history.forEach(retireInto);
          setCertain(state);
          newState = 'active';
          break;
        }
        case 'partial_restatement': {
          state.hasPartialRestatementSinceBaseline = true;
          const targetParagraph = target === null ? undefined : history.find((p) => p.id === target);
          if (targetParagraph) {
            retireInto(targetParagraph);
            newState = before === 'certain' ? 'active' : 'verified_incremental';
            if (before !== 'certain') setUncertain(state);
          } else {
            target = null;
            demoteActive(history);
            setUncertain(state);
            newState = 'verified_incremental';
          }
          break;
        }
        case 'additive_supplement': {
          if (before === 'certain') {
            newState = 'active';
          } else {
            setUncertain(state);
            newState = 'verified_incremental';
          }
          break;
        }
        case 'indeterminate': {
          demoteActive(history);
          setUncertain(state);
          newState = 'verified_incremental';
          break;
        }
      }

      if (isFirst) {
        // Pre-XML legacy bootstrap: only a full restatement establishes a known base.
        state.preXmlLegacyBase = state.uncertainty !== 'certain';
        if (state.preXmlLegacyBase) reason = `${reason} ${PRE_XML_LEGACY_BADGE}.`;
      }
    }

    for (const paragraph of newParagraphs) {
      paragraph.state = newState;
      history.push(paragraph);
    }

    const filingBase = {
      accession: filing.accession,
      formType: filing.formType,
      amendmentNo: filing.amendmentNo,
      filingDate: filing.filingDate,
      edgarAcceptanceTime: filing.edgarAcceptanceTime,
      classificationBranch: branch,
      classificationReason: reason,
      resolvedTargetParagraphId: target,
      uncertaintyStateAfter: state.uncertainty,
      extractionScopeAfter: state.scope,
    };
    transitions.push({
      ...filingBase,
      uncertaintyStateBefore: before,
      addedParagraphIds: newParagraphs.map((p) => p.id),
      supersededParagraphIds: retired,
    });
    outFilings.push({
      ...filingBase,
      previouslyFiledFlag: filing.previouslyFiledFlag,
      item4Text: filing.item4Text,
      reportingPersons: [...filing.reportingPersons],
      exhibits: [...filing.exhibits],
      edgarUrl: filing.edgarUrl,
    });
  });

  const currentState: ParagraphEvidenceState = state.uncertainty === 'certain' ? 'active' : 'verified_incremental';
  const currentActiveEvidence = history.filter((p) => p.state === currentState);
  const latest = filings[filings.length - 1]!;
  const allExhibits = filings.flatMap((f) => f.exhibits);

  return CampaignDetailSchema.parse({
    campaign: {
      campaignKey: input.campaignKey,
      issuerCik: input.issuerCik,
      ticker: input.ticker,
      issuerName: input.issuerName,
      leadReportingGroupKey: input.leadReportingGroupKey,
      leadActivistName: input.leadActivistName,
      latestFormType: latest.formType,
      latestAmendmentNo: latest.amendmentNo,
      latestFilingDate: latest.filingDate,
      latestAcceptanceTime: latest.edgarAcceptanceTime,
      filingCount: filings.length,
      exhibitCount: allExhibits.length,
      has13gSwitch: (input.has13gSwitch ?? false) || filings.some((f) => f.previouslyFiledFlag),
      preXmlLegacyBase: state.preXmlLegacyBase,
      uncertaintyState: state.uncertainty,
      extractionScope: state.scope,
      exhibitWarnings: exhibitWarnings(allExhibits, filings.flatMap((f) => f.exhibitBlocks)),
      latestEdgarUrl: latest.edgarUrl,
    },
    resolvedExhibitsDigest: resolvedExhibitsDigest(history),
    filings: outFilings,
    currentActiveEvidence,
    historyParagraphs: history,
    transitions,
  });
}

/**
 * Inputs to the extraction cache key beyond the reconstructed campaign. Each defaults to the
 * current pinned version constant, or to the values parsed from `activeAiProfile`.
 */
export interface ExtractionCacheKeyOptions {
  reconstructionVersion?: string;
  verifierVersion?: string;
  parserConfigDigest?: string;
  schemaVersion?: string;
  promptVersion?: string;
  provider?: string;
  configuredPinnedModelId?: string;
  structuredOutputMethod?: string;
  generationParams?: Record<string, unknown>;
}

/** Reconstructs a campaign and derives the extraction cache key for `activeAiProfile`. */
export function reconstructCampaignAndCacheKey(
  input: ReconstructCampaignInput,
  activeAiProfile: string | null,
  options?: ExtractionCacheKeyOptions,
): ReconstructedCampaignWithCacheKey {
  const detail = reconstructCampaign(input);
  return { detail, activeAiProfile, extractionCacheKey: campaignExtractionCacheKey(detail, activeAiProfile, options) };
}

/**
 * Same digest `computeParserConfigDigest(cloudEnabled)` in pdf-pipeline.ts produces, without
 * importing the parser: `cloudEnabled` is inferred from any `cloud_clean` exhibit or paragraph.
 */
export function deriveParserConfigDigest(detail: CampaignDetail): string {
  const cloudEnabled =
    detail.filings.some((f) => f.exhibits.some((e) => e.parseQuality === 'cloud_clean')) ||
    detail.historyParagraphs.some((p) => p.parseQuality === 'cloud_clean');
  return sha256String(canonicalJson({ ...EXTRACTION_PARSER_CONFIG_DEFAULTS, cloudEnabled }));
}

/**
 * Deterministic cache key shared by `pnpm extract` and `pnpm build`: changes whenever the
 * campaign's evidence, scope, parser/verifier/reconstruction/schema/prompt versions or the
 * pinned model configuration change.
 */
export function campaignExtractionCacheKey(
  detail: CampaignDetail,
  activeAiProfile: string | null,
  options?: ExtractionCacheKeyOptions,
): string {
  const pinned = tryParsePinnedAiProfile(activeAiProfile);
  const provider = options?.provider ?? pinned?.provider ?? null;
  const configuredPinnedModelId = options?.configuredPinnedModelId ?? pinned?.configuredPinnedModelId ?? activeAiProfile;
  const structuredOutputMethod = options?.structuredOutputMethod ?? pinned?.structuredOutputMethod ?? null;
  const generationParams = options?.generationParams ?? pinned?.generationParams ?? DEFAULT_GENERATION_PARAMS;
  return sha256String(
    canonicalJson({
      version: CAMPAIGN_EXTRACTION_CACHE_KEY_VERSION,
      campaignKey: detail.campaign.campaignKey,
      campaign_accession_chain: detail.filings.map((f) => f.accession),
      allowedParagraphs: detail.currentActiveEvidence.map((p) => ({ id: p.id, sha256: p.textSha256 })),
      extraction_scope: detail.campaign.extractionScope,
      reconstruction_version: options?.reconstructionVersion ?? RECONSTRUCTION_VERSION,
      verifier_version: options?.verifierVersion ?? VERIFIER_VERSION,
      parser_config_digest: options?.parserConfigDigest ?? deriveParserConfigDigest(detail),
      resolved_exhibits_digest: detail.resolvedExhibitsDigest,
      schema_version: options?.schemaVersion ?? THESIS_13D_SCHEMA_VERSION,
      prompt_version: options?.promptVersion ?? THESIS_13D_PROMPT_VERSION,
      provider,
      configured_pinned_model_id: configuredPinnedModelId,
      structured_output_method: structuredOutputMethod,
      generation_params: generationParams,
    }),
  );
}

/** SHA-256 of the canonical (id, sha256) list of every in-scope exhibit paragraph in History. */
export function resolvedExhibitsDigest(history: ReadonlyArray<CampaignParagraph>): string {
  const entries = history.filter((p) => p.sourceKind !== 'item4').map((p) => ({ id: p.id, sha256: p.textSha256 }));
  return sha256Buffer(new TextEncoder().encode(canonicalJson(entries)));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Write-once retirement. Returns true only when this call set `supersededByAccession`. */
function retire(paragraph: CampaignParagraph, accession: string): boolean {
  if (paragraph.supersededByAccession !== null) return false;
  paragraph.supersededByAccession = accession;
  paragraph.state = 'superseded';
  return true;
}

function demoteActive(history: CampaignParagraph[]): void {
  for (const paragraph of history) {
    if (paragraph.state === 'active' || paragraph.state === 'verified_incremental') {
      paragraph.state = 'uncertain_current_state';
    }
  }
}

function setCertain(state: MachineState): void {
  state.uncertainty = 'certain';
  state.scope = 'full_current_state';
  state.preXmlLegacyBase = false;
  state.hasPartialRestatementSinceBaseline = false;
}

function setUncertain(state: MachineState): void {
  state.uncertainty = 'uncertain_amendment_target';
  state.scope = 'incremental_amendment_only';
}

function buildFilingParagraphs(campaignKey: string, filing: ReconstructFilingInput): CampaignParagraph[] {
  const item4 = splitItem4(filing).map<CampaignParagraph>((text, blockIndex) => ({
    id: `${filing.accession}:item4:${blockIndex}`,
    campaignKey,
    filingAccession: filing.accession,
    exhibitSeq: ITEM4_EXHIBIT_SEQ,
    pageNum: 0,
    blockIndex,
    sourceKind: 'item4',
    text,
    textSha256: sha256String(text),
    state: 'active',
    supersededByAccession: null,
    parseQuality: ITEM4_PARSE_QUALITY,
    edgarUrl: filing.edgarUrl,
  }));

  const exhibitsBySeq = new Map(filing.exhibits.map((e) => [e.sequence, e] as const));
  const blocks = filing.exhibitBlocks
    .filter((block) => IN_SCOPE_EXHIBIT_QUALITIES.has(block.parseQuality))
    .sort(compareExhibitBlocks)
    .map<CampaignParagraph>((block) => {
      const exhibit = exhibitsBySeq.get(block.exhibitSeq);
      const sourceKind: ParagraphSourceKind = exhibit?.kind === 'pdf' ? 'exhibit_pdf' : 'exhibit_html';
      return {
        id: block.id,
        campaignKey,
        filingAccession: filing.accession,
        exhibitSeq: block.exhibitSeq,
        pageNum: block.pageNum,
        blockIndex: block.blockIndex,
        sourceKind,
        text: block.text,
        textSha256: block.sha256,
        state: 'active',
        supersededByAccession: null,
        parseQuality: block.parseQuality,
        edgarUrl: exhibit?.edgarUrl ?? filing.edgarUrl,
      };
    });

  return [...item4, ...blocks];
}

function splitItem4(filing: ReconstructFilingInput): string[] {
  const source = filing.item4Blocks.length > 0 ? filing.item4Blocks : filing.item4Text.split(/\n\s*\n/);
  return source.map((text) => text.trim()).filter((text) => text.length > 0);
}

function exhibitWarnings(
  exhibits: ReadonlyArray<FilingExhibit>,
  blocks: ReadonlyArray<ExhibitBlock>,
): ExhibitParseQuality[] {
  const seen = new Set<ExhibitParseQuality>();
  for (const quality of [...exhibits.map((e) => e.parseQuality), ...blocks.map((b) => b.parseQuality)]) {
    if (!CLEAN_EXHIBIT_QUALITIES.has(quality)) seen.add(quality);
  }
  return ExhibitParseQualitySchema.options.filter((quality) => seen.has(quality));
}

function compareExhibitBlocks(a: ExhibitBlock, b: ExhibitBlock): number {
  return (
    compareSequences(a.exhibitSeq, b.exhibitSeq) ||
    a.pageNum - b.pageNum ||
    a.blockIndex - b.blockIndex ||
    compareStrings(a.id, b.id)
  );
}

function compareSequences(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) - Number(b) || compareStrings(a, b);
  return compareStrings(a, b);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function acceptanceMillis(value: string): number {
  const millis = Date.parse(value);
  if (Number.isNaN(millis)) throw new Error(`reconstructCampaign: invalid edgarAcceptanceTime ${value}`);
  return millis;
}
