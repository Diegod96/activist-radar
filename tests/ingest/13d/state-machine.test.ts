import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  exhibitsBelong,
  CAMPAIGN_EXTRACTION_CACHE_KEY_VERSION,
  PRE_XML_LEGACY_BADGE,
  type ReconstructCampaignInput,
  type ReconstructFilingInput,
  classifyAmendmentItem4,
  normalizeText,
  reconstructCampaign,
  reconstructCampaignAndCacheKey,
} from '../../../src/ingest/13d/state-machine.ts';
import {
  CampaignDetailSchema,
  type CampaignDetail,
  type CampaignParagraph,
  type ExhibitBlock,
  type ExhibitParseQuality,
  type FilingExhibit,
} from '../../../src/shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../../../src/shared/hash.ts';
import { fixtureFiles } from '../../restore/fixture.ts';

// ---------------------------------------------------------------------------
// Fixture builders (offline, deterministic)
// ---------------------------------------------------------------------------

const Q =
  'The Reporting Persons intend to engage with the Board regarding a strategic review of the Issuer, including a potential sale of the Company.';
const R = 'The Reporting Persons may seek board representation.';
const P =
  'On March 3, 2025 the Reporting Persons delivered a letter to the Board nominating three director candidates.';

const FULL = 'Item 4 of the Schedule 13D is hereby amended and restated in its entirety as follows:';
const ADDITIVE = 'Item 4 of the Schedule 13D is hereby amended and supplemented by adding the following:';
const UNRESOLVED_PARTIAL = 'Item 4 is hereby amended so that the last paragraph thereof is deleted and replaced with the following:';

let seq = 0;
function filing(
  overrides: Partial<ReconstructFilingInput> & Pick<ReconstructFilingInput, 'accession' | 'item4Blocks'>,
): ReconstructFilingInput {
  seq += 1;
  const amendmentNo = overrides.amendmentNo ?? 1;
  return {
    formType: amendmentNo === 0 ? 'SCHEDULE 13D' : 'SCHEDULE 13D/A',
    amendmentNo,
    filingDate: '2025-02-01',
    edgarAcceptanceTime: new Date(Date.UTC(2025, 1, 1) + seq * 60_000).toISOString(),
    previouslyFiledFlag: false,
    item4Text: overrides.item4Blocks.join('\n\n'),
    reportingPersons: [],
    exhibits: [],
    exhibitBlocks: [],
    edgarUrl: `https://www.sec.gov/Archives/edgar/data/1234567/${overrides.accession.replace(/-/g, '')}.txt`,
    ...overrides,
  };
}

function campaign(filings: ReconstructFilingInput[]): ReconstructCampaignInput {
  return {
    campaignKey: '0001234567:group-a',
    issuerCik: '0001234567',
    ticker: 'ACME',
    issuerName: 'Acme Corp',
    leadReportingGroupKey: 'group-a',
    leadActivistName: 'Example Capital LP',
    filings,
  };
}

function exhibit(accession: string, sequence: string, parseQuality: ExhibitParseQuality): FilingExhibit {
  return {
    accession,
    sequence,
    docType: `EX-99.${sequence}`,
    filename: `ex99-${sequence}.pdf`,
    description: null,
    edgarUrl: `https://www.sec.gov/Archives/edgar/data/1234567/ex99-${sequence}.pdf`,
    kind: 'pdf',
    parseQuality,
    parseState: parseQuality === 'local_clean' ? 'clean' : 'withheld',
    totalPages: 1,
    unresolvedScannedPages: [],
    complexFallbackPages: [],
    blockCount: 1,
    errorMessage: null,
  };
}

function block(accession: string, exhibitSeq: string, blockIndex: number, text: string, parseQuality: ExhibitParseQuality): ExhibitBlock {
  return {
    id: `${accession}:ex${exhibitSeq}:0:${blockIndex}`,
    filingAccession: accession,
    exhibitSeq,
    pageNum: 0,
    blockIndex,
    text,
    sha256: sha256String(text),
    parseQuality,
  };
}

function byText(paragraphs: ReadonlyArray<CampaignParagraph>, text: string): CampaignParagraph {
  const found = paragraphs.filter((p) => p.text === text);
  expect(found).toHaveLength(1);
  return found[0]!;
}

function texts(paragraphs: ReadonlyArray<CampaignParagraph>): string[] {
  return paragraphs.map((p) => p.text);
}

function lastTransition(detail: CampaignDetail) {
  return detail.transitions[detail.transitions.length - 1]!;
}

const initial = (accession = '0000000001-25-000001') =>
  filing({ accession, amendmentNo: 0, item4Blocks: [Q, R, 'Except as set forth herein, no plans or proposals.'] });

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

describe('classifyAmendmentItem4', () => {
  it('normalizes whitespace and curly quotes', () => {
    expect(normalizeText('  “A  b”\n\tc ')).toBe('"A b" c');
  });

  it('recognizes each branch from the first 400 normalized characters', () => {
    expect(classifyAmendmentItem4(FULL, [], 'certain').branch).toBe('full_restatement');
    expect(classifyAmendmentItem4('Item 4 is hereby amended and restated in its entirety.', [], 'certain').branch).toBe(
      'full_restatement',
    );
    expect(classifyAmendmentItem4(ADDITIVE, [], 'certain').branch).toBe('additive_supplement');
    expect(classifyAmendmentItem4('Item 4 is hereby supplemented as follows:', [], 'certain').branch).toBe(
      'additive_supplement',
    );
    expect(classifyAmendmentItem4(UNRESOLVED_PARTIAL, [], 'certain').branch).toBe('partial_restatement');
    expect(classifyAmendmentItem4('The Reporting Persons sold shares.', [], 'certain').branch).toBe('indeterminate');
    // Deletion cue plus "in its entirety" outside the full-restatement wording fails closed.
    expect(classifyAmendmentItem4('Item 4 is amended and restated in its entirety.', [], 'certain').branch).toBe(
      'indeterminate',
    );
    // Additive wording combined with replacement wording is not additive.
    expect(
      classifyAmendmentItem4(`${ADDITIVE} the third paragraph is deleted and replaced.`, [], 'certain').branch,
    ).toBe('partial_restatement');
    // Wording past the 400-character window is not classified.
    expect(classifyAmendmentItem4(`${'x'.repeat(401)} ${FULL}`, [], 'certain').branch).toBe('indeterminate');
  });
});

