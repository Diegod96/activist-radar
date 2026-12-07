import { describe, expect, it } from 'vitest';
import {
  Form13fFilingRawInputSchema,
  type Form13fCoverageStatus,
  type Form13fFilingRawInput,
} from '../../../src/shared/contracts.ts';
import {
  filterPost2023Filings,
  reconcileManagerQuarterChain,
  transitionCoverageStatus,
} from '../../../src/ingest/13f/coverage-chain.ts';

const CIK = '0001791786';

function filing(n: number, overrides: Partial<Form13fFilingRawInput> = {}): Form13fFilingRawInput {
  const accessionNumber = `0001791786-26-${String(100 + n).padStart(6, '0')}`;
  const amended = n > 0;
  return Form13fFilingRawInputSchema.parse({
    accessionNumber,
    managerCik: CIK,
    managerName: 'Elliott Investment Management L.P.',
    formType: amended ? '13F-HR/A' : '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    periodOfReport: '2026-09-30',
    filingDate: `2026-11-${String(10 + n).padStart(2, '0')}`,
    edgarAcceptanceTime: `2026-11-${String(10 + n).padStart(2, '0')}T21:00:00.000Z`,
    timestampPrecision: 'acceptance_datetime',
    amendmentNo: amended ? n : null,
    amendmentType: amended ? 'NEW HOLDINGS' : null,
    isConfidentialOmitted: 'N',
    tableEntryTotal: 0,
    tableValueTotal: 0,
    sourceUrl: `https://www.sec.gov/Archives/edgar/data/1791786/${accessionNumber.replace(/-/g, '')}/${accessionNumber}-index.htm`,
    holdings: [],
    ...overrides,
  });
}

type T = Parameters<typeof transitionCoverageStatus>[1];
const HR = (amendmentType: T['amendmentType'], isConfidentialOmitted: T['isConfidentialOmitted']): T => ({
  reportType: '13F HOLDINGS REPORT',
  amendmentType,
  isConfidentialOmitted,
});

describe('transitionCoverageStatus (5 rules, single precedence)', () => {
  it.each<[string, Form13fCoverageStatus | null, T, Form13fCoverageStatus]>([
    ['initial holdings report with N', null, HR(null, 'N'), 'full_eligible'],
    ['rule 1: Y omission', null, HR(null, 'Y'), 'partial_confidential_omitted'],
    ['rule 1: Y beats NOTICE', null, { reportType: '13F NOTICE', amendmentType: null, isConfidentialOmitted: 'Y' }, 'partial_confidential_omitted'],
    ['rule 1: irreversible even after RESTATEMENT + N', 'partial_confidential_omitted', HR('RESTATEMENT', 'N'), 'partial_confidential_omitted'],
    ['rule 1: irreversible through a NOTICE', 'partial_confidential_omitted', { reportType: '13F NOTICE', amendmentType: 'RESTATEMENT', isConfidentialOmitted: null }, 'partial_confidential_omitted'],
    ['rule 2: NOTICE', null, { reportType: '13F NOTICE', amendmentType: null, isConfidentialOmitted: null }, 'notice_no_holdings'],
    ['rule 3: COMBINATION precedes NULL flag', null, { reportType: '13F COMBINATION REPORT', amendmentType: null, isConfidentialOmitted: null }, 'partial_combination_report'],
    ['rule 3: COMBINATION with N', 'full_eligible', { reportType: '13F COMBINATION REPORT', amendmentType: 'NEW HOLDINGS', isConfidentialOmitted: 'N' }, 'partial_combination_report'],
    ['rule 4: NULL flag', null, HR(null, null), 'partial_omission_flag_null'],
    ['rule 4: NULL flag on NEW HOLDINGS over full_eligible', 'full_eligible', HR('NEW HOLDINGS', null), 'partial_omission_flag_null'],
    ['rule 5: NULL promoted only by RESTATEMENT + N', 'partial_omission_flag_null', HR('RESTATEMENT', 'N'), 'full_eligible'],
    ['rule 5: NEW HOLDINGS + N keeps NULL state', 'partial_omission_flag_null', HR('NEW HOLDINGS', 'N'), 'partial_omission_flag_null'],
    ['rule 5: full_eligible + NEW HOLDINGS + N stays full_eligible', 'full_eligible', HR('NEW HOLDINGS', 'N'), 'full_eligible'],
    ['rule 5: NEW HOLDINGS + N after a NOTICE keeps notice', 'notice_no_holdings', HR('NEW HOLDINGS', 'N'), 'notice_no_holdings'],
    ['rule 5: RESTATEMENT + N replaces a combination report', 'partial_combination_report', HR('RESTATEMENT', 'N'), 'full_eligible'],
    ['rule 5: NEW HOLDINGS + N with no prior state', null, HR('NEW HOLDINGS', 'N'), 'full_eligible'],
  ])('%s', (_label, prev, input, expected) => {
    expect(transitionCoverageStatus(prev, input)).toBe(expected);
  });
});

