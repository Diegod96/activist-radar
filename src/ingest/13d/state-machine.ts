/**
 * Deterministic Schedule 13D amendment state machine.
 *
 * Classifies each `SCHEDULE 13D/A` Item 4 into one of four branches, then replays a campaign's
 * filings in order to build the permanent paragraph History and the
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
import { alike, copiesDisagree, type Readings } from '../copies.ts';
import { isCampaignAmendment } from './amendment.ts';
import { formatExhibitBlockId, splitItem4Paragraphs } from './xml-parser.ts';

export const PRE_XML_LEGACY_BADGE = 'Pre-XML Legacy Base — Incremental Only';

/** Bumped whenever the extraction cache key's inputs or their meaning change. */
export const CAMPAIGN_EXTRACTION_CACHE_KEY_VERSION = '1';

/** Classification regexes only look at this many normalized characters of Item 4. */
const CLASSIFICATION_WINDOW_CHARS = 400;

/** A quoted clause must be at least this long (normalized) to identify a target paragraph. */
const MIN_QUOTED_CLAUSE_CHARS = 60;

/** Exhibit block qualities whose text may enter History and current evidence. */
const IN_SCOPE_EXHIBIT_QUALITIES: ReadonlySet<ExhibitParseQuality> = new Set<ExhibitParseQuality>([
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

type TargetResolutionMethod = 'ordinal' | 'quoted_clause';

interface AmendmentClassificationResult {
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
  /** ISO date-time with offset. Midnight UTC of `filingDate` stands for a time that is not known. */
  edgarAcceptanceTime: string;
  previouslyFiledFlag: boolean;
  item4Text: string;
  /** Not evidence: paragraphs come from `item4Text`. The sample filings leave out its opening "Item 4 is hereby amended ...:" here, and then it is not cited. */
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
  filings: ReadonlyArray<ReconstructFilingInput>;
  /** Set when copies of a filing disagree: this campaign with each choice of them. `filings` is one of these. */
  copies?: Readings<ReconstructFilingInput>;
}

type ReconstructedCampaign = CampaignDetail;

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

/** Where a filing falls in its campaign. */
interface CampaignPosition {
  accession: string;
  filingDate: string;
  amendment: boolean;
  /** 0 for an initial, and for an amendment that gives no number. */
  amendmentNo: number;
  /** When the SEC accepted it, or null when only its date is known. */
  acceptedAt: number | null;
}
type Positioned = Pick<ReconstructFilingInput, 'accession' | 'formType' | 'amendmentNo' | 'filingDate' | 'edgarAcceptanceTime'>;

/** The SEC's own time, or null for the midnight that the parser fills in. A real acceptance keeps its offset or its other date. */
export const campaignAcceptedAt = ({ filingDate, edgarAcceptanceTime }: Pick<Positioned, 'filingDate' | 'edgarAcceptanceTime'>): string | null =>
  (edgarAcceptanceTime === `${filingDate}T00:00:00Z` ? null : edgarAcceptanceTime);

function positionOf(filing: Positioned): CampaignPosition {
  const { accession, filingDate, amendmentNo } = filing;
  const accepted = campaignAcceptedAt(filing);
  return { accession, filingDate, amendment: isCampaignAmendment(filing), amendmentNo, acceptedAt: accepted === null ? null : acceptanceMillis(accepted) };
}

/** The order to list filings in where nothing proves one: by date, an initial first, then by number, time and accession. */
function compareCampaignPositions(a: CampaignPosition, b: CampaignPosition): number {
  return compareStrings(a.filingDate, b.filingDate) || Number(a.amendment) - Number(b.amendment) || a.amendmentNo - b.amendmentNo
    || (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0) || compareStrings(a.accession, b.accession);
}

/**
 * The filings in order, and those whose place among the others of their day is not proven. Filing dates and exact times
 * count first, and an amendment from the first day comes after the only initial it can amend. Numbers then order the
 * amendments that are known to belong to the same initial, unless they run backwards there, because then one of them is
 * wrong. Facts that contradict each other prove nothing, nor does a day with a time from before an earlier day or, for an
 * amendment, from before the first initial.
 */
function orderCampaignPositions(positions: ReadonlyArray<CampaignPosition>): { ordered: CampaignPosition[]; unproven: Set<CampaignPosition> } {
  const listed = [...positions].sort(compareCampaignPositions);
  const firstDate = listed[0]?.filingDate;
  const initials = listed.filter(({ amendment }) => !amendment);
  const opening = initials.filter(({ filingDate }) => filingDate === firstDate);
  const timed = (a: CampaignPosition, b: CampaignPosition): boolean => a.acceptedAt !== null && b.acceptedAt !== null && a.acceptedAt < b.acceptedAt;
  const known = (a: CampaignPosition, b: CampaignPosition): boolean => (a.filingDate !== b.filingDate ? a.filingDate < b.filingDate
    : timed(a, b) || (b.amendment && opening.includes(a) && opening.every((initial) => initial === a || timed(b, initial))));

  // The amendments between the same two initials. One that may be on either side of an initial is in no part.
  const parts = new Map<string, CampaignPosition[]>();
  for (const position of listed) {
    if (!position.amendment || position.amendmentNo === 0 || initials.some((initial) => known(initial, position) === known(position, initial))) continue;
    const part = String(initials.filter((initial) => known(initial, position)).length);
    parts.set(part, [...(parts.get(part) ?? []), position]);
  }
  const partOf = new Map([...parts.values()].filter((part) => !part.some((a) => part.some((b) => known(a, b) && a.amendmentNo > b.amendmentNo)))
    .flatMap((part) => part.map((position) => [position, part] as const)));

  const ordered: CampaignPosition[] = [];
  const unproven = new Set<CampaignPosition>();
  for (const date of new Set(listed.map(({ filingDate }) => filingDate))) {
    const day = listed.filter(({ filingDate }) => filingDate === date);
    const earlier = new Map(day.map((b) => [b, new Set(day.filter((a) => known(a, b)
      || (partOf.has(a) && partOf.get(a) === partOf.get(b) && a.amendmentNo < b.amendmentNo)))]));
    // What comes before an earlier filing comes before the later one too.
    for (const via of day) for (const before of earlier.values()) if (before.has(via)) for (const a of earlier.get(via)!) before.add(a);
    const before = listed.filter(({ filingDate }) => filingDate < date);
    const backwards = day.some((b) => before.some((a) => timed(b, a)))
      || (day.includes(opening[0]!) && day.some((b) => b.amendment && opening.every((initial) => timed(b, initial))));
    for (const a of day) if (backwards || day.some((b) => a !== b && earlier.get(a)!.has(b) === earlier.get(b)!.has(a))) unproven.add(a);
    ordered.push(...day.sort((a, b) => earlier.get(a)!.size - earlier.get(b)!.size));
  }
  return { ordered, unproven };
}

export function sortCampaignFilings<T extends Positioned>(filings: ReadonlyArray<T>): T[] {
  const byPosition = new Map(filings.map((filing) => [positionOf(filing), filing]));
  return orderCampaignPositions([...byPosition.keys()]).ordered.map((position) => byPosition.get(position)!);
}

/**
 * Replays a campaign's filings into History, current evidence and per-filing transitions. When copies of a filing disagree
 * it does so with each choice of them. What is current is certain only if every one gives the same, and else nothing is.
 */
export function reconstructCampaign(input: ReconstructCampaignInput): ReconstructedCampaign {
  const { copies } = input;
  if (!copies) return CampaignDetailSchema.parse(replayCampaign(input));
  const claims = copies.readings.map((filings) => (filings.length === 0 ? null : currentClaims(replayCampaign({ ...input, filings }))));
  return CampaignDetailSchema.parse(replayCampaign(input, !copies.complete || !alike(claims)));
}

/** What a campaign says about now. Its counts also cover filings that no longer matter. */
function currentClaims({ campaign: { filingCount: _filings, exhibitCount: _exhibits, ...campaign }, filings, currentActiveEvidence }: ReturnType<typeof replayCampaign>) {
  const { accession, reportingPersons } = filings.at(-1)!;
  return [campaign, accession, reportingPersons, currentActiveEvidence];
}

function replayCampaign(input: ReconstructCampaignInput, inDoubt = false) {
  if (input.filings.length === 0) {
    throw new Error(`reconstructCampaign: campaign ${input.campaignKey} has no filings`);
  }
  const filings = sortCampaignFilings(input.filings);
  const unproven = new Set([...orderCampaignPositions(filings.map(positionOf)).unproven].map(({ accession }) => accession));
  const disputed = input.copies?.disputed ?? [];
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
    const isAmendment = isCampaignAmendment(filing);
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

    if (unproven.has(filing.accession) || (inDoubt && index === filings.length - 1)) {
      // Any of that day's filings may have replaced the others, so neither they nor anything before them is current.
      branch = isAmendment ? 'indeterminate' : 'initial';
      reason = inDoubt ? 'What is current depends on a filing whose copies disagree; failing closed.'
        : 'The order of this filing and another one is not proven; failing closed.';
      demoteActive(history);
      setUncertain(state);
      newState = 'uncertain_current_state';
      if (isFirst && isAmendment) state.preXmlLegacyBase = true;
    } else if (!isAmendment) {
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

    if (disputed.includes(filing.accession) || (inDoubt && index === filings.length - 1)) reason = `${reason} ${copiesDisagree(disputed)}`;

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

  return {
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
      has13gSwitch: filings.some((f) => f.previouslyFiledFlag),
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
  };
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
function campaignExtractionCacheKey(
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
function resolvedExhibitsDigest(history: ReadonlyArray<CampaignParagraph>): string {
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
        textSha256: sha256String(block.text),
        state: 'active',
        supersededByAccession: null,
        parseQuality: block.parseQuality,
        edgarUrl: exhibit?.edgarUrl ?? filing.edgarUrl,
      };
    });

  return [...item4, ...blocks];
}

/** Openings that only say that Item 4 changes, or which paragraph goes. The whole paragraph must match, so any other word makes it evidence. */
const PARAGRAPH_GOES = String.raw`(?:first|second|third|fourth|fifth|last) paragraph (?:of Item 4|thereof) is (?:hereby )?deleted and replaced with the following`;
const EMPTY_OPENING = new RegExp(String.raw`^Item 4(?: of the (?:Schedule 13D|Statement))? is hereby (?:amended(?: and (?:supplemented|restated))?|supplemented)(?: in its entirety)?(?: (?:by adding|to add) the following| (?:to read )?as follows(?:: The ${PARAGRAPH_GOES})?| so that the ${PARAGRAPH_GOES})?:$`);

function splitItem4({ accession, item4Text, item4Blocks }: ReconstructFilingInput): string[] {
  const paragraphs = splitItem4Paragraphs(item4Text, accession).map(({ text }) => text);
  const body = paragraphs.slice(1);
  return EMPTY_OPENING.test(paragraphs[0] ?? '') && canonicalJson(body) === canonicalJson(item4Blocks) ? body : paragraphs;
}

/** Each exhibit and block must belong to its filing, and each block, under an ID of its own, to a page of its exhibit. The replay does not check. */
export function exhibitsBelong({ accession, exhibits, exhibitBlocks }: ReconstructFilingInput): boolean {
  const bySequence = new Map(exhibits.map((exhibit) => [exhibit.sequence, exhibit]));
  return bySequence.size === exhibits.length && new Set(exhibitBlocks.map(({ id }) => id)).size === exhibitBlocks.length
    && exhibits.every((exhibit) => exhibit.accession === accession
      && exhibitBlocks.filter(({ exhibitSeq }) => exhibitSeq === exhibit.sequence).length === exhibit.blockCount)
    && exhibitBlocks.every((block) => {
      const exhibit = bySequence.get(block.exhibitSeq);
      return exhibit !== undefined && block.filingAccession === accession
        && block.id === formatExhibitBlockId(accession, block.exhibitSeq, block.pageNum, block.blockIndex)
        && (exhibit.kind === 'pdf' ? block.pageNum >= 1 && block.pageNum <= (exhibit.totalPages ?? 0) : block.pageNum === 0);
    });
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