// ---------------------------------------------------------------------------
// Branches through reconstructCampaign
// ---------------------------------------------------------------------------

describe('reconstructCampaign branches', () => {
  it('initial Schedule 13D is certain with every paragraph active', () => {
    const detail = reconstructCampaign(campaign([initial()]));
    expect(detail.campaign.uncertaintyState).toBe('certain');
    expect(detail.campaign.extractionScope).toBe('full_current_state');
    expect(detail.campaign.preXmlLegacyBase).toBe(false);
    expect(detail.transitions[0]!.classificationBranch).toBe('initial');
    expect(detail.historyParagraphs.every((p) => p.state === 'active')).toBe(true);
    expect(detail.currentActiveEvidence).toHaveLength(3);
    expect(() => CampaignDetailSchema.parse(detail)).not.toThrow();
  });

  it('branch 1: full_restatement retires every prior paragraph and restores certain', () => {
    const detail = reconstructCampaign(
      campaign([
        initial(),
        filing({ accession: 'A1', item4Blocks: ['The Reporting Persons sold shares.'] }),
        filing({ accession: 'A2', item4Blocks: [FULL, 'Restated plans.'] }),
      ]),
    );
    expect(detail.transitions[1]!.uncertaintyStateAfter).toBe('uncertain_amendment_target');
    const last = lastTransition(detail);
    expect(last.classificationBranch).toBe('full_restatement');
    expect(last.uncertaintyStateBefore).toBe('uncertain_amendment_target');
    expect(last.uncertaintyStateAfter).toBe('certain');
    expect(last.supersededParagraphIds).toHaveLength(4);
    expect(detail.campaign.uncertaintyState).toBe('certain');
    expect(detail.campaign.extractionScope).toBe('full_current_state');
    expect(texts(detail.currentActiveEvidence)).toEqual([FULL, 'Restated plans.']);
    for (const p of detail.historyParagraphs.filter((x) => x.filingAccession !== 'A2')) {
      expect(p.state).toBe('superseded');
      expect(p.supersededByAccession).toBe('A2');
    }
  });

  it('branch 2a: ordinal partial restatement while certain retires only that paragraph', () => {
    const text = 'The second paragraph of Item 4 is hereby deleted and replaced with the following:';
    const detail = reconstructCampaign(
      campaign([initial(), filing({ accession: 'A1', item4Blocks: [text, 'New second paragraph.'] })]),
    );
    const t = lastTransition(detail);
    const r = byText(detail.historyParagraphs, R);
    expect(t.classificationBranch).toBe('partial_restatement');
    expect(t.resolvedTargetParagraphId).toBe(r.id);
    expect(t.supersededParagraphIds).toEqual([r.id]);
    expect(r.state).toBe('superseded');
    expect(r.supersededByAccession).toBe('A1');
    expect(byText(detail.historyParagraphs, Q).state).toBe('active');
    expect(detail.campaign.uncertaintyState).toBe('certain');
    expect(texts(detail.currentActiveEvidence)).toEqual([
      Q,
      'Except as set forth herein, no plans or proposals.',
      text,
      'New second paragraph.',
    ]);
  });

  it('branch 2a: ordinal out of range or while uncertain does not resolve', () => {
    const history = reconstructCampaign(campaign([initial()])).historyParagraphs;
    const text = 'The ninth paragraph of Item 4 is hereby deleted.';
    expect(classifyAmendmentItem4('The 9th paragraph of Item 4 is hereby deleted.', history, 'certain')).toMatchObject({
      branch: 'partial_restatement',
      resolvedTargetParagraphId: null,
    });
    // "ninth" is not a recognized ordinal: still a partial restatement, but unresolved.
    expect(classifyAmendmentItem4(text, history, 'certain')).toMatchObject({
      branch: 'partial_restatement',
      resolvedTargetParagraphId: null,
    });
    expect(
      classifyAmendmentItem4('The 2nd paragraph of Item 4 is hereby deleted.', history, 'certain').resolvedTargetParagraphId,
    ).toBe(byText(history, R).id);
    expect(
      classifyAmendmentItem4('The 2nd paragraph of Item 4 is hereby deleted.', history, 'uncertain_amendment_target')
        .resolvedTargetParagraphId,
    ).toBeNull();
  });

  it('branch 2b: a >= 60-char quoted clause resolves uniquely even while uncertain', () => {
    const history = reconstructCampaign(campaign([initial()])).historyParagraphs.map((p) => ({
      ...p,
      state: 'uncertain_current_state' as const,
    }));
    const quoted = `Item 4 is hereby amended so that the paragraph that reads \u201C${Q}\u201D is deleted and replaced.`;
    const result = classifyAmendmentItem4(quoted, history, 'uncertain_amendment_target');
    expect(result).toMatchObject({
      branch: 'partial_restatement',
      resolvedTargetParagraphId: byText(history, Q).id,
      targetResolution: 'quoted_clause',
    });
  });

  it('branch 2b: short or ambiguous quotes fail closed to uncertain_amendment_target', () => {
    const shortQuote = 'Item 4 is hereby amended so that "may seek board representation" is deleted and replaced.';
    const short = reconstructCampaign(campaign([initial(), filing({ accession: 'A1', item4Blocks: [shortQuote] })]));
    expect(lastTransition(short)).toMatchObject({
      classificationBranch: 'partial_restatement',
      resolvedTargetParagraphId: null,
      uncertaintyStateAfter: 'uncertain_amendment_target',
      extractionScopeAfter: 'incremental_amendment_only',
      supersededParagraphIds: [],
    });

    const duplicated = filing({ accession: '0000000001-25-000001', amendmentNo: 0, item4Blocks: [Q, `${Q} Also more.`] });
    const ambiguousText = `Item 4 is hereby amended so that "${Q}" is deleted and replaced.`;
    const ambiguous = reconstructCampaign(
      campaign([duplicated, filing({ accession: 'A1', item4Blocks: [ambiguousText] })]),
    );
    expect(lastTransition(ambiguous).resolvedTargetParagraphId).toBeNull();
    expect(ambiguous.campaign.uncertaintyState).toBe('uncertain_amendment_target');
    expect(ambiguous.historyParagraphs.filter((p) => p.filingAccession !== 'A1').map((p) => p.state)).toEqual([
      'uncertain_current_state',
      'uncertain_current_state',
    ]);
  });

  it('branch 3: additive supplement stays certain with active paragraphs', () => {
    const detail = reconstructCampaign(campaign([initial(), filing({ accession: 'A1', item4Blocks: [ADDITIVE, P] })]));
    expect(lastTransition(detail).classificationBranch).toBe('additive_supplement');
    expect(detail.campaign.uncertaintyState).toBe('certain');
    expect(byText(detail.historyParagraphs, P).state).toBe('active');
    expect(detail.currentActiveEvidence).toHaveLength(5);
  });

  it('branch 3: additive supplement while uncertain persists uncertainty with verified_incremental', () => {
    const detail = reconstructCampaign(
      campaign([
        initial(),
        filing({ accession: 'A1', item4Blocks: ['The Reporting Persons sold shares.'] }),
        filing({ accession: 'A2', item4Blocks: [ADDITIVE, P] }),
      ]),
    );
    expect(lastTransition(detail)).toMatchObject({
      classificationBranch: 'additive_supplement',
      uncertaintyStateBefore: 'uncertain_amendment_target',
      uncertaintyStateAfter: 'uncertain_amendment_target',
    });
    expect(byText(detail.historyParagraphs, P).state).toBe('verified_incremental');
  });

  it('branch 4: indeterminate fails closed and demotes active paragraphs', () => {
    const detail = reconstructCampaign(
      campaign([initial(), filing({ accession: 'A1', item4Blocks: ['The Reporting Persons sold shares.'] })]),
    );
    const t = lastTransition(detail);
    expect(t.classificationBranch).toBe('indeterminate');
    expect(t.uncertaintyStateAfter).toBe('uncertain_amendment_target');
    expect(t.extractionScopeAfter).toBe('incremental_amendment_only');
    expect(byText(detail.historyParagraphs, Q)).toMatchObject({ state: 'uncertain_current_state', supersededByAccession: null });
    expect(texts(detail.currentActiveEvidence)).toEqual(['The Reporting Persons sold shares.']);
  });
});

