import { describe, expect, it } from 'vitest';
import { form4PriceTrades } from '../../../src/ingest/13f/form4-price-anchors.ts';
import { buildForm4Clusters } from '../../../src/ingest/form4/clusters.ts';
import {
  classifyAmendmentWording,
  ownerSetKey,
  reconcileForm4Amendments,
  type ReconcileResult,
} from '../../../src/ingest/form4/reconciler.ts';
import { Form4ReconciliationRecordSchema, type Form4FilingInput } from '../../../src/shared/contracts.ts';
import { CEO, CFO, makeFiling, type FilingSpec, type LineSpec } from './helpers.ts';

const ORIGINAL_ACC = '0001910001-26-000100';
const AMEND_ACC = '0001910001-26-000200';

function original(lines: LineSpec[], overrides: Partial<FilingSpec> = {}): Form4FilingInput {
  return makeFiling({ accession: ORIGINAL_ACC, filingDate: '2026-11-13', owners: [CEO], lines, ...overrides });
}

function amendment(lines: LineSpec[], footnotes: Array<{ id: string; text: string }>, overrides: Partial<FilingSpec> = {}) {
  return makeFiling({
    accession: AMEND_ACC,
    formType: '4/A',
    filingDate: '2026-11-16',
    dateOfOrigSub: '2026-11-13',
    owners: [CEO],
    lines,
    footnotes,
    ...overrides,
  });
}

const CORRECT_NOTE = { id: 'F1', text: 'This amendment corrects the share count originally reported.' };
const ADD_NOTE = { id: 'F2', text: 'This purchase was inadvertently omitted from the original Form 4.' };

it('keeps sales in pricing, preserves titles and omits superseded or ambiguous sale lines', () => {
  const purchase = { date: '2026-11-12', shares: 2500, price: 51, title: 'Common Stock' };
  const sale = { ...purchase, code: 'S', title: 'Class A Common Stock' };
  const base = original([purchase, sale]);
  const correct = amendment([{ ...sale, price: 53, fn: ['F1'] }], [CORRECT_NOTE]);
  const ambiguous = amendment([{ ...sale, price: 99 }], [], { accession: '0001910001-26-000300', filingDate: '2026-11-17' });
  expect(form4PriceTrades([ambiguous, correct, base])).toEqual([
    expect.objectContaining({ tradeId: `${AMEND_ACC}:ND:1`, transCode: 'S', pricePerShare: 53, securityTitle: sale.title }),
    expect.objectContaining({ tradeId: `${ORIGINAL_ACC}:ND:1`, transCode: 'P', pricePerShare: 51, securityTitle: purchase.title }),
  ]);
  expect(buildForm4Clusters([base, correct, ambiguous]).trades.map((row) => row.transCode)).toEqual(['P']);
});

describe('classifyAmendmentWording', () => {
  it.each([
    ['Inadvertently omitted from the original report.', 'add'],
    ['Previously unreported purchase.', 'add'],
    ['This amendment adds a purchase.', 'add'],
    ['Late-reported transaction.', 'add'],
    ['Amends and restates line 1.', 'correct'],
    ['The price was erroneously reported as $10.', 'correct'],
    ['Revised from 1,000 shares.', 'correct'],
    ['Reported in lieu of the prior line.', 'correct'],
    ['Corrects the date; the purchase was inadvertently omitted.', 'conflict'],
    ['Shares purchased through Example Brokerage LLC.', 'none'],
  ] as const)('%s → %s', (text, expected) => {
    expect(classifyAmendmentWording(text)).toBe(expected);
  });
  it('treats missing evidence as none', () => expect(classifyAmendmentWording(null)).toBe('none'));
});