describe('reconcileManagerQuarterChain', () => {
  it('verifies an initial + NEW HOLDINGS chain and contributes both filings', () => {
    const [chain] = reconcileManagerQuarterChain([filing(1), filing(0)]);
    expect(chain).toMatchObject({
      managerCik: CIK,
      quarterLabel: '2026Q3',
      sequenceStatus: 'verified',
      coverageStatus: 'full_eligible',
      contributingAccessions: [filing(0).accessionNumber, filing(1).accessionNumber],
      violation: null,
    });
    expect(chain!.steps.map((s) => [s.amendmentNo, s.contributing, s.coverageAfter])).toEqual([
      [0, true, 'full_eligible'],
      [1, true, 'full_eligible'],
    ]);
  });

  it('resets the contributing set on RESTATEMENT and promotes a NULL-flag initial', () => {
    const [chain] = reconcileManagerQuarterChain([
      filing(0, { isConfidentialOmitted: null }),
      filing(1),
      filing(2, { amendmentType: 'RESTATEMENT' }),
    ]);
    expect(chain!.steps.map((s) => s.coverageAfter)).toEqual([
      'partial_omission_flag_null',
      'partial_omission_flag_null',
      'full_eligible',
    ]);
    expect(chain!.contributingAccessions).toEqual([filing(2).accessionNumber]);
    expect(chain!.steps.map((s) => s.contributing)).toEqual([false, false, true]);
  });

  it('does not add NOTICE or COMBINATION holdings to the contributing set', () => {
    const [notice] = reconcileManagerQuarterChain([
      filing(0, { formType: '13F-NT', reportType: '13F NOTICE', isConfidentialOmitted: null }),
      filing(1, { amendmentType: 'NEW HOLDINGS', reportType: '13F COMBINATION REPORT' }),
    ]);
    expect(notice).toMatchObject({ sequenceStatus: 'verified', coverageStatus: 'partial_combination_report', contributingAccessions: [] });
    expect(notice!.steps.map((s) => s.contributing)).toEqual([false, false]);

    const [restated] = reconcileManagerQuarterChain([
      filing(0, { formType: '13F-NT', reportType: '13F NOTICE', isConfidentialOmitted: null }),
      filing(1, { amendmentType: 'RESTATEMENT' }),
    ]);
    expect(restated).toMatchObject({ coverageStatus: 'full_eligible', contributingAccessions: [filing(1).accessionNumber] });
  });

  it('treats a null amendmentNo on the initial filing as 0', () => {
    const [chain] = reconcileManagerQuarterChain([filing(0, { amendmentNo: null }), filing(1)]);
    expect(chain!.sequenceStatus).toBe('verified');
    const [explicitZero] = reconcileManagerQuarterChain([filing(0, { amendmentNo: 0 })]);
    expect(explicitZero!.sequenceStatus).toBe('verified');
  });

  it.each<[string, Form13fFilingRawInput[]]>([
    ['a gap (0, 2)', [filing(0), filing(2)]],
    ['a duplicate amendment number', [filing(0), filing(1), filing(2, { amendmentNo: 1 })]],
    ['two initials', [filing(0), filing(1, { formType: '13F-HR', amendmentNo: null, amendmentType: null })]],
    ['no initial', [filing(1), filing(2)]],
    ['an amendment without an amendment number', [filing(0), filing(1, { amendmentNo: null })]],
    ['an amendment numbered 0', [filing(0), filing(1, { amendmentNo: 0 })]],
    ['a holdings amendment without an amendmentType', [filing(0), filing(1, { amendmentType: null })]],
    ['an initial with an amendmentType', [filing(0, { amendmentType: 'RESTATEMENT' })]],
    ['an out-of-order acceptance time', [filing(0), filing(1, { edgarAcceptanceTime: '2026-11-09T21:00:00.000Z' })]],
  ])('withholds a chain with %s', (_label, filings) => {
    const [chain] = reconcileManagerQuarterChain(filings);
    expect(chain!.sequenceStatus).toBe('withheld_missing_or_ambiguous_amendment_chain');
    expect(chain!.violation).not.toBeNull();
    expect(chain!.contributingAccessions).toEqual([]);
    expect(chain!.steps.every((s) => !s.contributing)).toBe(true);
  });

  it('accepts equal acceptance timestamps, ordered by amendmentNo', () => {
    const t = '2026-11-10T21:00:00.000Z';
    const [chain] = reconcileManagerQuarterChain([
      filing(2, { edgarAcceptanceTime: t, amendmentType: 'RESTATEMENT' }),
      filing(1, { edgarAcceptanceTime: t }),
      filing(0, { edgarAcceptanceTime: t }),
    ]);
    expect(chain!.sequenceStatus).toBe('verified');
    expect(chain!.steps.map((s) => s.amendmentNo)).toEqual([0, 1, 2]);
    expect(chain!.contributingAccessions).toEqual([filing(2).accessionNumber]);
  });

  it('groups by (manager, period) and sorts the output', () => {
    const chains = reconcileManagerQuarterChain([
      filing(0, { periodOfReport: '2026-09-30' }),
      filing(5, { managerCik: '0001336528', formType: '13F-HR', amendmentNo: null, amendmentType: null }),
      filing(3, { periodOfReport: '2026-06-30', formType: '13F-HR', amendmentNo: null, amendmentType: null }),
    ]);
    expect(chains.map((c) => [c.managerCik, c.quarterLabel, c.sequenceStatus])).toEqual([
      ['0001336528', '2026Q3', 'verified'],
      [CIK, '2026Q2', 'verified'],
      [CIK, '2026Q3', 'verified'],
    ]);
  });
});

describe('filterPost2023Filings', () => {
  it('keeps only filings with period and filing date on or after 2023-01-03', () => {
    const pre = filing(0, { periodOfReport: '2022-12-31', filingDate: '2023-02-14' });
    const preFiled = filing(1, { periodOfReport: '2023-03-31', filingDate: '2023-01-02' });
    const post = filing(2, { periodOfReport: '2023-03-31', filingDate: '2023-05-15' });
    const boundary = filing(3, { periodOfReport: '2023-01-03', filingDate: '2023-01-03' });
    const result = filterPost2023Filings([pre, preFiled, post, boundary]);
    expect(result.included).toEqual([post, boundary]);
    expect(result.excluded).toEqual([pre, preFiled]);
    expect(result.excludedCount).toBe(2);
  });
});