// ---------------------------------------------------------------------------
// Pre-XML legacy bootstrap
// ---------------------------------------------------------------------------

describe('pre-XML legacy bootstrap', () => {
  it('a first 13D/A that only supplements starts incremental-only with the legacy badge', () => {
    const detail = reconstructCampaign(campaign([filing({ accession: 'A3', amendmentNo: 3, item4Blocks: [ADDITIVE, P] })]));
    expect(detail.campaign).toMatchObject({
      preXmlLegacyBase: true,
      uncertaintyState: 'uncertain_amendment_target',
      extractionScope: 'incremental_amendment_only',
    });
    expect(detail.transitions[0]!.uncertaintyStateBefore).toBe('uncertain_amendment_target');
    expect(detail.transitions[0]!.classificationReason).toContain(PRE_XML_LEGACY_BADGE);
    expect(PRE_XML_LEGACY_BADGE).toBe('Pre-XML Legacy Base — Incremental Only');
    expect(detail.currentActiveEvidence.every((p) => p.state === 'verified_incremental')).toBe(true);
    expect(texts(detail.currentActiveEvidence)).toEqual([ADDITIVE, P]);
  });

  it('a first 13D/A full restatement bootstraps certain', () => {
    const detail = reconstructCampaign(campaign([filing({ accession: 'A3', amendmentNo: 3, item4Blocks: [FULL, P] })]));
    expect(detail.campaign).toMatchObject({
      preXmlLegacyBase: false,
      uncertaintyState: 'certain',
      extractionScope: 'full_current_state',
    });
    expect(detail.currentActiveEvidence.every((p) => p.state === 'active')).toBe(true);
  });

  it('a later full restatement clears the legacy flag', () => {
    const detail = reconstructCampaign(
      campaign([
        filing({ accession: 'A3', amendmentNo: 3, item4Blocks: [ADDITIVE, P] }),
        filing({ accession: 'A4', amendmentNo: 4, item4Blocks: [FULL, Q] }),
      ]),
    );
    expect(detail.campaign.preXmlLegacyBase).toBe(false);
    expect(detail.campaign.uncertaintyState).toBe('certain');
  });
});

// ---------------------------------------------------------------------------
// Mandatory chain: F0 -> A1(unresolved) -> A2(add P) -> A3(replace Q) -> A4(full restatement)
// ---------------------------------------------------------------------------