describe('reconcileForm4Amendments: linking', () => {
  const base = original([{ date: '2026-11-12', shares: 1500, price: 51 }]);

  it('links via dateOfOrigSub + (issuerCik, exact owner CIK set) and supersedes the corrected line', () => {
    const amend = amendment([{ date: '2026-11-12', shares: 2000, price: 51, fn: ['F1'] }], [CORRECT_NOTE]);
    const result = reconcileForm4Amendments([amend, base]);
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:1`)).toEqual({
      action: 'initial',
      targetLineId: null,
      note: null,
      supersededByAccession: AMEND_ACC,
    });
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)).toMatchObject({ action: 'correct', targetLineId: `${ORIGINAL_ACC}:ND:1` });
    expect(result.records).toHaveLength(1);
    const record = result.records[0]!;
    expect(Form4ReconciliationRecordSchema.safeParse(record).success).toBe(true);
    expect(record).toMatchObject({
      id: `${AMEND_ACC}:ND:1:correct`,
      amendmentAccession: AMEND_ACC,
      originalAccession: ORIGINAL_ACC,
      issuerCik: '0001900001',
      dateOfOrigSub: '2026-11-13',
      ownerSetKey: CEO.cik,
      action: 'correct',
      targetLineId: `${ORIGINAL_ACC}:ND:1`,
      evidenceText: `F1: ${CORRECT_NOTE.text}`,
    });
  });

  it.each([
    ['a different owner set', { owners: [CEO, CFO] }],
    ['a different issuer', { issuerCik: '0001900099' }],
    ['a dateOfOrigSub that matches no original', { dateOfOrigSub: '2026-11-14' }],
    ['a null dateOfOrigSub', { dateOfOrigSub: null }],
  ] as const)('fails closed for a correction with %s', (_label, overrides) => {
    const amend = amendment([{ date: '2026-11-12', shares: 2000, price: 51, fn: ['F1'] }], [CORRECT_NOTE], overrides as Partial<FilingSpec>);
    const result = reconcileForm4Amendments([base, amend]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:1`)?.supersededByAccession).toBeNull();
  });

  it.each([false, true])('applies no correction across two originals of one day, however well its lines match (reverse=%s)', (reverse) => {
    const first = { date: '2026-11-11', shares: 500, price: 51 };
    const second = { date: '2026-11-12', shares: 700, price: 51 };
    const other = original([second], { accession: '0001910001-26-000101' });
    const correction = amendment([
      { ...second, shares: 800, fn: ['F1'] },
      { ...first, shares: 600, fn: ['F1'] },
      { date: '2026-11-10', shares: 400, price: 51, fn: ['F2'] },
    ], [CORRECT_NOTE, ADD_NOTE]);
    const next = amendment([
      { ...second, shares: 900, fn: ['F1'] },
      { date: '2026-11-10', shares: 450, price: 51, fn: ['F1'] },
    ], [CORRECT_NOTE], { accession: '0001910001-26-000300', filingDate: '2026-11-17' });
    const filings = [original([first]), other, correction, next];
    const { records, lines } = reconcileForm4Amendments(reverse ? filings.reverse() : filings);
    // The amendments name a date that both have, so the owner may have meant either.
    expect(records.map((r) => [r.action, r.targetLineId, r.originalAccession])).toEqual(Array(5).fill(['withheld_ambiguous_amendment', null, null]));
    expect([...lines.values()].map(({ action, supersededByAccession }) => [action, supersededByAccession])).toEqual(Array(7).fill(['withheld_ambiguous_amendment', null]));
  });

  it.each(['acceptance_datetime', 'filing_date'] as const)('applies an original known only by its date before an amendment from the same day (%s)', (timestampPrecision) => {
    const endOfDay = '2026-11-13T23:59:59.000Z';
    // The later accession, so neither the time nor the accession puts the original first.
    const late = original([{ date: '2026-11-12', shares: 1500, price: 51 }], { accession: '0001910001-26-000300' });
    const dateOnly: Form4FilingInput = { ...late, timestampPrecision: 'filing_date', edgarAcceptanceTime: endOfDay };
    const sameDay = amendment([{ date: '2026-11-12', shares: 2000, price: 51, fn: ['F1'] }], [CORRECT_NOTE], { filingDate: '2026-11-13' });
    const amend: Form4FilingInput = { ...sameDay, timestampPrecision, ...(timestampPrecision === 'filing_date' && { edgarAcceptanceTime: endOfDay }) };
    for (const filings of [[dateOnly, amend], [amend, dateOnly]]) {
      const { lines } = reconcileForm4Amendments(filings);
      expect(lines.get(`${AMEND_ACC}:ND:1`)).toMatchObject({ action: 'correct', targetLineId: '0001910001-26-000300:ND:1' });
      expect(lines.get('0001910001-26-000300:ND:1')).toMatchObject({ supersededByAccession: AMEND_ACC });
    }
  });

  it('counts no line of a filing whose amendments have no proven order', () => {
    const line = { date: '2026-11-12', price: 51, fn: ['F1'] };
    const first = original([{ date: '2026-11-12', shares: 1500, price: 51 }]);
    const [fix, later] = ['0001910001-26-000200', '0001910001-26-000300'].map((accession, i): Form4FilingInput => ({
      ...amendment([{ ...line, shares: 1600 + i * 100 }], [CORRECT_NOTE], { accession, filingDate: '2026-11-16' }),
      timestampPrecision: 'filing_date', edgarAcceptanceTime: '2026-11-16T23:59:59.000Z',
    })) as [Form4FilingInput, Form4FilingInput];
    const elsewhere = original([{ date: '2026-11-16', shares: 100, price: 51 }], { accession: '0001910001-26-000400', filingDate: '2026-11-17' });
    for (const filings of [[first, fix, later, elsewhere], [elsewhere, later, fix, first]]) {
      const { lines, records } = reconcileForm4Amendments(filings);
      for (const { accession } of [first, fix, later]) {
        expect(lines.get(`${accession}:ND:1`)).toMatchObject({ action: 'withheld_ambiguous_amendment', supersededByAccession: null, note: expect.stringMatching(/order/) });
      }
      expect(lines.get(`${elsewhere.accession}:ND:1`)?.action).toBe('initial');
      expect(records.map(({ action, originalAccession, amendmentAccession }) => [action, originalAccession, amendmentAccession]))
        .toEqual([fix, later].map(({ accession }) => ['withheld_ambiguous_amendment', ORIGINAL_ACC, accession]));
    }
    // One of them alone, or two from different days, have a proven order.
    expect(reconcileForm4Amendments([first, later]).lines.get(`${later.accession}:ND:1`)?.action).toBe('correct');
    const nextDay = { ...later, filingDate: '2026-11-17', edgarAcceptanceTime: '2026-11-17T23:59:59.000Z' };
    expect(reconcileForm4Amendments([nextDay, fix, first]).lines.get(`${later.accession}:ND:1`)).toMatchObject({ action: 'correct', targetLineId: `${fix.accession}:ND:1` });
  });

  it('counts nothing that an amendment adds or corrects without exactly one original', () => {
    const add = amendment([{ date: '2026-11-10', shares: 400, price: 51, fn: ['F2'] }], [ADD_NOTE]);
    const second = original([{ date: '2026-11-11', shares: 700, price: 51 }], { accession: '0001910001-26-000101' });
    const counted = (...filings: Form4FilingInput[]) => [...reconcileForm4Amendments(filings).lines].flatMap(([id, { action }]) => (action === 'withheld_ambiguous_amendment' ? [] : [id]));
    expect(counted(add)).toEqual([]);
    expect(counted({ ...add, dateOfOrigSub: null }, base)).toEqual([`${ORIGINAL_ACC}:ND:1`]);
    expect(counted(base, second, add)).toEqual([]);
    expect(counted(base, second)).toHaveLength(2);
    expect(counted(base, add)).toHaveLength(2);
  });

  it('only attributes untargeted lines to a unique original', () => {
    const add = amendment([{ date: '2026-11-10', shares: 500, price: 51, fn: ['F2'] }], [ADD_NOTE]);
    expect(reconcileForm4Amendments([add, base]).records[0]?.originalAccession).toBe(ORIGINAL_ACC);
    expect(reconcileForm4Amendments([add]).records[0]?.originalAccession).toBeNull();
    const twin = original([{ date: '2026-11-12', shares: 1500, price: 51 }], { accession: '0001910001-26-000101' });
    const correction = amendment([{ date: '2026-11-12', shares: 1600, price: 51, fn: ['F1'] }], [CORRECT_NOTE]);
    expect(reconcileForm4Amendments([base, twin, correction]).records[0]).toMatchObject({
      action: 'withheld_ambiguous_amendment', originalAccession: null, targetLineId: null,
    });
  });

  it('keys owner sets by the sorted unique CIK list', () => {
    const joint = makeFiling({ accession: AMEND_ACC, filingDate: '2026-11-16', owners: [CFO, CEO, CFO], lines: [] });
    expect(ownerSetKey(joint)).toBe(`${CEO.cik},${CFO.cik}`);
  });
});

