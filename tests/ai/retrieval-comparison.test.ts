/**
 * Keyword lookup against cross-amendment retrieval, offline and on synthetic filings only. Prints the totals:
 *
 *   node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose tests/ai/retrieval-comparison.test.ts
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEvalDataset } from '../../src/ai/evaluation.ts';
import {
  compareCase, editionDigest, lookupAll, mockRead, prepareCase, reviewClaim, summarizeComparison, type ClaimVerdict, type ComparisonCase, type Method,
  type PreparedCase,
} from '../../src/ai/retrieval-comparison.ts';
import { DEFAULT_EVAL_PROFILES, runEval } from '../../src/cli/eval.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { formatExhibitBlockId } from '../../src/ingest/13d/xml-parser.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { campaignInput, makeTempDir } from './fixtures.ts';

const replay = vi.hoisted(() => ({ fails: false }));
vi.mock('../../src/ingest/13d/state-machine.ts', async (original) => {
  const actual = await original<typeof import('../../src/ingest/13d/state-machine.ts')>();
  return {
    ...actual,
    reconstructCampaign: (input: Parameters<typeof actual.reconstructCampaign>[0]) => {
      if (replay.fails) throw new Error('CANARY-private-text');
      return actual.reconstructCampaign(input);
    },
  };
});

const DATASET_PATH = fileURLToPath(new URL('../fixtures/eval-13d.json', import.meta.url));
const TEST_KEYS = { ANTHROPIC_API_KEY: 'test-only', OPENAI_API_KEY: 'test-only' };
type Filing = ComparisonCase['campaign']['filings'][number];
type Label = ComparisonCase['expectedCatalysts'][number];

const fetchSpy = vi.fn();
beforeEach(() => { vi.stubGlobal('fetch', fetchSpy); });

const pinAll = (filings: Filing[]) => Object.fromEntries(filings.map((filing) => [filing.accession, editionDigest(filing)]));

/** Read by hand in the fixture. In the other cases every paragraph still holds. */
const NOT_CURRENT_IN_DATASET: Record<string, string[]> = {
  'indeterminate-amendment-governance': [0, 1, 2].map((n) => `0009000276-25-000117:item4:${n}`),
  'unresolved-partial-restatement-support': [0, 1, 2].map((n) => `0009000287-25-000119:item4:${n}`),
  'full-restatement-merger-fight': [0, 1, 2].map((n) => `0009000298-25-000121:item4:${n}`),
};
const datasetCases = async () => (await loadEvalDataset(DATASET_PATH)).cases.map(({ caseId, campaign, expectedCatalysts }) => ({
  caseId,
  input: {
    campaign, selection: pinAll(campaign.filings), notCurrentParagraphIds: NOT_CURRENT_IN_DATASET[caseId] ?? [],
    expectedCatalysts: expectedCatalysts.map((label) => ({ ...label, requiredParagraphIds: label.requiredParagraphIds! })),
  } satisfies ComparisonCase,
}));

// ---------------------------------------------------------------------------
// Synthetic amendment cases, labeled by hand
// ---------------------------------------------------------------------------

const BASE = '0009100000-25-000001';
const AMENDMENT = '0009100000-25-000002';
const base = (n: number) => `${BASE}:item4:${n}`;
const amended = (n: number) => `${AMENDMENT}:item4:${n}`;
const INVESTMENT = 'The Reporting Persons acquired the Shares for investment purposes.';
const RESTATED = 'Item 4 is hereby amended and restated in its entirety to read as follows:';

function filing(accession: string, item4Blocks: string[]): Filing {
  const [template] = campaignInput(item4Blocks).filings as [Filing];
  const isBase = accession === BASE;
  return {
    ...template, accession, formType: isBase ? 'SCHEDULE 13D' : 'SCHEDULE 13D/A', amendmentNo: isBase ? 0 : 1,
    filingDate: isBase ? '2025-02-01' : '2025-05-01', edgarAcceptanceTime: isBase ? '2025-02-01T16:00:00.000Z' : '2025-05-01T16:00:00.000Z',
  };
}
function build(filings: Filing[], expectedCatalysts: Label[], notCurrentParagraphIds: string[], selection: ComparisonCase['selection'] = {}): ComparisonCase {
  return { campaign: { ...campaignInput(), filings }, selection: { ...pinAll(filings), ...selection }, expectedCatalysts, notCurrentParagraphIds };
}
const label = (catalystType: Label['catalystType'], actionStance: Label['actionStance'], ...requiredParagraphIds: string[]): Label =>
  ({ catalystType, actionStance, requiredParagraphIds });

const BUYBACK = 'The Reporting Persons intend to propose that the Board authorize a share repurchase program of up to one tenth of the outstanding Shares.';
const NOMINATION = 'The Reporting Persons demand that the Board appoint the two director candidates nominated by the Reporting Persons.';
const SUPPORTS_SLATE = 'The Reporting Persons support the director candidates nominated by the Board for election at the annual meeting.';
const SALE = 'The Reporting Persons demand that the Board begin a sale of the Issuer.';
const REVIEW_SUPPORT = 'The Reporting Persons support the strategic review announced by the Board.';
const NEW_CEO = 'The Reporting Persons demand that the Board replace the Chief Executive Officer.';
const NO_SLATE = 'The Reporting Persons do not intend to seek board representation or to nominate director candidates.';
const staleSale = filing(BASE, [INVESTMENT, SALE]);
const correctedSale = filing(BASE, [INVESTMENT, REVIEW_SUPPORT]);