describe('F0 -> A1 -> A2 -> A3 -> A4 chain', () => {
  const A1_TEXT = UNRESOLVED_PARTIAL;
  const A1_NEW = 'The Reporting Persons now intend to seek a meeting with management.';
  const A3_TEXT = `Item 4 is hereby amended so that the paragraph that reads "${Q}" is deleted and replaced with the following:`;
  const A3_NEW = 'The Reporting Persons have withdrawn their request for a strategic review.';
  const A4_NEW = 'The Reporting Persons have entered into a cooperation agreement with the Issuer.';

  const F0 = filing({ accession: 'F0', amendmentNo: 0, item4Blocks: [Q, R], edgarAcceptanceTime: '2025-01-06T09:00:00-05:00' });
  const A1 = filing({ accession: 'A1', amendmentNo: 1, item4Blocks: [A1_TEXT, A1_NEW], edgarAcceptanceTime: '2025-02-06T09:00:00-05:00' });
  const A2 = filing({ accession: 'A2', amendmentNo: 2, item4Blocks: [ADDITIVE, P], edgarAcceptanceTime: '2025-03-06T09:00:00-05:00' });
  const A3 = filing({ accession: 'A3', amendmentNo: 3, item4Blocks: [A3_TEXT, A3_NEW], edgarAcceptanceTime: '2025-04-06T09:00:00-04:00' });
  const A4 = filing({ accession: 'A4', amendmentNo: 4, item4Blocks: [FULL, A4_NEW], edgarAcceptanceTime: '2025-05-06T09:00:00-04:00' });
  const run = (...filings: ReconstructFilingInput[]) => reconstructCampaign(campaign(filings));

  it('F0 is certain with Q and R active', () => {
    const d = run(F0);
    expect(d.campaign.uncertaintyState).toBe('certain');
    expect(byText(d.historyParagraphs, Q).state).toBe('active');
    expect(byText(d.historyParagraphs, R).state).toBe('active');
  });

  it('A1 unresolved demotes Q and R without superseding them', () => {
    const d = run(F0, A1);
    expect(d.campaign.uncertaintyState).toBe('uncertain_amendment_target');
    expect(lastTransition(d)).toMatchObject({ classificationBranch: 'partial_restatement', resolvedTargetParagraphId: null });
    for (const text of [Q, R]) {
      expect(byText(d.historyParagraphs, text)).toMatchObject({ state: 'uncertain_current_state', supersededByAccession: null });
    }
    expect(texts(d.currentActiveEvidence)).toEqual([A1_TEXT, A1_NEW]);
  });

  it('A2 additive persists uncertainty; current evidence is A1 + P, not Q/R', () => {
    const d = run(F0, A1, A2);
    expect(d.campaign.uncertaintyState).toBe('uncertain_amendment_target');
    expect(byText(d.historyParagraphs, P).state).toBe('verified_incremental');
    expect(texts(d.currentActiveEvidence)).toEqual([A1_TEXT, A1_NEW, ADDITIVE, P]);
    expect(texts(d.currentActiveEvidence)).not.toContain(Q);
    expect(texts(d.currentActiveEvidence)).not.toContain(R);
  });

  it('A3 retires the verbatim-quoted Q while staying uncertain', () => {
    const d = run(F0, A1, A2, A3);
    const q = byText(d.historyParagraphs, Q);
    expect(lastTransition(d)).toMatchObject({
      classificationBranch: 'partial_restatement',
      resolvedTargetParagraphId: q.id,
      supersededParagraphIds: [q.id],
      uncertaintyStateAfter: 'uncertain_amendment_target',
    });
    expect(q).toMatchObject({ state: 'superseded', supersededByAccession: 'A3' });
    expect(byText(d.historyParagraphs, R).state).toBe('uncertain_current_state');
    expect(byText(d.historyParagraphs, A3_NEW).state).toBe('verified_incremental');
    expect(d.campaign.extractionScope).toBe('incremental_amendment_only');
  });

  it('A4 full restatement retires the rest, never rewrites Q, and restores certain', () => {
    const d = run(F0, A1, A2, A3, A4);
    const q = byText(d.historyParagraphs, Q);
    expect(q.supersededByAccession).toBe('A3');
    const t = lastTransition(d);
    expect(t.supersededParagraphIds).not.toContain(q.id);
    for (const text of [R, A1_TEXT, A1_NEW, ADDITIVE, P, A3_TEXT, A3_NEW]) {
      expect(byText(d.historyParagraphs, text)).toMatchObject({ state: 'superseded', supersededByAccession: 'A4' });
    }
    expect(t.supersededParagraphIds).toHaveLength(7);
    expect(d.campaign).toMatchObject({
      uncertaintyState: 'certain',
      extractionScope: 'full_current_state',
      preXmlLegacyBase: false,
      filingCount: 5,
      latestAmendmentNo: 4,
    });
    expect(texts(d.currentActiveEvidence)).toEqual([FULL, A4_NEW]);
    expect(d.historyParagraphs).toHaveLength(10);
  });

  it('sorts out-of-order input by acceptance time, then amendment number, then accession', () => {
    const shuffled = run(A4, A2, F0, A3, A1);
    expect(shuffled.filings.map((f) => f.accession)).toEqual(['F0', 'A1', 'A2', 'A3', 'A4']);
    expect(canonicalJson(shuffled)).toBe(canonicalJson(run(F0, A1, A2, A3, A4)));

    const tieTime = '2025-06-01T12:00:00Z';
    const tied = run(
      filing({ accession: 'T3', amendmentNo: 2, item4Blocks: [ADDITIVE, 'three'], edgarAcceptanceTime: tieTime }),
      filing({ accession: 'T2', amendmentNo: 2, item4Blocks: [ADDITIVE, 'two'], edgarAcceptanceTime: tieTime }),
      filing({ accession: 'T1', amendmentNo: 1, item4Blocks: [ADDITIVE, 'one'], edgarAcceptanceTime: tieTime }),
      filing({ accession: 'T0', amendmentNo: 0, item4Blocks: ['zero'], edgarAcceptanceTime: '2025-06-01T08:00:00-04:00' }),
    );
    // 08:00-04:00 is 12:00Z: same instant, so amendmentNo, then accession, breaks the tie.
    expect(tied.filings.map((f) => f.accession)).toEqual(['T0', 'T1', 'T2', 'T3']);
  });
});

