import { describe, expect, it } from 'vitest';
import {
  attributeTransactionBuyer,
  classifyPlanStatus,
  detectFootnoteOpenMarket,
  evidenceNamesOwner,
} from '../../../src/ingest/form4/attribution.ts';
import { CEO, CFO, DIRECTOR_ONLY, FAMILY_TRUST, TEN_PCT_CEO_TITLE, makeFiling, type LineSpec } from './helpers.ts';
import type { Form4ReportingOwner } from '../../../src/shared/contracts.ts';

function single(owners: Form4ReportingOwner[], line: Partial<LineSpec> = {}, footnotes: Array<{ id: string; text: string }> = []) {
  const filing = makeFiling({
    accession: '0001910001-26-000900',
    filingDate: '2026-11-12',
    owners,
    footnotes,
    lines: [{ date: '2026-11-10', shares: 1000, price: 50, ...line }],
  });
  return { filing, tx: filing.transactions[0]! };
}

describe('classifyPlanStatus (AFF10B5ONE)', () => {
  it('counts only explicit 0 on or after the 2023-04-01 mandate', () => {
    expect(classifyPlanStatus('2026-11-12', '0')).toBe('no_plan_indicated');
    expect(classifyPlanStatus('2023-04-01', '0')).toBe('no_plan_indicated');
    expect(classifyPlanStatus('2026-11-12', '1')).toBe('plan_indicated_or_mixed');
    expect(classifyPlanStatus('2026-11-12', null)).toBe('pre_mandate_unknown');
    expect(classifyPlanStatus('2023-03-31', '0')).toBe('pre_mandate_unknown');
    expect(classifyPlanStatus('2022-06-01', '1')).toBe('pre_mandate_unknown');
  });
});

describe('attributeTransactionBuyer: officer rule', () => {
  it('attributes a sole officer filer', () => {
    const { filing, tx } = single([CEO]);
    const result = attributeTransactionBuyer(filing, tx);
    expect(result.status).toBe('attributed');
    expect(result.officer?.cik).toBe(CEO.cik);
    expect(result.isJointFiling).toBe(false);
  });

  it('never qualifies a TENPERCENTOWNER-only or DIRECTOR-only filer, even with a CEO title', () => {
    for (const nonOfficer of [TEN_PCT_CEO_TITLE, DIRECTOR_ONLY]) {
      const { filing, tx } = single([nonOfficer]);
      expect(nonOfficer.officerTitle).toBe('Chief Executive Officer');
      const result = attributeTransactionBuyer(filing, tx);
      expect(result.status).toBe('excluded_non_officer');
      expect(result.officer).toBeNull();
    }
  });

  it('excludes a joint filing with no officer at all', () => {
    const { filing, tx } = single([TEN_PCT_CEO_TITLE, DIRECTOR_ONLY], { nature: 'By Robert Stone' });
    expect(attributeTransactionBuyer(filing, tx)).toMatchObject({ status: 'excluded_non_officer', isJointFiling: true });
  });
});

describe('attributeTransactionBuyer: joint filings', () => {
  const joint = [CEO, FAMILY_TRUST];

  it('attributes deterministically when a line footnote names exactly one officer', () => {
    const { filing, tx } = single(joint, { fn: ['F1'] }, [{ id: 'F1', text: 'Shares purchased directly by Maria Rivera.' }]);
    const result = attributeTransactionBuyer(filing, tx);
    expect(result).toMatchObject({ status: 'attributed', isJointFiling: true });
    expect(result.officer?.cik).toBe(CEO.cik);
  });

  it('attributes when the line evidence carries the officer CIK', () => {
    const { filing, tx } = single(joint, { nature: 'Held by reporting person 1910001' });
    expect(attributeTransactionBuyer(filing, tx).officer?.cik).toBe(CEO.cik);
  });

  it('picks the named officer among several officers', () => {
    const { filing, tx } = single([CEO, CFO], { fn: ['F2'] }, [{ id: 'F2', text: 'Purchased by David Chen in his IRA.' }]);
    expect(attributeTransactionBuyer(filing, tx).officer?.cik).toBe(CFO.cik);
  });

  it.each([
    ['no evidence at all', {}, []],
    ['evidence names only a non-officer owner', { nature: 'By Rivera Family Trust', di: 'I' as const }, []],
    ['evidence names two reporting owners', { fn: ['F1'] }, [{ id: 'F1', text: 'Purchased by Maria Rivera and the Rivera Family Trust.' }]],
    ['jointly held', { fn: ['F1'] }, [{ id: 'F1', text: 'Held jointly with Maria Rivera.' }]],
    ['shared ownership', { nature: 'Shared with Maria Rivera' }, []],
    ['tenants in common', { fn: ['F1'] }, [{ id: 'F1', text: 'Maria Rivera holds as tenants in common.' }]],
    ['evidence names nobody', { nature: 'By IRA' }, []],
  ] as const)('fails closed to unattributed_joint_filing: %s', (_label, line, footnotes) => {
    const { filing, tx } = single(joint, line as Partial<LineSpec>, [...footnotes]);
    const result = attributeTransactionBuyer(filing, tx);
    expect(result.status).toBe('unattributed_joint_filing');
    expect(result.officer).toBeNull();
    expect(result.isJointFiling).toBe(true);
  });

  it('ignores footnotes that are not bound to the line', () => {
    const { filing, tx } = single(joint, {}, [{ id: 'F9', text: 'Shares purchased directly by Maria Rivera.' }]);
    expect(attributeTransactionBuyer(filing, tx).status).toBe('unattributed_joint_filing');
  });

  it('matches owner names on whole words, ignoring initials and suffixes', () => {
    const withInitial = { ...CEO, name: 'RIVERA MARIA J JR' };
    expect(evidenceNamesOwner('Purchased by Maria J. Rivera', withInitial)).toBe(true);
    expect(evidenceNamesOwner('Purchased by Mariana Riveras', withInitial)).toBe(false);
  });
});

describe('detectFootnoteOpenMarket', () => {
  const check = (text: string, bound = true) => {
    const { filing, tx } = single([CEO], { fn: bound ? ['F1'] : [] }, [{ id: 'F1', text }]);
    return detectFootnoteOpenMarket(filing, tx);
  };

  it.each([
    'The shares were purchased on the open market.',
    'Open-market purchase through a broker.',
    'The price reported is a weighted average price.',
    'Purchased in multiple transactions at prices ranging from $10.00 to $10.20.',
  ])('verifies explicit open-market wording: %s', (text) => {
    expect(check(text)).toEqual({ footnoteVerifiedOpenMarket: true, openMarketEvidence: `F1: ${text}` });
  });

  it.each([
    'Private purchase from a former employee; not an open market transaction.',
    'Shares acquired in a privately negotiated transaction.',
    'This was not an open market purchase.',
    'Purchased direct from the issuer at the open market closing price.',
  ])('rejects private or negated wording: %s', (text) => {
    expect(check(text)).toEqual({ footnoteVerifiedOpenMarket: false, openMarketEvidence: null });
  });

  it('only reads line-bound footnotes', () => {
    expect(check('Purchased on the open market.', false).footnoteVerifiedOpenMarket).toBe(false);
  });
});