/** Skipped, since an empty answer would be right by default. The other two cases with no catalyst do have current text, and are graded. */
const ALL_WITHDRAWN = 'every filing withdrawn leaves nothing to find';
const SYNTHETIC = {
  'an addition leaves the first demand standing': build(
    [filing(BASE, [INVESTMENT, SALE]), filing(AMENDMENT, ['Item 4 is hereby amended and supplemented by adding the following:', NOMINATION])],
    [label('strategic_alternatives', 'demanding', base(1)), label('board_representation', 'demanding', amended(1))], []),
  'a partial replacement quotes the paragraph it deletes': build(
    [filing(BASE, [INVESTMENT, BUYBACK]), filing(AMENDMENT, [
      `The paragraph of Item 4 beginning "${BUYBACK}" is hereby deleted and replaced with the following:`,
      'The Reporting Persons now oppose any share repurchase program.'])],
    [label('capital_allocation', 'opposing', amended(1))], [base(1), amended(0)]),
  'a restatement reverses the stance': build(
    [filing(BASE, [INVESTMENT, NOMINATION]), filing(AMENDMENT, [RESTATED, SUPPORTS_SLATE])],
    [label('board_representation', 'supporting', amended(1))], [base(0), base(1)]),
  'a restatement drops the only demand': build(
    [filing(BASE, [INVESTMENT, NEW_CEO]), filing(AMENDMENT, [RESTATED, INVESTMENT])], [], [base(0), base(1)]),
  'an ambiguous target leaves the whole base uncertain': build(
    [filing(BASE, [BUYBACK, `${BUYBACK} The program would run for one year.`]), filing(AMENDMENT, [
      `The paragraph of Item 4 beginning "${BUYBACK}" is hereby deleted and replaced with the following:`, NEW_CEO])],
    [label('management_change', 'demanding', amended(1))], [base(0), base(1), amended(0)]),
  'a corrected edition replaces the first text of one accession': build(
    [staleSale, correctedSale], [label('strategic_alternatives', 'supporting', base(1))], [], { [BASE]: editionDigest(correctedSale) }),
  'a withdrawn amendment changes nothing': build(
    [filing(BASE, [INVESTMENT, NEW_CEO]), filing(AMENDMENT, [RESTATED, INVESTMENT])],
    [label('management_change', 'demanding', base(1))], [], { [AMENDMENT]: 'withdrawn' }),
  [ALL_WITHDRAWN]: build([filing(BASE, [NEW_CEO])], [], [], { [BASE]: 'withdrawn' }),
  // Both methods should fail these two. They have no idea what a sentence means.
  'other words for the same demand': build(
    [filing(BASE, [INVESTMENT, 'The Reporting Persons propose to refresh the directorate with three individuals of their choosing.'])],
    [label('board_representation', 'proposing', base(1))], []),
  'a denial that uses every keyword': build([filing(BASE, [INVESTMENT, NO_SLATE])], [], []),
} satisfies Record<string, ComparisonCase>;

/** Added after review. Kept apart so that the totals above stay comparable. */
const SHORT_DEMAND = 'We demand board representation.';
const SUPPLEMENTED = 'Item 4 is hereby amended and supplemented by adding the following:';
const WITHDRAWAL = 'The Reporting Persons withdraw their demand that the Board appoint the two director candidates nominated by the Reporting Persons.';
const AUCTION = 'In place of their earlier demand, the Reporting Persons demand that the Board begin a sale of the Issuer by auction.';
const REVIEWED = {
  'a deletion found by its position, with a short quotation': build(
    [filing(BASE, [INVESTMENT, SHORT_DEMAND]), filing(AMENDMENT, [`The second paragraph of Item 4 beginning "${SHORT_DEMAND}" is hereby deleted.`])],
    [], [base(1), amended(0)]),
  'a deletion in the active voice, with more text after it': build(
    [filing(BASE, [INVESTMENT, SHORT_DEMAND]), filing(AMENDMENT, [
      `The second paragraph of Item 4 is deleted. The Reporting Persons hereby withdraw the paragraph beginning "${SHORT_DEMAND}" The rest of Item 4 is unchanged.`])],
    [], [base(1), amended(0)]),
  'a deletion and its replacement in one paragraph': build(
    [filing(BASE, [INVESTMENT, SHORT_DEMAND]), filing(AMENDMENT, [
      `The second paragraph of Item 4 beginning "${SHORT_DEMAND}" is hereby deleted and replaced with the following: "${BUYBACK}"`])],
    [label('capital_allocation', 'proposing', amended(0))], [base(1)]),
  // The replay reads the rest as additions and leaves the first demand standing, so both methods return it.
  'a supplement that withdraws the demand': build(
    [filing(BASE, [INVESTMENT, NOMINATION]), filing(AMENDMENT, [SUPPLEMENTED, WITHDRAWAL])], [], [base(1)]),
  'a supplement that denies the demand': build(
    [filing(BASE, [INVESTMENT, NOMINATION]), filing(AMENDMENT, [SUPPLEMENTED, NO_SLATE])], [], [base(1)]),
  'a supplement that withdraws an earlier demand without naming it': build(
    [filing(BASE, [INVESTMENT, SALE]), filing(AMENDMENT, [SUPPLEMENTED, NOMINATION, 'The Reporting Persons withdraw their previous demand.'])],
    [label('board_representation', 'demanding', amended(1))], [base(1)]),
  // The replay looks for instructions in the first 400 characters only.
  'a supplement that deletes the demand further down': build(
    [filing(BASE, [INVESTMENT, NOMINATION]), filing(AMENDMENT, [SUPPLEMENTED, `${INVESTMENT} `.repeat(6), 'The second paragraph of Item 4 is hereby deleted.'])],
    [], [base(1)]),
  // Nothing in the wording marks the first demand as withdrawn, so claim review keeps a claim that cites both.
  'a supplement that replaces the demand in other words': build(
    [filing(BASE, [INVESTMENT, SALE]), filing(AMENDMENT, [SUPPLEMENTED, AUCTION])],
    [label('strategic_alternatives', 'demanding', amended(1))], [base(1)]),
} satisfies Record<string, ComparisonCase>;
const REPLAY_MISSES: Record<string, string[]> = {
  'a supplement that withdraws an earlier demand without naming it': [base(1)], 'a supplement that deletes the demand further down': [base(1)],
  'a supplement that replaces the demand in other words': [base(1)],
  'a supplement that withdraws the demand': [base(1)], 'a supplement that denies the demand': [base(1)],
};