// ---------------------------------------------------------------------------
// Exhibits, digest and cache key
// ---------------------------------------------------------------------------

describe('exhibit scoping and digests', () => {
  const accession = '0000000001-25-000001';
  const withExhibits = () =>
    filing({
      accession,
      amendmentNo: 0,
      item4Blocks: [Q],
      exhibits: [exhibit(accession, '1', 'local_clean'), exhibit(accession, '2', 'unresolved_scanned_page')],
      exhibitBlocks: [
        block(accession, '1', 1, 'Second clean block of the letter.', 'local_complex_layout_fallback'),
        block(accession, '1', 0, 'First clean block of the letter.', 'local_clean'),
        block(accession, '2', 0, 'scanned garbage', 'unresolved_scanned_page'),
        block(accession, '2', 1, 'image only', 'unresolved_image_only_exhibit'),
        block(accession, '2', 2, 'withheld', 'withheld_exhibit_too_large'),
        block(accession, '2', 3, 'rejected', 'rejected_cloud_4xx'),
      ],
    });

  it('excludes unresolved, withheld and rejected blocks from history and current evidence', () => {
    const d = reconstructCampaign(campaign([withExhibits()]));
    expect(texts(d.currentActiveEvidence)).toEqual([
      Q,
      'First clean block of the letter.',
      'Second clean block of the letter.',
    ]);
    expect(texts(d.historyParagraphs)).toEqual(texts(d.currentActiveEvidence));
    expect(d.currentActiveEvidence[1]).toMatchObject({ sourceKind: 'exhibit_pdf', exhibitSeq: '1' });
    expect(d.campaign.exhibitCount).toBe(2);
    expect(d.campaign.exhibitWarnings).toEqual([
      'local_complex_layout_fallback',
      'unresolved_scanned_page',
      'unresolved_image_only_exhibit',
      'withheld_exhibit_too_large',
      'rejected_cloud_4xx',
    ]);
  });

  it('digests the in-scope exhibit paragraphs as canonical (id, sha256) JSON', () => {
    const d = reconstructCampaign(campaign([withExhibits()]));
    const expected = sha256Buffer(
      new TextEncoder().encode(
        canonicalJson(
          d.historyParagraphs.filter((p) => p.sourceKind !== 'item4').map((p) => ({ id: p.id, sha256: p.textSha256 })),
        ),
      ),
    );
    expect(d.resolvedExhibitsDigest).toBe(expected);
    const none = reconstructCampaign(campaign([initial()]));
    expect(none.resolvedExhibitsDigest).toBe(sha256Buffer(new TextEncoder().encode('[]')));
  });

  it('derives a deterministic extraction cache key that tracks the AI profile', () => {
    const input = campaign([withExhibits()]);
    const a = reconstructCampaignAndCacheKey(input, 'profile-a');
    expect(a.detail).toEqual(reconstructCampaign(input));
    expect(a.extractionCacheKey).toMatch(/^[0-9a-f]{64}$/);
    expect(reconstructCampaignAndCacheKey(input, 'profile-a').extractionCacheKey).toBe(a.extractionCacheKey);
    expect(reconstructCampaignAndCacheKey(input, 'profile-b').extractionCacheKey).not.toBe(a.extractionCacheKey);
    expect(reconstructCampaignAndCacheKey(input, null).activeAiProfile).toBeNull();
    expect(CAMPAIGN_EXTRACTION_CACHE_KEY_VERSION).toBe('1');
  });

  it('gives every paragraph of the committed filings the id and the digest it had when they were stored', async () => {
    const stored: ReconstructFilingInput[] = [];
    const collect = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      if ('item4Blocks' in value) stored.push(value as ReconstructFilingInput);
      else Object.values(value).forEach(collect);
    };
    for (const name of ['phase1-campaigns', 'eval-13d']) collect(JSON.parse(await readFile(new URL(`../../fixtures/${name}.json`, import.meta.url), 'utf8')));
    for (const name of ['p', 'a', 'b'] as const) for (const text of fixtureFiles(name).values()) collect(JSON.parse(text));
    expect(stored).toHaveLength(32);
    // Every stored block, of HTML and PDF exhibits, fits its filing.
    expect(new Set(stored.flatMap(({ exhibits }) => exhibits.filter(({ blockCount }) => blockCount > 0).map(({ kind }) => kind)))).toEqual(new Set(['html', 'pdf']));
    expect(stored.filter((each) => !exhibitsBelong(each))).toEqual([]);
    for (const each of stored) {
      expect(reconstructCampaign(campaign([each])).historyParagraphs.map(({ id, textSha256 }) => [id, textSha256])).toEqual([
        ...each.item4Blocks.map((text, i) => [`${each.accession}:item4:${i}`, sha256String(text)]), ...each.exhibitBlocks.map(({ id, sha256 }) => [id, sha256]),
      ]);
    }
  });

  it('rejects an empty campaign', () => {
    expect(() => reconstructCampaign(campaign([]))).toThrow(/no filings/);
  });

  it('routes unit-scoped "in its entirety" restatements through partial_restatement, never full_restatement (S1)', () => {
    const a1 = filing({
      accession: 'A1',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 1,
      edgarAcceptanceTime: '2025-02-01T12:00:00Z',
      item4Blocks: ['The second paragraph of Item 4 of the Schedule 13D is hereby amended and restated in its entirety to read as follows:', 'Updated second paragraph only.'],
    });
    const d1 = reconstructCampaign(campaign([initial(), a1]));
    expect(d1.transitions[1]!.classificationBranch).toBe('partial_restatement');
    expect(d1.transitions[1]!.resolvedTargetParagraphId).toBe('0000000001-25-000001:item4:1');
    expect(d1.campaign.uncertaintyState).toBe('certain');
    expect(texts(d1.currentActiveEvidence)).toEqual([
      Q,
      'Except as set forth herein, no plans or proposals.',
      'The second paragraph of Item 4 of the Schedule 13D is hereby amended and restated in its entirety to read as follows:',
      'Updated second paragraph only.',
    ]);

    const aUnresolved = filing({
      accession: 'A1',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 1,
      edgarAcceptanceTime: '2025-02-01T12:00:00Z',
      item4Text: 'The last sentence of Item 4 of the Schedule 13D is hereby amended and restated in its entirety.',
      item4Blocks: ['Updated last sentence.'],
    });
    const d2 = reconstructCampaign(campaign([initial(), aUnresolved]));
    expect(d2.transitions[1]!.classificationBranch).toBe('partial_restatement');
    expect(d2.transitions[1]!.resolvedTargetParagraphId).toBeNull();
    expect(d2.campaign.uncertaintyState).toBe('uncertain_amendment_target');

    for (const phrase of [
      'Paragraph 2 of Item 4 is hereby amended and restated in its entirety to read as follows:',
      'Subparagraph (b) of Item 4 is hereby amended and restated in its entirety.',
      'The table in Item 4 is hereby amended and restated in its entirety.',
      'The second paragraph under Item 4 is hereby amended and restated in its entirety.',
    ]) {
      const aScoped = filing({
        accession: 'A1',
        formType: 'SCHEDULE 13D/A',
        amendmentNo: 1,
        edgarAcceptanceTime: '2025-02-01T12:00:00Z',
        item4Text: phrase,
        item4Blocks: ['Scoped replacement text.'],
      });
      const dScoped = reconstructCampaign(campaign([initial(), aScoped]));
      expect(dScoped.transitions[1]!.classificationBranch).toBe('partial_restatement');
      expect(dScoped.campaign.uncertaintyState).toBe('uncertain_amendment_target');
    }
  });

  it('demotes prior verified_incremental paragraphs when a subsequent unresolved or indeterminate amendment arrives (S2)', () => {
    const a1 = filing({
      accession: 'A1',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 1,
      edgarAcceptanceTime: '2025-02-01T12:00:00Z',
      item4Blocks: ['Item 4 is hereby amended and supplemented by adding the following:', P],
    });
    const a2 = filing({
      accession: 'A2',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 2,
      edgarAcceptanceTime: '2025-02-15T12:00:00Z',
      item4Blocks: ['Item 4 is hereby amended and restated in part to reflect board negotiations.', 'Board negotiations update.'],
    });
    const d = reconstructCampaign(campaign([a1, a2]));
    expect(d.historyParagraphs.find((p) => p.text === P)!.state).toBe('uncertain_current_state');
    expect(texts(d.currentActiveEvidence)).toEqual(['Item 4 is hereby amended and restated in part to reflect board negotiations.', 'Board negotiations update.']);
  });

  it('disables ordinal target resolution after a prior partial restatement until a full restatement resets the baseline (S3)', () => {
    const a1 = filing({
      accession: 'A1',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 1,
      edgarAcceptanceTime: '2025-02-01T12:00:00Z',
      item4Text: 'The first paragraph of Item 4 is hereby deleted and replaced with the following:',
      item4Blocks: ['Replacement for first paragraph.'],
    });
    const a2 = filing({
      accession: 'A2',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 2,
      edgarAcceptanceTime: '2025-02-10T12:00:00Z',
      item4Text: 'The second paragraph of Item 4 is hereby deleted and replaced with the following:',
      item4Blocks: ['Second replacement.'],
    });
    const d = reconstructCampaign(campaign([initial(), a1, a2]));
    expect(d.transitions[1]!.resolvedTargetParagraphId).toBe('0000000001-25-000001:item4:0');
    expect(d.transitions[2]!.resolvedTargetParagraphId).toBeNull();
    expect(d.campaign.uncertaintyState).toBe('uncertain_amendment_target');
  });

  it('limits quoted target matching to item4 paragraphs (S9) and derives has13gSwitch from previouslyFiledFlag (S10)', () => {
    const f0 = filing({
      accession: 'F0',
      amendmentNo: 0,
      previouslyFiledFlag: true,
      item4Blocks: [Q, R],
      exhibits: [exhibit('F0', '1', 'local_clean')],
      exhibitBlocks: [block('F0', '1', 0, Q, 'local_clean')],
    });
    const a1 = filing({
      accession: 'A1',
      formType: 'SCHEDULE 13D/A',
      amendmentNo: 1,
      edgarAcceptanceTime: '2025-02-01T12:00:00Z',
      item4Text: `Item 4 is hereby amended so that "${Q}" is deleted and replaced with the following:`,
      item4Blocks: ['Replaced Q cleanly despite matching exhibit quote.'],
    });
    const d = reconstructCampaign(campaign([f0, a1]));
    expect(d.campaign.has13gSwitch).toBe(true);
    expect(d.transitions[1]!.resolvedTargetParagraphId).toBe('F0:item4:0');
    expect(d.campaign.uncertaintyState).toBe('certain');
  });
});