describe('reconcileForm4Amendments: zero economic-equality heuristic', () => {
  it('withholds an identical fill that only adds a broker footnote (no amend/add wording)', () => {
    const base = original([{ date: '2026-11-03', shares: 1000, price: 30 }]);
    const amend = amendment(
      [{ date: '2026-11-03', shares: 1000, price: 30, fn: ['F1'] }],
      [{ id: 'F1', text: "Shares were purchased through the reporting person's account at Example Brokerage LLC." }],
    );
    const result = reconcileForm4Amendments([base, amend]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)).toMatchObject({ action: 'withheld_ambiguous_amendment', targetLineId: null });
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:1`)?.supersededByAccession).toBeNull();
    expect(result.records[0]?.reason).toMatch(/economic equality is not evidence/);
  });

  it('withholds conflicting add + correct wording', () => {
    const base = original([{ date: '2026-11-12', shares: 1500, price: 51 }]);
    const amend = amendment([{ date: '2026-11-12', shares: 2000, price: 51, fn: ['F1', 'F2'] }], [CORRECT_NOTE, ADD_NOTE]);
    expect(reconcileForm4Amendments([base, amend]).lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');
  });

  it('uses remarks only when they bind to the line', () => {
    const base = original([
      { date: '2026-11-10', shares: 1000, price: 50 },
      { date: '2026-11-12', shares: 1500, price: 51 },
    ]);
    const remarks = 'This amendment corrects the shares originally reported for the 11/12/2026 purchase.';
    const singleLine = amendment([{ date: '2026-11-12', shares: 2000, price: 51 }], [], { remarks: 'Corrects the share count.' });
    expect(reconcileForm4Amendments([base, singleLine]).lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('correct');

    const multi = amendment(
      [
        { date: '2026-11-10', shares: 1000, price: 50 },
        { date: '2026-11-12', shares: 2000, price: 51 },
      ],
      [],
      { remarks },
    );
    const result = reconcileForm4Amendments([base, multi]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');
    expect(result.lines.get(`${AMEND_ACC}:ND:2`)).toMatchObject({ action: 'correct', targetLineId: `${ORIGINAL_ACC}:ND:2` });
  });
});

describe('reconcileForm4Amendments: Phase A cardinality and injectivity', () => {
  it('narrows by explicit evidence values, then by direct/indirect', () => {
    const base = original([
      { date: '2026-11-11', shares: 500, price: 52, di: 'D' },
      { date: '2026-11-11', shares: 700, price: 52, di: 'I', nature: 'By IRA' },
    ]);
    const byShares = amendment(
      [{ date: '2026-11-11', shares: 900, price: 52, fn: ['F1'], di: 'I' }],
      [{ id: 'F1', text: 'Corrects 700 shares originally reported to 900 shares.' }],
    );
    const sameOwnership = original(base.transactions.map((tx) => ({ date: tx.transDate, shares: tx.shares!, price: 52, di: 'I' })));
    expect(reconcileForm4Amendments([sameOwnership, byShares]).lines.get(`${AMEND_ACC}:ND:1`)?.targetLineId).toBe(`${ORIGINAL_ACC}:ND:2`);

    const byDirect = amendment([{ date: '2026-11-11', shares: 550, price: 52, fn: ['F1'], di: 'D' }], [CORRECT_NOTE]);
    expect(reconcileForm4Amendments([base, byDirect]).lines.get(`${AMEND_ACC}:ND:1`)?.targetLineId).toBe(`${ORIGINAL_ACC}:ND:1`);
  });

  it('fails closed when a correction matches zero or several prior lines', () => {
    const twins = original([
      { date: '2026-11-11', shares: 500, price: 52 },
      { date: '2026-11-11', shares: 500, price: 52 },
    ]);
    const amb = amendment([{ date: '2026-11-11', shares: 600, price: 52, fn: ['F1'] }], [CORRECT_NOTE]);
    expect(reconcileForm4Amendments([twins, amb]).lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');

    const none = amendment([{ date: '2026-11-20', shares: 600, price: 52, fn: ['F1'] }], [CORRECT_NOTE]);
    const result = reconcileForm4Amendments([twins, none]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');
    expect(result.records[0]?.reason).toMatch(/matches 0 prior lines/);
  });

  it('withholds every colliding correction (non-injective) and supersedes nothing', () => {
    const base = original([{ date: '2026-11-11', shares: 500, price: 52 }]);
    const amend = amendment(
      [
        { date: '2026-11-11', shares: 600, price: 52, fn: ['F1'] },
        { date: '2026-11-11', shares: 650, price: 52, fn: ['F1'] },
      ],
      [CORRECT_NOTE],
    );
    const result = reconcileForm4Amendments([base, amend]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)?.action).toBe('withheld_ambiguous_amendment');
    expect(result.lines.get(`${AMEND_ACC}:ND:2`)?.action).toBe('withheld_ambiguous_amendment');
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:1`)?.supersededByAccession).toBeNull();
    expect(result.records.map((r) => [r.amendmentLineId, r.reason])).toEqual([
      [`${AMEND_ACC}:ND:1`, expect.stringMatching(/Non-injective/)],
      [`${AMEND_ACC}:ND:2`, expect.stringMatching(/Non-injective/)],
    ]);
  });

  it('does not let a footnote mentioning dateOfOrigSub hijack a correction targeting an earlier transDate', () => {
    const base = original(
      [
        { date: '2026-11-03', shares: 1000, price: 50 },
        { date: '2026-11-05', shares: 600, price: 51 },
      ],
      { filingDate: '2026-11-05' },
    );
    const amend = amendment(
      [{ date: '2026-11-03', shares: 1200, price: 50, fn: ['F1'] }],
      [{ id: 'F1', text: 'Amends the Form 4 filed on 2026-11-05 to correct the share count.' }],
      { dateOfOrigSub: '2026-11-05', filingDate: '2026-11-06' },
    );
    const result = reconcileForm4Amendments([base, amend]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)).toMatchObject({
      action: 'correct',
      targetLineId: `${ORIGINAL_ACC}:ND:1`,
    });
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:1`)?.supersededByAccession).toBe(AMEND_ACC);
    expect(result.lines.get(`${ORIGINAL_ACC}:ND:2`)?.supersededByAccession).toBeNull();
  });

  it('lets a later 4/A in the same chain correct an earlier 4/A line', () => {
    const base = original([{ date: '2026-11-12', shares: 1500, price: 51 }]);
    const first = amendment([{ date: '2026-11-12', shares: 2000, price: 51, fn: ['F1'] }], [CORRECT_NOTE]);
    const second = amendment([{ date: '2026-11-12', shares: 2100, price: 51, fn: ['F1'] }], [CORRECT_NOTE], {
      accession: '0001910001-26-000300',
      filingDate: '2026-11-18',
    });
    const result = reconcileForm4Amendments([second, base, first]);
    expect(result.lines.get(`${AMEND_ACC}:ND:1`)?.supersededByAccession).toBe('0001910001-26-000300');
    expect(result.lines.get('0001910001-26-000300:ND:1')?.targetLineId).toBe(`${AMEND_ACC}:ND:1`);
  });
});

describe('reconcileForm4Amendments: permutation invariance', () => {
  // The added line shares the corrected line's date: if Phase A could see `add` lines the
  // correction would become ambiguous in one order and not the other.
  const base = original([
    { date: '2026-11-10', shares: 1000, price: 50 },
    { date: '2026-11-11', shares: 500, price: 52 },
  ]);
  const addLine: LineSpec = { date: '2026-11-11', shares: 300, price: 52, fn: ['F2'] };
  const correctLine: LineSpec = { date: '2026-11-11', shares: 500, price: 52.5, fn: ['F1'] };
  const footnotes = [{ id: 'F1', text: 'Corrects the price per share originally reported.' }, ADD_NOTE];

  function summarize(result: ReconcileResult, filing: Form4FilingInput) {
    const outcomes = filing.transactions
      .map((tx) => {
        const line = result.lines.get(tx.lineId)!;
        return `${tx.transDate}|${tx.shares}|${tx.pricePerShare}|${line.action}|${line.targetLineId}`;
      })
      .sort();
    const superseded = [...result.lines].filter(([, l]) => l.supersededByAccession !== null).map(([id]) => id).sort();
    const active = [base, filing]
      .flatMap((f) => f.transactions)
      .filter((tx) => {
        const line = result.lines.get(tx.lineId)!;
        return line.supersededByAccession === null && ['initial', 'add', 'correct'].includes(line.action);
      })
      .map((tx) => `${tx.transDate}|${tx.shares}|${tx.pricePerShare}`)
      .sort();
    return { outcomes, superseded, active };
  }

  it('[add, correct] and [correct, add] give the same S_post, superseded lines and outcomes', () => {
    const addFirst = amendment([addLine, correctLine], footnotes);
    const correctFirst = amendment([correctLine, addLine], footnotes);
    const a = summarize(reconcileForm4Amendments([base, addFirst]), addFirst);
    const b = summarize(reconcileForm4Amendments([correctFirst, base]), correctFirst);
    expect(a).toEqual(b);
    expect(a.outcomes).toEqual([
      `2026-11-11|300|52|add|null`,
      `2026-11-11|500|52.5|correct|${ORIGINAL_ACC}:ND:2`,
    ]);
    expect(a.superseded).toEqual([`${ORIGINAL_ACC}:ND:2`]);
    expect(a.active).toEqual(['2026-11-10|1000|50', '2026-11-11|300|52', '2026-11-11|500|52.5']);
  });
});