const disputed = build([staleSale, correctedSale], [], [], { [BASE]: 'held' });
const CANARY = 'CANARY-private-text';
const [exhibitFiling] = (await datasetCases()).find(({ caseId }) => caseId === 'ex99-html-cost-plan')!.input.campaign.filings as [Filing];
const withBlock = (change: Partial<Filing['exhibitBlocks'][number]>): Filing =>
  ({ ...exhibitFiling, exhibitBlocks: exhibitFiling.exhibitBlocks.map((block, index) => (index === 0 ? { ...block, ...change } : block)) });
const FAULTS: Array<[string, unknown, string]> = [
  ['not a case', { campaign: CANARY }, 'input_invalid'],
  ['nothing', null, 'input_invalid'],
  ['an unknown field', { ...build([staleSale], [], []), note: CANARY }, 'input_invalid'],
  ['an unreadable time', build([{ ...staleSale, edgarAcceptanceTime: CANARY }], [], []), 'input_invalid'],
  ['no selection', { ...build([staleSale], [], []), selection: {} }, 'edition_unresolved'],
  ['an edition that is not there', build([staleSale], [], [], { [BASE]: editionDigest(correctedSale) }), 'edition_unresolved'],
  ['a selection for another filing', build([staleSale], [], [], { [AMENDMENT]: 'withdrawn' }), 'edition_unresolved'],
  ['another filing\'s paragraph', build([withBlock({ id: `${BASE}-EX99-p0-b0` })], [], []), 'input_out_of_scope'],
  ['text that does not match its digest', build([withBlock({ text: CANARY })], [], []), 'input_out_of_scope'],
  ['a gold label outside the case', build([staleSale], [label('other_stated_plan', 'proposing', amended(1))], []), 'gold_out_of_scope'],
  ['a gold label on text that no longer holds', build([staleSale], [label('strategic_alternatives', 'demanding', base(1))], [base(1)]), 'gold_out_of_scope'],
];

type Exhibit = Filing['exhibits'][number];
const withExhibit = (change: Partial<Exhibit>, exhibitBlocks = exhibitFiling.exhibitBlocks): Filing =>
  ({ ...exhibitFiling, exhibits: exhibitFiling.exhibits.map((exhibit) => ({ ...exhibit, ...change })), exhibitBlocks });