describe('the order of filings from one day', () => {
  const DAY = '2025-02-03';
  const at = (time: string | null, filingDate = DAY) => ({ filingDate, edgarAcceptanceTime: time === null ? `${filingDate}T00:00:00Z` : `${filingDate}T${time}-05:00` });
  const initial = (time: string | null, accession = 'I0', filingDate = DAY) => filing({ accession, amendmentNo: 0, item4Blocks: [Q], ...at(time, filingDate) });
  const amendment = (no: number, time: string | null, accession = `A${no}`, filingDate = DAY) =>
    filing({ accession, amendmentNo: no, formType: 'SCHEDULE 13D/A', item4Blocks: [FULL, `${accession} text`], ...at(time, filingDate) });
  const EARLIER = [initial('09:00:00', 'E0', '2025-01-02'), amendment(4, '09:00:00', 'E4', '2025-01-03')];
  const order = (filings: ReconstructFilingInput[]) => {
    const { campaign: { uncertaintyState }, filings: ordered, currentActiveEvidence } = reconstructCampaign(campaign(filings));
    return { state: uncertaintyState, order: ordered.map(({ accession }) => accession), evidence: [...new Set(currentActiveEvidence.map(({ filingAccession }) => filingAccession))] };
  };

  it.each<[string, ReconstructFilingInput[], string[]]>([
    ['an amendment without a time comes after its original', [initial('16:31:00'), amendment(1, null)], ['I0', 'A1']],
    ['so does one without a time or a number', [initial(null), amendment(0, null)], ['I0', 'A0']],
    ['numbers decide while a time is missing', [initial(null), amendment(1, '10:00:00'), amendment(2, null)], ['I0', 'A1', 'A2']],
    ['exact times decide between equal numbers', [initial(null), amendment(1, '11:00:00', 'B'), amendment(1, '10:00:00', 'C')], ['I0', 'C', 'B']],
    ['an amendment in the morning and a new initial in the afternoon', [...EARLIER, amendment(5, '09:00:00'), initial('16:00:00')], ['E0', 'E4', 'A5', 'I0']],
    ['a new initial settles what came before it that day', [...EARLIER, amendment(5, '09:00:00', 'B'), amendment(5, '09:00:00', 'C'), initial('16:00:00')], ['E0', 'E4', 'B', 'C', 'I0']],
    ['exact times count before numbers that contradict them', [initial(null), amendment(2, '10:00:00'), amendment(1, '11:00:00')], ['I0', 'A2', 'A1']],
    ['a number and then a time', [initial(null), amendment(2, null), amendment(3, '10:00:00'), amendment(0, '11:00:00')], ['I0', 'A2', 'A3', 'A0']],
    ['a later initial and its amendment, both timed', [...EARLIER, initial('10:00:00'), amendment(1, '11:00:00')], ['E0', 'E4', 'I0', 'A1']],
  ])('is proven: %s', (_, filings, expected) => {
    for (const given of [filings, [...filings].reverse()]) {
      expect(order(given)).toEqual({ state: 'certain', order: expected, evidence: [expected.at(-1)] });
    }
  });

  it.each<[string, ReconstructFilingInput[]]>([
    ['exact times contradict the numbers', [initial('16:31:00'), amendment(1, '10:00:00')]],
    ['they do so around one without a time', [initial(null), amendment(1, '12:00:00'), amendment(2, null), amendment(3, '11:00:00')]],
    ['two amendments share a number and one has no time', [initial(null), amendment(1, '10:00:00', 'B'), amendment(1, null, 'C')]],
    ['one of two amendments has neither a number nor a time', [initial(null), amendment(0, null), amendment(2, null)]],
    ['two initials have no time', [initial(null, 'I1'), initial(null, 'I2')]],
    ['a new initial and an amendment that may still belong to the old one', [...EARLIER, initial('10:00:00'), amendment(5, null)]],
    ['two initials on the first day, and an amendment without a time', [initial('09:00:00', 'I1'), initial('16:00:00', 'I2'), amendment(1, null)]],
    ['two initials on the first day, and an amendment at the time of the second', [initial('09:00:00', 'I1'), initial('16:00:00', 'I2'), amendment(1, '16:00:00')]],
    ['a new initial and an amendment with the same exact time', [...EARLIER, initial('10:00:00'), amendment(1, '10:00:00')]],
    ['a time runs backwards against the filing dates', [initial('09:00:00', 'E0', '2025-01-02'), { ...amendment(1, null), edgarAcceptanceTime: '2025-01-01T09:00:00-05:00' }]],
  ])('is not proven, so nothing from that day is current: %s', (_, filings) => {
    const result = order(filings);
    expect(result).toMatchObject({ state: 'uncertain_amendment_target', evidence: [] });
    expect(order([...filings].reverse())).toEqual(result);
    const { filings: rows } = reconstructCampaign(campaign(filings));
    expect(rows.at(-1)!.classificationReason).toMatch(/order .* not proven/);
    // A later full restatement settles it.
    expect(order([...filings, amendment(9, '09:00:00', 'L9', '2025-03-03')])).toMatchObject({ state: 'certain', evidence: ['L9'] });
  });

  it('withholds what is current when two copies of a filing give different ones, and says which filing to read again', () => {
    const [before, after] = ['2025-02-04', '2025-02-06'].map((filingDate) => amendment(2, '09:00:00', 'X', filingDate));
    const rest = [initial('09:00:00'), amendment(1, '09:00:00', 'A1', '2025-02-05')];
    const given = (...later: ReconstructFilingInput[]) => {
      const readings = [before!, after!].map((copy) => [...rest, copy, ...later]);
      const { filings, campaign: { uncertaintyState }, currentActiveEvidence } = reconstructCampaign({ ...campaign(readings[0]!), copies: { readings, disputed: ['X'], complete: true } });
      return { state: uncertaintyState, evidence: [...new Set(currentActiveEvidence.map(({ filingAccession }) => filingAccession))], named: filings.filter(({ classificationReason }) => /Copies of filing X disagree/.test(classificationReason)).map(({ accession }) => accession) };
    };
    expect(given()).toEqual({ state: 'uncertain_amendment_target', evidence: [], named: ['X', 'A1'] });
    // Both copies come before a later restatement, so it holds.
    expect(given(amendment(3, '09:00:00', 'A3', '2025-02-07'))).toEqual({ state: 'certain', evidence: ['A3'], named: ['X'] });
  });

  /**
   * Every set of up to four filings over two days: initials, and amendments without a number or numbered 1 or 2, each with no time or
   * one of two. Two readings of the amendments, because a restatement and a supplement leave different text current.
   */
  it.each([['restatements', FULL], ['supplements', 'Item 4 is hereby amended and supplemented by adding the following:']])(
    'is certain when dates and exact times prove the order, and never while the known facts allow one that ends differently (%s)', (_, wording) => {
    interface Shape { day: number; no: number | null; time: number | null }
    const shapes: Shape[] = [0, 1].flatMap((day) => [null, 0, 1, 2].flatMap((no) => [null, 9, 10].map((time) => ({ day, no, time }))));
    const make = ({ no }: Shape, i: number, filingDate: string, time: number | null): ReconstructFilingInput => filing({
      accession: `F${i}`, formType: no === null ? 'SCHEDULE 13D' : 'SCHEDULE 13D/A', amendmentNo: no ?? 0, item4Text: no === null ? Q : wording,
      item4Blocks: [`F${i} text`], filingDate, edgarAcceptanceTime: time === null ? `${filingDate}T00:00:00Z` : `${filingDate}T${String(time).padStart(2, '0')}:00:00-05:00`,
    });
    const outcome = (filings: ReconstructFilingInput[]) => {
      const { campaign: { uncertaintyState }, filings: ordered, currentActiveEvidence } = reconstructCampaign(campaign(filings));
      return { certain: uncertaintyState === 'certain', latest: ordered.map(({ accession }) => accession).join(), shown: `${ordered.at(-1)!.accession}: ${currentActiveEvidence.map(({ filingAccession }) => filingAccession).sort().join()}` };
    };
    const permutations = (n: number): number[][] => (n === 0 ? [[]] : permutations(n - 1).flatMap((rest) => Array.from({ length: n }, (__, at) => rest.toSpliced(at, 0, n - 1))));
    const orders = [0, 1, 2, 3, 4].map(permutations);
    /** What the replay shows when the order is given: each filing on a day of its own. */
    const replayed = new Map<string, ReturnType<typeof outcome>>();
    const replay = (set: Shape[], sequence: number[]) => {
      const key = sequence.map((i) => `${i}${set[i]!.no === null ? 'I' : 'A'}`).join();
      if (!replayed.has(key)) replayed.set(key, outcome(sequence.map((i, at) => make(set[i]!, i, `2025-03-0${at + 1}`, null))));
      return replayed.get(key)!;
    };
    const allowed = (set: Shape[], sequence: number[], numbers: boolean, origin: boolean) => {
      const row = sequence.map((i) => set[i]!);
      // Nothing came before the first day, so an amendment from that day follows an initial from it.
      if (origin && row[0]!.no !== null && set.some(({ day, no }) => day === row[0]!.day && no === null)) return false;
      let last = 0;
      return row.every((next, i) => {
        // A number only orders the amendments of one initial.
        if (next.no === null) last = 0;
        else if (numbers && next.no > 0 && next.no < last) return false;
        else last = next.no || last;
        return row.slice(0, i).every((before) => before.day !== next.day || before.time === null || next.time === null || before.time <= next.time);
      });
    };
    const byDate = (set: Shape[], sequence: number[]) => sequence.every((i, at) => at === 0 || set[sequence[at - 1]!]!.day <= set[i]!.day);
    const wrong: string[] = [];
    let [sets, certain, settled] = [0, 0, 0];
    const visit = (set: Shape[], from: number) => {
      if (set.length > 0) {
        sets++;
        const { certain: claimed, shown, latest } = outcome(set.map((shape, i) => make(shape, i, `2025-02-0${shape.day + 3}`, shape.time)));
        const dated = orders[set.length]!.filter((sequence) => byDate(set, sequence));
        // Facts that no order satisfies prove nothing: the numbers, what the first day says, or both. Dates and exact times stay.
        const facts = [[true, true], [false, true], [true, false], [false, false]].map(([numbers, origin]) => dated.filter((sequence) => allowed(set, sequence, numbers!, origin!)));
        const possible = facts.find(({ length }) => length > 0)!;
        const ends = new Set(possible.map((sequence) => replay(set, sequence).shown));
        if (claimed) {
          certain++;
          if (ends.size > 1 || !ends.has(shown)) wrong.push(`${JSON.stringify(set)} shows ${shown}, could be ${[...ends].join(' | ')}`);
        }
        // What dates and exact times prove is certain, whatever the numbers say, unless it contradicts what the first day says.
        if (facts[1]!.length === 1) {
          settled++;
          const only = replay(set, facts[1]![0]!);
          if (claimed !== only.certain || shown !== only.shown || latest !== only.latest) wrong.push(`${JSON.stringify(set)} is ${only.latest} and ${only.certain}, but shows ${latest} and ${claimed}`);
        }
      }
      if (set.length < 4) for (let i = from; i < shapes.length; i++) visit([...set, shapes[i]!], i);
    };
    visit([], 0);
    expect({ wrong: wrong.length, first: wrong.slice(0, 5) }).toEqual({ wrong: 0, first: [] });
    // Neither check is empty.
    expect([sets, certain > 1000, settled > 1000]).toEqual([20474, true, true]);
  });
});
