/**
 * Offline comparison of two ways to find the paragraphs behind a catalyst: plain keyword lookup, and the same lookup limited to what
 * the amendment replay says is current. Private and synthetic: no model, provider, network, file or trace, and no caller in production.
 *
 * Both start from the same paragraphs of the same pinned editions and use the same terms and ranking. The only difference is that the
 * second drops what the replay retires, and the words of the instructions that retire it. Terms, stance cues and the mock reader were
 * written by someone who had read the 18 fixtures. Compare the two methods with each other. Neither says how well a model would do.
 */
import { z } from 'zod';
import { RawCampaignInputSchema } from '../db/builder.ts';
import { normalizeText, reconstructCampaign } from '../ingest/13d/state-machine.ts';
import { formatExhibitBlockId, splitItem4Paragraphs } from '../ingest/13d/xml-parser.ts';
import type { ActionStance, CatalystType, ExhibitParseQuality, ExhibitParseState, ParagraphEvidenceState, ThesisCatalyst } from '../shared/contracts.ts';
import { canonicalJson, sha256String } from '../shared/hash.ts';
import { gradeEvalCase, type EvalCaseGrade } from './evaluation.ts';
import { ActionStanceSchema, CatalystTypeSchema, MAX_PARAGRAPH_IDS_PER_CATALYST, PARAGRAPH_ID_REGEX, verifyThesisExtraction } from './schemas.ts';

const TERMS: Record<CatalystType, readonly string[]> = {
  board_representation: ['board representation', 'board seat', 'director candidate', 'nominee', 'nominat'],
  strategic_alternatives: ['strategic alternative', 'strategic review', 'sale of the issuer', 'sale of the company', 'sell the issuer', 'sell the company'],
  capital_allocation: ['repurchase', 'buyback', 'dividend', 'capital structure', 'refinanc', 'return capital', 'equity'],
  operational_improvement: ['operating plan', 'cost', 'margin', 'overhead', 'efficien', 'spending', 'inventory'],
  governance_change: ['governance', 'declassif', 'rights plan', 'poison pill', 'majority voting', 'bylaw'],
  management_change: ['chief executive officer', 'management change', 'new leadership', 'new management'],
  m_and_a_opposition: ['merger', 'acquisition', 'share issuance', 'takeover'],
  passive_monitoring: ['monitor'],
  other_stated_plan: ['relocat', 'headquarters', 'reincorporat', 'name change'],
};
/** The first cue that matches wins. */
const STANCE_CUES: ReadonlyArray<readonly [ActionStance, RegExp]> = [
  ['demanding', /\bdemand|\bcalled? on\b/],
  ['opposing', /\boppos|\bagainst\b/],
  ['supporting', /\bsupport/],
  ['monitoring', /\bmonitor/],
  ['proposing', /\bpropos|\bnominat/],
  ['exploring', /\bexplor|\bmay\b/],
];
const NEGATION = /\b(?:no|not|nor|never|neither|without|cannot)\b/;
const RETRACTION = /\b(?:delet(?:e[sd]?|ing|ion)|withdr[ae]w\w*|rescind\w*|retract\w*|revok\w*|abandon\w*|den(?:y|ies|ied)|disclaim\w*|reject\w*|refus\w*|repudiat\w*|declin(?:e[sd]?|ing) (?:to|the|any)|turn(?:s|ed|ing)?\b[^.;]*\bdown)\b/;
/**
 * From the start of the paragraph to the end of its last instruction to delete or replace filed text. New text after "replaced with",
 * "the following" and the like is not part of the match. A demand before the instruction is, so it is lost.
 */