const { accession: EXHIBIT_FILING, exhibitBlocks: [firstBlock] } = exhibitFiling as Filing & { exhibitBlocks: [Filing['exhibitBlocks'][number]] };
const requires = (requiredParagraphIds: string[]) => [label('strategic_alternatives', 'demanding', ...requiredParagraphIds)];
/** All but the last two leave intact every ID and digest that the replay reports. */
const REVIEWED_FAULTS: Array<[string, unknown, string]> = [
  ['a block that names another filing', build([withBlock({ filingAccession: BASE })], [], []), 'input_out_of_scope'],
  ['an exhibit that names another filing', build([withExhibit({ accession: BASE })], [], []), 'input_out_of_scope'],
  ['blocks without their exhibit', build([{ ...exhibitFiling, exhibits: [] }], [], []), 'input_out_of_scope'],
  ['a block of another exhibit', build([withBlock({ exhibitSeq: 'EX98' })], [], []), 'input_out_of_scope'],
  ['an ID with another page', build([withBlock({ id: formatExhibitBlockId(EXHIBIT_FILING, firstBlock.exhibitSeq, 1, 0) })], [], []), 'input_out_of_scope'],
  ['a page that its ID does not show', build([withBlock({ pageNum: 1 })], [], []), 'input_out_of_scope'],
  ['a position that its ID does not show', build([withBlock({ blockIndex: 7 })], [], []), 'input_out_of_scope'],
  ['a page that this kind of exhibit cannot have', build([withBlock({ pageNum: 1, id: formatExhibitBlockId(EXHIBIT_FILING, firstBlock.exhibitSeq, 1, 0) })], [], []), 'input_out_of_scope'],
  ['fewer blocks than the exhibit reports', build([withExhibit({}, exhibitFiling.exhibitBlocks.slice(1))], [], []), 'input_out_of_scope'],
  ['corrected Item 4 text over the blocks of the first edition', build([{ ...correctedSale, item4Blocks: staleSale.item4Blocks }], [], []), 'input_out_of_scope'],
  ['Item 4 blocks with other paragraph breaks', build([{ ...staleSale, item4Blocks: [`${INVESTMENT} ${SALE}`] }], [], []), 'input_out_of_scope'],
  ['a required paragraph listed twice', build([staleSale], requires([base(1), base(1)]), []), 'input_invalid'],
  ['more required paragraphs than a claim can cite', build([filing(BASE, Array.from({ length: 6 }, () => SALE))], requires([0, 1, 2, 3, 4, 5].map(base)), []), 'input_invalid'],
];
/** Nothing here is wrong with the case. Some exhibit text just was never read, and the replay drops it silently. */
const UNREADABLE: Array<[string, ComparisonCase]> = [
  ['a withheld exhibit', build([withExhibit({ parseQuality: 'withheld_exhibit_parse_failed', parseState: 'withheld', blockCount: 0 }, [])], [], [])],
  // The next three contradict themselves. Each failure counts without the others.
  ['a withheld state with readable quality', build([withExhibit({ parseState: 'withheld' })], [], [])],
  ['a rejected state with readable quality', build([withExhibit({ parseState: 'rejected_4xx' })], [], [])],
  ['a failed quality with a clean state', build([withExhibit({ parseQuality: 'withheld_exhibit_parse_failed' })], [], [])],
  ['one page that could not be read', build([withExhibit({ unresolvedScannedPages: [2] })], [], [])],
  ['one block that could not be read', build([withBlock({ parseQuality: 'unresolved_scanned_page' })], [], [])],
];

const ready = (input: ComparisonCase): PreparedCase => {
  const prepared = prepareCase(input);
  if (prepared.status !== 'ready') throw new Error(prepared.status);
  return prepared;
};
const returned = (input: ComparisonCase, method: Method) => [...lookupAll(ready(input), method).values()].flat().map(({ id }) => id);

// ---------------------------------------------------------------------------