const INSTRUCTION = /^.*\b(?:(?:is|are|was|were|been)(?: hereby)?(?: amended(?:,| and))?|hereby|amended (?:by|to)) (?:delet|replac|restat|remov|withdr|rescind|strik|strick|supersed)\w*(?:[^.:;"]*\b(?:with|by|reads?|following|follows)\b[^.:;"]*[.:;]?|(?:[^.:;"]|"[^"]*")*[.:;]?)/;

const fold = (text: string) => normalizeText(text).toLowerCase();
const CUES = new Map(STANCE_CUES);
/** Takes a demand back, or opposes one. A demand to oppose something looks the same, and is withheld too. */
const turnsDown = (folded: string) => RETRACTION.test(folded) || (CUES.get('demanding')!.test(folded) && CUES.get('opposing')!.test(folded));
const stanceOf = (folded: string) => STANCE_CUES.find(([, cue]) => cue.test(folded))?.[0] ?? null;
const termCount = (type: CatalystType, folded: string) => TERMS[type].filter((term) => folded.includes(term)).length;
const hasTerm = (folded: string) => CatalystTypeSchema.options.some((type) => termCount(type, folded) > 0);
const withoutInstruction = (folded: string) => (/\b(?:item 4|paragraphs?|sentences?)\b/.test(folded) ? folded.replace(INSTRUCTION, '') : folded);

/** The replay reads text of these qualities and drops the rest without a word. */
const READABLE: ReadonlySet<ExhibitParseQuality> = new Set(['local_clean', 'cloud_clean', 'local_complex_layout_fallback']);
/** No text came of these. `degraded_cloud_failed` keeps its local text. */
const FAILED: ReadonlySet<ExhibitParseState> = new Set(['withheld', 'rejected_4xx']);

/** Identifies one edition of a filing by everything in it. Two editions can share an accession, and so their paragraph IDs. */
export const editionDigest = (filing: unknown) => sha256String(canonicalJson(filing));

const CaseSchema = z.strictObject({
  /** May hold several editions of one accession. */
  campaign: RawCampaignInputSchema,
  /** For every accession, the edition to use, or why none is. `held` means that its edition or effect is disputed. */
  selection: z.record(z.string(), z.union([z.string().regex(/^[0-9a-f]{64}$/), z.enum(['withdrawn', 'held'])])),
  /** Gold labels, by hand. Neither method sees them. */
  expectedCatalysts: z.array(z.strictObject({
    catalystType: CatalystTypeSchema, actionStance: ActionStanceSchema,
    // The same limits as the existing evaluation.
    requiredParagraphIds: z.array(z.string().regex(PARAGRAPH_ID_REGEX)).min(1).max(MAX_PARAGRAPH_IDS_PER_CATALYST)
      .refine((ids) => new Set(ids).size === ids.length),
  })),
  /** Paragraphs in the selected editions that no longer hold, or whose effect is unknown. */
  notCurrentParagraphIds: z.array(z.string().regex(PARAGRAPH_ID_REGEX)),
});
export type ComparisonCase = z.input<typeof CaseSchema>;

const INPUT_ERRORS = ['input_invalid', 'edition_unresolved', 'input_out_of_scope', 'gold_out_of_scope', 'replay_failed'] as const;
export type InputError = (typeof INPUT_ERRORS)[number];
/** `folded` is what both methods match. `standing` leaves out the words of an instruction to delete or replace text. */
interface Candidate { id: string; text: string; folded: string; standing: string }
export interface PreparedCase {
  status: 'ready';
  gold: Pick<z.infer<typeof CaseSchema>, 'expectedCatalysts' | 'notCurrentParagraphIds'>;
  /** Every paragraph of the selected editions, newest filing first. */
  candidates: Candidate[];
  /** What the amendment replay leaves standing, less any paragraph whose only terms are in an instruction to delete or replace text. */
  current: ReadonlySet<string>;
  states: ReadonlyMap<string, ParagraphEvidenceState>;
  /** Paragraphs that withdraw, turn down or delete something without the replay acting on it. What they are about may still look current. */
  unheeded: Candidate[];
}

type Filing = z.infer<typeof CaseSchema>['campaign']['filings'][number];

/** The replay cites `item4Text`. A case with other `item4Blocks` was written for another text. No blocks is fine. */
const item4Agrees = ({ accession, item4Text, item4Blocks }: Filing) => item4Blocks.length === 0
  || canonicalJson(item4Blocks.map(normalizeText).filter(Boolean))
    === canonicalJson(splitItem4Paragraphs(item4Text, accession).map(({ text }) => normalizeText(text)));

/** Each exhibit and block must belong to its filing. The replay does not check, and overwrites the accession of a block. */
function exhibitsBelong({ accession, exhibits, exhibitBlocks }: Filing): boolean {
  const bySequence = new Map(exhibits.map((exhibit) => [exhibit.sequence, exhibit]));
  return bySequence.size === exhibits.length
    && exhibits.every((exhibit) => exhibit.accession === accession
      && exhibitBlocks.filter(({ exhibitSeq }) => exhibitSeq === exhibit.sequence).length === exhibit.blockCount)
    && exhibitBlocks.every((block) => {
      const exhibit = bySequence.get(block.exhibitSeq);
      return exhibit !== undefined && block.filingAccession === accession
        && block.id === formatExhibitBlockId(accession, block.exhibitSeq, block.pageNum, block.blockIndex)
        && (exhibit.kind === 'pdf' ? block.pageNum >= 1 && block.pageNum <= (exhibit.totalPages ?? Infinity) : block.pageNum === 0)
        && sha256String(block.text) === block.sha256;
    });
}
const exhibitsReadable = ({ exhibits, exhibitBlocks }: Filing) =>
  exhibits.every(({ parseQuality, parseState, unresolvedScannedPages }) =>
    READABLE.has(parseQuality) && !FAILED.has(parseState) && unresolvedScannedPages.length === 0)
  && exhibitBlocks.every(({ parseQuality }) => READABLE.has(parseQuality));

/**
 * `unreadable`: some exhibit text of a selected filing was never parsed, so neither an answer nor an empty answer can be graded.
 * `empty_scope`: there is no current text, so an empty answer is right by default. The existing evaluation skips such a case too.
 */
export interface Skipped { status: 'skipped'; reason: 'unreadable' | 'empty_scope' }

export function prepareCase(input: unknown): PreparedCase | { status: 'held' } | Skipped | { status: 'error'; code: InputError } {
  const error = (code: InputError) => ({ status: 'error' as const, code });
  const parsed = CaseSchema.safeParse(input);
  if (!parsed.success) return error('input_invalid');
  const { campaign, selection, ...gold } = parsed.data;

  const accessions = [...new Set(campaign.filings.map(({ accession }) => accession))];
  if (Object.keys(selection).length !== accessions.length || accessions.some((accession) => !Object.hasOwn(selection, accession))) return error('edition_unresolved');
  // One disputed filing can change what every earlier paragraph means, so it holds the whole campaign.
  if (Object.values(selection).includes('held')) return { status: 'held' };
  const chosen = accessions.filter((accession) => selection[accession] !== 'withdrawn')
    .map((accession) => campaign.filings.find((filing) => filing.accession === accession && editionDigest(filing) === selection[accession]));
  const filings = chosen.filter((filing) => filing !== undefined);
  if (filings.length !== chosen.length) return error('edition_unresolved');
  if (!filings.every((filing) => item4Agrees(filing) && exhibitsBelong(filing))) return error('input_out_of_scope');
  if (!filings.every(exhibitsReadable)) return { status: 'skipped', reason: 'unreadable' };

  let detail: ReturnType<typeof reconstructCampaign> | null;
  try {
    detail = filings.length === 0 ? null : reconstructCampaign({ ...campaign, filings });
  } catch {
    return error('replay_failed');
  }
  const history = detail?.historyParagraphs ?? [];
  const ids = new Set(history.map(({ id }) => id));
  if (ids.size !== history.length || history.some(({ id }) => !PARAGRAPH_ID_REGEX.test(id))) return error('input_out_of_scope');
  const required = gold.expectedCatalysts.flatMap(({ requiredParagraphIds }) => requiredParagraphIds);
  if ([...required, ...gold.notCurrentParagraphIds].some((id) => !ids.has(id)) || required.some((id) => gold.notCurrentParagraphIds.includes(id))) {
    return error('gold_out_of_scope');
  }

  const active = new Set(detail?.currentActiveEvidence.map(({ id }) => id));
  if (!detail || active.size === 0) return { status: 'skipped', reason: 'empty_scope' };
  const candidates = detail.filings.toReversed()
    .flatMap(({ accession }) => history.filter(({ filingAccession }) => filingAccession === accession))
    .map(({ id, text }): Candidate => {
      const folded = fold(text);
      return { id, text, folded, standing: withoutInstruction(folded) };
    });
  // A supplement retires nothing. Any other amendment has its instruction applied, or leaves everything before it uncertain.
  const supplements = new Set(detail.transitions.filter(({ classificationBranch }) => classificationBranch === 'additive_supplement')
    .flatMap(({ addedParagraphIds }) => addedParagraphIds));
  return {
    status: 'ready',
    gold,
    unheeded: candidates.filter(({ id, folded, standing }) =>
      active.has(id) && (turnsDown(standing) || (supplements.has(id) && standing !== folded))),
    candidates,
    current: new Set(candidates.filter(({ id, folded, standing }) => active.has(id) && (hasTerm(standing) || !hasTerm(folded))).map(({ id }) => id)),
    states: new Map(history.map(({ id, state }) => [id, state])),
  };
}

/** Sees text and IDs only. More distinct terms rank higher, then the newer filing. */
function keywordLookup(candidates: ReadonlyArray<Candidate>, type: CatalystType, field: 'folded' | 'standing'): Candidate[] {
  return candidates.map((candidate) => ({ candidate, score: termCount(type, candidate[field]) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_PARAGRAPH_IDS_PER_CATALYST)
    .map(({ candidate }) => candidate);
}

export type Method = 'keyword' | 'amendment';

/** Looks up every catalyst type. `amendment` is the same lookup over current paragraphs only. */
export function lookupAll({ candidates, current }: PreparedCase, method: Method): Map<CatalystType, Candidate[]> {
  const searched = method === 'keyword' ? candidates : candidates.filter(({ id }) => current.has(id));
  return new Map(CatalystTypeSchema.options.map((type) => [type, keywordLookup(searched, type, method === 'keyword' ? 'folded' : 'standing')]));
}

/** Stands in for a model, the same for both methods: one catalyst per type, quoting the best hit and citing all of them. */
export function mockRead(hits: ReadonlyMap<CatalystType, Candidate[]>): { catalysts: ThesisCatalyst[] } {
  return {
    catalysts: [...hits].flatMap(([catalystType, found]) => {
      const actionStance = found[0] && stanceOf(found[0].folded);
      return actionStance ? [{ catalystType, actionStance, summary: found[0]!.text, paragraphIds: found.map(({ id }) => id) }] : [];
    }),
  };
}

export type ClaimVerdict = 'supported' | 'invalid_or_not_current' | 'not_quoted' | 'negated' | 'retracted' | 'label_mismatch' | 'ambiguous_type';

/**
 * Checks a claim against the selected edition. It cannot understand language, so it only accepts a summary that repeats a cited
 * paragraph in full, where every citation shows the claimed type and stance, and no other type. No citation, and no other current
 * paragraph of that type, may hold a negation, retraction or deletion: the replay does not notice a demand that a supplement withdraws.
 * Even one that concerns something else counts, and a withdrawal that names no type counts against every claim. A buyback proposal
 * that mentions acquisitions is not a claim about a merger, and nothing here can tell the two apart. Correct claims are withheld too.
 * The type and stance check uses the mock reader's own cues, so it is not a second opinion on that reader.
 */
export function reviewClaim({ candidates, current, unheeded }: PreparedCase, claim: unknown): ClaimVerdict {
  const verified = verifyThesisExtraction({ catalysts: [claim] }, null, current);
  if (!verified.ok) return 'invalid_or_not_current';
  const { catalystType, actionStance, summary, paragraphIds } = verified.data.catalysts[0]!;
  const cited = candidates.filter(({ id }) => paragraphIds.includes(id));
  if (!cited.some(({ text }) => normalizeText(text) === normalizeText(summary))) return 'not_quoted';
  if (!cited.every(({ folded }) => termCount(catalystType, folded) > 0 && stanceOf(folded) === actionStance)) return 'label_mismatch';
  const related = candidates.filter(({ id, folded }) => paragraphIds.includes(id) || (current.has(id) && termCount(catalystType, folded) > 0));
  if (unheeded.some(({ folded }) => termCount(catalystType, folded) > 0 || !hasTerm(folded))) return 'retracted';
  if (related.some(({ folded, standing }) => turnsDown(folded) || standing !== folded)) return 'retracted';
  if (related.some(({ folded }) => NEGATION.test(folded))) return 'negated';
  return cited.some(({ folded }) => CatalystTypeSchema.options.some((type) => type !== catalystType && termCount(type, folded) > 0)) ? 'ambiguous_type' : 'supported';
}

/** `n` out of `of`. */
export interface Tally { n: number; of: number }
type GradeMetric = Exclude<keyof EvalCaseGrade, 'reasons'>;
const GRADE_METRICS: GradeMetric[] = ['schemaAndCitationsValid', 'catalystStanceExactMatch', 'requiredCitationsCovered', 'overallExactMatch'];

export interface MethodResult extends Record<GradeMetric, Tally> {
  /** Required paragraphs that were found. */
  requiredFound: Tally;
  /** Returned paragraphs that still hold. */
  returnedCurrent: Tally;
  /** One lookup per catalyst type: everything required, nothing that no longer holds, and nothing at all for a type that is not there. */
  lookupsCorrect: Tally;
  /** Cases with no catalyst where nothing was returned. */
  emptyCorrect: Tally;
  /** Claims of the mock reader that `reviewClaim` kept. */
  claimsKept: Tally;
  /** Kept claims that the gold labels contradict, or that also cite text which no longer holds. */
  keptWrong: Tally;
}

const TALLIES = ['requiredFound', 'returnedCurrent', 'lookupsCorrect', 'emptyCorrect', 'claimsKept', 'keptWrong', ...GRADE_METRICS] as const;

export interface ComparedCase {
  status: 'compared';
  keyword: MethodResult;
  amendment: MethodResult;
  /** Keyword hits that are gone: replaced, of unknown effect, or matched only in an instruction to delete or replace text. */
  removed: { superseded: number; uncertain: number; instruction: number };
  /** Required paragraphs that only keyword lookup found. */
  newMissing: number;
}
export type CaseResult = ComparedCase | { status: 'held' } | Skipped | { status: 'error'; code: InputError };

/** Runs both methods on one case. The result holds counts only: no text, IDs, names or error messages. */
export function compareCase(input: unknown): CaseResult {
  const prepared = prepareCase(input);
  if (prepared.status !== 'ready') return prepared;
  const { gold: { expectedCatalysts, notCurrentParagraphIds }, candidates, states } = prepared;
  const notCurrent = new Set(notCurrentParagraphIds);
  const allowed = new Set(candidates.map(({ id }) => id).filter((id) => !notCurrent.has(id)));

  const run = (method: Method) => {
    const hits = lookupAll(prepared, method);
    const lookups = [...hits].map(([type, found]) => ({
      found: found.map(({ id }) => id),
      required: [...new Set(expectedCatalysts.filter(({ catalystType }) => catalystType === type).flatMap(({ requiredParagraphIds }) => requiredParagraphIds))],
    }));
    const returned = lookups.flatMap(({ found }) => found);
    const required = lookups.flatMap(({ required: ids, found }) => ids.map((id) => found.includes(id)));
    const { catalysts } = mockRead(hits);
    const kept = catalysts.filter((claim) => reviewClaim(prepared, claim) === 'supported');
    const grade = gradeEvalCase(expectedCatalysts, allowed, { catalysts });
    const result: MethodResult = {
      requiredFound: { n: required.filter(Boolean).length, of: required.length },
      returnedCurrent: { n: returned.filter((id) => allowed.has(id)).length, of: returned.length },
      lookupsCorrect: {
        n: lookups.filter(({ found, required: ids }) => (ids.length === 0 ? found.length === 0
          : ids.every((id) => found.includes(id)) && found.every((id) => allowed.has(id)))).length,
        of: lookups.length,
      },
      emptyCorrect: expectedCatalysts.length > 0 ? { n: 0, of: 0 } : { n: returned.length === 0 ? 1 : 0, of: 1 },
      claimsKept: { n: kept.length, of: catalysts.length },
      keptWrong: {
        n: kept.filter((claim) => !expectedCatalysts.some((label) => label.catalystType === claim.catalystType
          && label.actionStance === claim.actionStance && label.requiredParagraphIds.every((id) => claim.paragraphIds.includes(id)))
          || !claim.paragraphIds.every((id) => allowed.has(id))).length,
        of: kept.length,
      },
      ...Object.fromEntries(GRADE_METRICS.map((metric) => [metric, { n: grade[metric], of: 1 }])) as Record<GradeMetric, Tally>,
    };
    return { result, lookups };
  };

  const keyword = run('keyword');
  const amendment = run('amendment');
  const lost = keyword.lookups.map(({ found, required }, index) => {
    const gone = found.filter((id) => !amendment.lookups[index]!.found.includes(id));
    return { gone, required: gone.filter((id) => required.includes(id)).length };
  });
  const gone = lost.flatMap((lookup) => lookup.gone);
  const goneAs = (state: ParagraphEvidenceState) => gone.filter((id) => states.get(id) === state).length;
  const removed = { superseded: goneAs('superseded'), uncertain: goneAs('uncertain_current_state'), instruction: 0 };
  removed.instruction = gone.length - removed.superseded - removed.uncertain;
  return {
    status: 'compared',
    keyword: keyword.result,
    amendment: amendment.result,
    removed,
    newMissing: lost.reduce((sum, lookup) => sum + lookup.required, 0),
  };
}

/** Totals that are safe to log. Held, skipped and failed cases are counted, and are in no rate. */
export function summarizeComparison(results: ReadonlyArray<CaseResult>) {
  const compared = results.filter((result) => result.status === 'compared');
  const skipped = (reason: Skipped['reason']) => results.filter((result) => result.status === 'skipped' && result.reason === reason).length;
  const total = (method: Method) => Object.fromEntries(TALLIES.map((key) => [key, compared.reduce(
    (sum, { [method]: result }) => ({ n: sum.n + result[key].n, of: sum.of + result[key].of }), { n: 0, of: 0 })])) as unknown as MethodResult;
  const scores = ['lookupsCorrect', ...GRADE_METRICS] as const;
  return {
    cases: results.length,
    compared: compared.length,
    held: results.filter(({ status }) => status === 'held').length,
    skipped: { unreadable: skipped('unreadable'), empty_scope: skipped('empty_scope') },
    errors: Object.fromEntries(INPUT_ERRORS.map((code) =>
      [code, results.filter((result) => result.status === 'error' && result.code === code).length])) as Record<InputError, number>,
    keyword: total('keyword'),
    amendment: total('amendment'),
    removed: compared.reduce((sum, { removed }) => ({
      superseded: sum.superseded + removed.superseded, uncertain: sum.uncertain + removed.uncertain, instruction: sum.instruction + removed.instruction,
    }), { superseded: 0, uncertain: 0, instruction: 0 }),
    newMissing: compared.reduce((sum, { newMissing }) => sum + newMissing, 0),
    casesImproved: compared.filter(({ keyword, amendment }) => scores.some((key) => amendment[key].n > keyword[key].n)).length,
    casesRegressed: compared.filter(({ keyword, amendment }) => scores.some((key) => amendment[key].n < keyword[key].n)).length,
  };
}