it('compares both methods on the same inputs, and prints the totals', async ({ annotate }) => {
  const dataset = await datasetCases();
  const inputs = {
    'the 18 evaluation cases': dataset.map(({ input }) => input),
    'synthetic amendment cases': [...Object.values(SYNTHETIC), disputed, ...FAULTS.map(([, input]) => input)],
    'cases added after review': [...Object.values(REVIEWED), ...UNREADABLE.map(([, input]) => input), ...REVIEWED_FAULTS.map(([, input]) => input)],
  };
  const totals = Object.fromEntries(Object.entries(inputs).map(([name, cases]) => [name, summarizeComparison(cases.map(compareCase))]));
  for (const [name, cases] of Object.entries(inputs)) {
    // The same input twice gives the same totals, and the totals hold numbers and fixed keys only.
    expect(summarizeComparison(cases.map(compareCase))).toEqual(totals[name]);
    expect(JSON.stringify(totals[name])).not.toMatch(/CANARY|0009|Reporting|item4|[0-9a-f]{16}/);
    const { keyword, amendment, ...rest } = totals[name]!;
    expect(rest.compared + rest.held + rest.skipped.unreadable + rest.skipped.empty_scope + Object.values(rest.errors).reduce((sum, count) => sum + count, 0)).toBe(rest.cases);
    const line = (metric: string, before: { n: number; of: number }, after: { n: number; of: number }) =>
      `  ${metric.padEnd(26)} keyword ${`${before.n}/${before.of}`.padEnd(8)} cross-amendment ${after.n}/${after.of}`;
    await annotate(`${name}, input digest ${sha256String(canonicalJson(cases)).slice(0, 12)}\n${(Object.keys(keyword) as Array<keyof typeof keyword>)
      .map((metric) => line(metric, keyword[metric], amendment[metric])).join('\n')}\n  ${JSON.stringify(rest)}`);
  }

  // Every figure in docs/ai-retrieval-comparison.md, numerator and denominator.
  const figures = (name: string) => {
    const { keyword, amendment } = totals[name]!;
    return Object.fromEntries((Object.keys(keyword) as Array<keyof typeof keyword>)
      .map((key) => [key, [keyword[key], amendment[key]].map(({ n, of }) => `${n}/${of}`).join(' ')]));
  };
  const none = { input_invalid: 0, edition_unresolved: 0, input_out_of_scope: 0, gold_out_of_scope: 0, replay_failed: 0 };
  expect(figures('the 18 evaluation cases')).toEqual({
    requiredFound: '20/20 20/20', returnedCurrent: '24/27 24/24', lookupsCorrect: '158/162 161/162', emptyCorrect: '2/2 2/2',
    claimsKept: '13/24 13/21', keptWrong: '0/13 0/13',
    schemaAndCitationsValid: '15/18 18/18', catalystStanceExactMatch: '13/18 16/18', requiredCitationsCovered: '17/18 17/18', overallExactMatch: '13/18 16/18',
  });
  expect(figures('synthetic amendment cases')).toEqual({
    requiredFound: '7/8 7/8', returnedCurrent: '8/15 8/8', lookupsCorrect: '75/81 79/81', emptyCorrect: '0/2 1/2',
    claimsKept: '5/10 7/8', keptWrong: '0/5 0/7',
    schemaAndCitationsValid: '5/9 9/9', catalystStanceExactMatch: '4/9 7/9', requiredCitationsCovered: '7/9 8/9', overallExactMatch: '3/9 7/9',
  });
  expect(figures('cases added after review')).toEqual({
    requiredFound: '3/3 3/3', returnedCurrent: '6/16 5/10', lookupsCorrect: '64/72 67/72', emptyCorrect: '0/5 2/5',
    claimsKept: '1/10 1/7', keptWrong: '1/1 1/1',
    schemaAndCitationsValid: '0/8 3/8', catalystStanceExactMatch: '1/8 3/8', requiredCitationsCovered: '7/8 7/8', overallExactMatch: '0/8 2/8',
  });
  expect(totals['the 18 evaluation cases']).toMatchObject({
    cases: 18, compared: 18, held: 0, skipped: { unreadable: 0, empty_scope: 0 }, errors: none, removed: { superseded: 1, uncertain: 2, instruction: 0 },
    newMissing: 0, casesImproved: 3, casesRegressed: 0,
  });
  expect(totals['synthetic amendment cases']).toMatchObject({
    cases: 22, compared: 9, held: 1, skipped: { unreadable: 0, empty_scope: 1 },
    errors: { ...none, input_invalid: 4, edition_unresolved: 3, input_out_of_scope: 2, gold_out_of_scope: 2 },
    removed: { superseded: 3, uncertain: 2, instruction: 2 }, newMissing: 0, casesImproved: 4, casesRegressed: 0,
  });
  expect(totals['cases added after review']).toMatchObject({
    cases: 27, compared: 8, held: 0, skipped: { unreadable: 6, empty_scope: 0 }, errors: { ...none, input_invalid: 2, input_out_of_scope: 11 },
    removed: { superseded: 3, uncertain: 0, instruction: 3 }, newMissing: 0, casesImproved: 3, casesRegressed: 0,
  });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('gives keyword lookup every paragraph, and agrees with the hand labels on what is current', async () => {
  for (const { caseId, input } of [...await datasetCases(), ...Object.entries({ ...SYNTHETIC, ...REVIEWED }).map(([caseId, input]) => ({ caseId, input }))]) {
    if (caseId === ALL_WITHDRAWN) continue;
    const prepared = ready(input);
    const ids = prepared.candidates.map(({ id }) => id);
    expect([...prepared.current].sort(), caseId).toEqual(ids.filter((id) => !input.notCurrentParagraphIds.includes(id) || REPLAY_MISSES[caseId]?.includes(id)).sort());
    // Changing every label changes nothing that either method returns.
    const blind = { ...input, expectedCatalysts: [], notCurrentParagraphIds: [] };
    for (const method of ['keyword', 'amendment'] as const) expect(returned(blind, method), caseId).toEqual(returned(input, method));
  }
});

it.each<[keyof typeof SYNTHETIC | keyof typeof REVIEWED, string[], string[]]>([
  ['an addition leaves the first demand standing', [amended(1), base(1)], [amended(1), base(1)]],
  ['a partial replacement quotes the paragraph it deletes', [amended(0), amended(1), base(1)], [amended(1)]],
  ['a restatement reverses the stance', [amended(1), base(1)], [amended(1)]],
  ['a restatement drops the only demand', [base(1)], []],
  ['an ambiguous target leaves the whole base uncertain', [amended(0), base(0), base(1), amended(1)], [amended(1)]],
  ['a corrected edition replaces the first text of one accession', [base(1)], [base(1)]],
  ['a withdrawn amendment changes nothing', [base(1)], [base(1)]],
  ['other words for the same demand', [], []],
  ['a denial that uses every keyword', [base(1)], [base(1)]],
  ['a deletion found by its position, with a short quotation', [amended(0), base(1)], []],
  ['a deletion in the active voice, with more text after it', [amended(0), base(1)], []],
  // Keyword lookup also finds the new paragraph under the type that it deletes.
  ['a deletion and its replacement in one paragraph', [amended(0), base(1), amended(0)], [amended(0)]],
  ['a supplement that withdraws the demand', [amended(1), base(1)], [amended(1), base(1)]],
  ['a supplement that denies the demand', [amended(1), base(1)], [amended(1), base(1)]],
  ['a supplement that withdraws an earlier demand without naming it', [amended(1), base(1)], [amended(1), base(1)]],
  ['a supplement that deletes the demand further down', [base(1)], [base(1)]],
  ['a supplement that replaces the demand in other words', [amended(1), base(1)], [amended(1), base(1)]],
])('%s', (name, keyword, amendment) => {
  const input = { ...SYNTHETIC, ...REVIEWED }[name];
  expect(returned(input, 'keyword')).toEqual(keyword);
  expect(returned(input, 'amendment')).toEqual(amendment);
});

it('tells a keyword inside an instruction to delete from one that stands', () => {
  for (const [text, stands] of [
    [`Item 4 is hereby amended and restated in its entirety to read as follows: ${SHORT_DEMAND}`, true],
    [`Item 4 is amended to replace the third paragraph with the following: ${SHORT_DEMAND}`, true],
    [`The sentence "${INVESTMENT}" in Item 4 has been deleted and is replaced by "${SHORT_DEMAND}"`, true],
    ['The final paragraph is hereby superseded; we demand a board seat.', true],
    ['As described in Item 4, the Reporting Persons demand that the Chief Executive Officer be replaced.', true],
    ['The Reporting Persons demand that the poison pill be removed.', true],
    [`Paragraph 2 of Item 4 is hereby amended by deleting "${SHORT_DEMAND}"`, false],
    ['The second paragraph of Item 4, concerning a dividend, is hereby withdrawn.', false],
    // A known loss: a demand that comes before the instruction, in the same paragraph.
    [`${SHORT_DEMAND} The second paragraph of Item 4 is hereby deleted.`, false],
  ] as const) expect(returned(build([filing(BASE, [text])], [], []), 'amendment').length > 0, text).toBe(stands);
});

it('holds a disputed edition, and reports a bad input as a fixed code', () => {
  expect(compareCase(disputed)).toEqual({ status: 'held' });
  for (const [name, input, code] of [...FAULTS, ...REVIEWED_FAULTS]) expect(compareCase(input), name).toEqual({ status: 'error', code });
  replay.fails = true;
  try {
    expect(compareCase(build([staleSale], [], []))).toEqual({ status: 'error', code: 'replay_failed' });
  } finally {
    replay.fails = false;
  }
});

it('accepts Item 4 blocks that differ from the text in spacing and quotation marks only, or that are missing', () => {
  const quoted = filing(BASE, [INVESTMENT, `They call it "strategic". ${SALE}`]);
  const asFiled = quoted.item4Blocks.map((text) => ` ${text.replace(' ', '\n ').replace('"', '\u201c').replace('"', '\u201d')} `);
  expect(asFiled).not.toEqual(quoted.item4Blocks);
  for (const item4Blocks of [quoted.item4Blocks, asFiled, []]) {
    expect(returned(build([{ ...quoted, item4Blocks }], [], []), 'amendment')).toEqual([base(1)]);
  }
});

it('skips a case with nothing to grade, and still has a total for every metric when nothing is graded', () => {
  expect(compareCase(SYNTHETIC[ALL_WITHDRAWN])).toEqual({ status: 'skipped', reason: 'empty_scope' });
  for (const [name, input] of UNREADABLE) expect(compareCase(input), name).toEqual({ status: 'skipped', reason: 'unreadable' });
  // This state keeps its local text.
  expect(compareCase(build([withExhibit({ parseState: 'degraded_cloud_failed' })], [], [])).status).toBe('compared');
  const { compared, skipped, held, keyword, amendment } = summarizeComparison([...UNREADABLE.map(([, input]) => compareCase(input)), compareCase(disputed)]);
  expect([compared, skipped, held]).toEqual([0, { unreadable: 6, empty_scope: 0 }, 1]);
  for (const result of [keyword, amendment]) {
    expect(Object.values(result)).toHaveLength(10);
    for (const tally of Object.values(result)) expect(tally).toEqual({ n: 0, of: 0 });
  }
});

const DEMANDS_SEAT = 'The Reporting Persons demand a board seat.';
const REJECTION = 'The Reporting Persons reject the demand for a board seat.';

it.each([REJECTION, ...['have rejected', 'refuse', 'refused', 'repudiate', 'decline', 'declined to support', 'oppose', 'turn down', 'turned down'].map((verb) => REJECTION.replace('reject', verb))])(
  'does not keep a demand that the filer turns down: %s', (text) => {
    const prepared = ready(build([filing(BASE, [text])], [], []));
    const claim = { catalystType: 'board_representation', actionStance: 'demanding', summary: text, paragraphIds: [base(0)] };
    expect(reviewClaim(prepared, claim)).toBe('retracted');
    // Nor one from another paragraph that the filer then turns down.
    const both = ready(build([filing(BASE, [DEMANDS_SEAT, text])], [], []));
    expect(reviewClaim(both, { ...claim, summary: DEMANDS_SEAT })).toBe('retracted');
  });

it('does not keep a demand that a later supplement turns down without naming it', () => {
  const claim = { catalystType: 'strategic_alternatives', actionStance: 'demanding', summary: SALE, paragraphIds: [base(1)] };
  const supplemented = (text: string) => reviewClaim(ready(build([filing(BASE, [INVESTMENT, SALE]), filing(AMENDMENT, [SUPPLEMENTED, text])], [], [])), claim);
  expect(supplemented('The Reporting Persons now oppose that demand.')).toBe('retracted');
  // One that says nothing against it leaves it standing.
  expect(supplemented(INVESTMENT)).toBe('supported');
});

it('withholds every claim that the selected edition does not state in full', async ({ annotate }) => {
  const twoTypes = ready((await datasetCases()).find(({ caseId }) => caseId === 'buyback-proposal')!.input);
  const { id, text } = twoTypes.candidates.find((candidate) => candidate.text.includes('repurchase'))!;
  const buyback = { catalystType: 'capital_allocation', actionStance: 'proposing', summary: text, paragraphIds: [id] };
  const reversed = ready(SYNTHETIC['a restatement reverses the stance']);
  const supporting = { catalystType: 'board_representation', actionStance: 'supporting', summary: SUPPORTS_SLATE, paragraphIds: [amended(1)] };
  const deletion = SYNTHETIC['a partial replacement quotes the paragraph it deletes'];
  const short = ready(REVIEWED['a deletion found by its position, with a short quotation']);
  const replaced = ready(REVIEWED['a deletion and its replacement in one paragraph']);
  const unnamed = ready(REVIEWED['a supplement that withdraws an earlier demand without naming it']);
  const demand = { catalystType: 'board_representation', actionStance: 'demanding', summary: NOMINATION, paragraphIds: [base(1)] };
  /**
   * `unsupported`: the selected edition does not say it, or no longer does. `miscited`: accurate, with a citation that does not show it.
   * `malformed`: not a claim at all.
   */
  type Kind = 'accurate' | 'unsupported' | 'miscited' | 'malformed';
  const claims: Array<[string, PreparedCase, unknown, Kind, ClaimVerdict]> = [
    ['an exact quotation', reversed, supporting, 'accurate', 'supported'],
    ['a contradiction with a valid citation', reversed, { ...supporting, summary: 'The Reporting Persons oppose the director candidates nominated by the Board.' }, 'unsupported', 'not_quoted'],
    ['a clipped quotation', reversed, { ...supporting, summary: 'The Reporting Persons support the director candidates' }, 'accurate', 'not_quoted'],
    ['a quotation with the opposite stance', reversed, { ...supporting, actionStance: 'opposing' }, 'unsupported', 'label_mismatch'],
    ['a quotation with another type', reversed, { ...supporting, catalystType: 'capital_allocation' }, 'unsupported', 'label_mismatch'],
    ['a second citation that says nothing of the kind', reversed, { ...supporting, paragraphIds: [amended(1), amended(0)] }, 'miscited', 'label_mismatch'],
    ['text that was replaced', reversed, { ...supporting, actionStance: 'demanding', summary: NOMINATION, paragraphIds: [base(1)] }, 'unsupported', 'invalid_or_not_current'],
    ['the sentence that deletes it', ready(deletion), {
      catalystType: 'capital_allocation', actionStance: 'proposing', summary: deletion.campaign.filings[1]!.item4Blocks[0], paragraphIds: [amended(0)],
    }, 'unsupported', 'invalid_or_not_current'],
    ['the first edition, under an ID that is still valid', ready(SYNTHETIC['a corrected edition replaces the first text of one accession']),
      { catalystType: 'strategic_alternatives', actionStance: 'demanding', summary: SALE, paragraphIds: [base(1)] }, 'unsupported', 'not_quoted'],
    ['a denial read as a plan', ready(SYNTHETIC['a denial that uses every keyword']),
      { ...supporting, actionStance: 'proposing', summary: NO_SLATE, paragraphIds: [base(1)] }, 'unsupported', 'negated'],
    ['a deletion with a short quotation, read as a demand', short, { ...demand, summary: short.candidates[0]!.text, paragraphIds: [amended(0)] }, 'unsupported', 'invalid_or_not_current'],
    ['the deleted half of a replacement', replaced, { ...demand, summary: replaced.candidates[0]!.text, paragraphIds: [amended(0)] }, 'unsupported', 'retracted'],
    ['a withdrawal, read as a demand', ready(REVIEWED['a supplement that withdraws the demand']), { ...demand, summary: WITHDRAWAL, paragraphIds: [amended(1)] }, 'unsupported', 'retracted'],
    ['the demand that it withdraws', ready(REVIEWED['a supplement that withdraws the demand']), demand, 'unsupported', 'retracted'],
    ['a demand that a later paragraph denies', ready(REVIEWED['a supplement that denies the demand']), demand, 'unsupported', 'negated'],
    ['a demand that a later paragraph withdraws without naming it', unnamed,
      { catalystType: 'strategic_alternatives', actionStance: 'demanding', summary: SALE, paragraphIds: [base(1)] }, 'unsupported', 'retracted'],
    ['a demand deleted further down a supplement', ready(REVIEWED['a supplement that deletes the demand further down']), demand, 'unsupported', 'retracted'],
    ['a demand that the filer rejects', ready(build([filing(BASE, [REJECTION])], [], [])),
      { ...demand, summary: REJECTION, paragraphIds: [base(0)] }, 'unsupported', 'retracted'],
    ['another filing', reversed, { ...supporting, paragraphIds: [`${BASE}9:item4:1`] }, 'miscited', 'invalid_or_not_current'],
    ['a buyback proposal that mentions acquisitions, read as a merger fight', twoTypes, { ...buyback, catalystType: 'm_and_a_opposition' }, 'unsupported', 'ambiguous_type'],
    ['no stance', reversed, { ...supporting, actionStance: undefined }, 'malformed', 'invalid_or_not_current'],
    ['no claim', reversed, null, 'malformed', 'invalid_or_not_current'],
    // Accurate, and withheld all the same. That is the price of a check that cannot read.
    ['the new demand next to that withdrawal', unnamed, { ...demand, paragraphIds: [amended(1)] }, 'accurate', 'retracted'],
    // Its stance is read from the deleted words.
    ['a replacement in the same paragraph as the deletion', replaced, {
      catalystType: 'capital_allocation', actionStance: 'proposing', summary: replaced.candidates[0]!.text, paragraphIds: [amended(0)],
    }, 'accurate', 'label_mismatch'],
    ['a fair paraphrase', reversed, { ...supporting, summary: 'The Reporting Persons back the Board slate.' }, 'accurate', 'not_quoted'],
    ['the same buyback proposal, read correctly', twoTypes, buyback, 'accurate', 'ambiguous_type'],
  ];
  const kept: Record<Kind, [number, number]> = { accurate: [0, 0], unsupported: [0, 0], miscited: [0, 0], malformed: [0, 0] };
  for (const [name, source, claim, kind, verdict] of claims) {
    expect(reviewClaim(source, claim), name).toBe(verdict);
    kept[kind][0] += verdict === 'supported' ? 1 : 0;
    kept[kind][1] += 1;
  }
  expect(kept).toEqual({ accurate: [1, 6], unsupported: [0, 16], miscited: [0, 2], malformed: [0, 2] });
  await annotate(`seeded review inputs kept: ${Object.entries(kept).map(([kind, [n, of]]) => `${kind} ${n}/${of}`).join(', ')}`);
});

describe('the existing evaluation', () => {
  it('still plans 18 cases, two profiles and 216 requests, and sends none', async () => {
    const factory = vi.fn();
    const { mode, status, plan } = await runEval({ datasetPath: DATASET_PATH, env: TEST_KEYS, modelInvokerFactory: factory });
    expect([mode, status, plan.cases.length, plan.profiles.length, plan.settings.maxProviderRequests]).toEqual(['preflight', 'ready', 18, 2, 216]);
    expect([factory.mock.calls.length, fetchSpy.mock.calls.length]).toEqual([0, 0]);
  });

  it('grades both mock readers exactly as this comparison does', async () => {
    const { dir, cleanup } = await makeTempDir();
    try {
      const cases = await datasetCases();
      const inputs = cases.map(({ input }) => input);
      // Each profile slot carries one method's mock reader. No provider is behind either.
      const slots = Object.fromEntries((['keyword', 'amendment'] as const).map((method, index) => [DEFAULT_EVAL_PROFILES[index]!, method]));
      const result = await runEval({
        live: true, datasetPath: DATASET_PATH, env: TEST_KEYS, outputPath: join(dir, 'report.json'),
        modelInvokerFactory: ({ profileId }) => async ({ user }) => {
          const input = inputs.find(({ campaign }) => user.includes(`- campaignKey: ${campaign.campaignKey}\n`))!;
          return { parsedOutput: mockRead(lookupAll(ready(input), slots[profileId]!)), refusalReason: null };
        },
      });
      if (result.mode !== 'live') throw new Error(result.status);
      const totals = summarizeComparison(inputs.map(compareCase));
      expect(result.profiles).toHaveLength(2);
      for (const { aiProfile, rates, providerRequests, counts, perCase } of result.profiles) {
        expect([providerRequests, counts.execution_error, counts.skipped]).toEqual([0, 0, 0]);
        // Case by case, since two mistakes could cancel out in a rate.
        expect(perCase).toHaveLength(18);
        for (const { caseId, input } of cases) {
          const outcome = perCase.find((entry) => entry.caseId === caseId)!;
          const compared = compareCase(input);
          if (!('grade' in outcome) || compared.status !== 'compared') throw new Error(caseId);
          const { reasons: _, ...grade } = outcome.grade;
          const { schemaAndCitationsValid, catalystStanceExactMatch, requiredCitationsCovered, overallExactMatch } = compared[slots[aiProfile]!];
          expect(Object.fromEntries(Object.entries({ schemaAndCitationsValid, catalystStanceExactMatch, requiredCitationsCovered, overallExactMatch })
            .map(([metric, { n }]) => [metric, n])), `${aiProfile} ${caseId}`).toEqual(grade);
        }
        for (const metric of ['schemaAndCitationsValid', 'catalystStanceExactMatch', 'requiredCitationsCovered', 'overallExactMatch'] as const) {
          expect(rates![metric], `${aiProfile} ${metric}`).toBe(totals[slots[aiProfile]!][metric].n / 18);
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });
});

it('measures the local cost of each method', async ({ annotate }) => {
  const inputs = (await datasetCases()).map(({ input }) => input);
  const time = (run: () => void) => { const started = performance.now(); run(); return performance.now() - started; };
  // From raw input to hits, preparation included. Keyword lookup gets its paragraphs from the replay here, so it pays for that as well.
  const endToEnd = (method: Method) => time(() => { for (const input of inputs) lookupAll(ready(input), method); });
  const rounds: Array<Record<Method | 'replay', number>> = [];
  for (let round = -5; round < 50; round += 1) {
    const order: Method[] = round % 2 === 0 ? ['keyword', 'amendment'] : ['amendment', 'keyword'];
    const taken = Object.fromEntries(order.map((method) => [method, endToEnd(method)])) as Record<Method, number>;
    const replayed = time(() => { for (const { campaign } of inputs) reconstructCampaign(campaign); });
    if (round >= 0) rounds.push({ ...taken, replay: replayed });
  }
  const median = (values: number[]) => {
    const sorted = values.toSorted((a, b) => a - b);
    return ((sorted[24]! + sorted[25]!) / 2).toFixed(2);
  };
  await annotate(`18 cases, 50 paired rounds in alternating order after 5 to warm up, this machine, medians: keyword ${median(rounds.map(({ keyword }) => keyword))} ms, `
    + `cross-amendment ${median(rounds.map(({ amendment }) => amendment))} ms, paired difference ${median(rounds.map(({ keyword, amendment }) => amendment - keyword))} ms. `
    + `The replay alone, included in both: ${median(rounds.map(({ replay: replayed }) => replayed))} ms`);
});
