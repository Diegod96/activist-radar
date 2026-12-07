/**
 * Deterministic Form 4 purchase attribution: Rule 10b5-1 plan status, officer qualification
 * (only the reporting owner's `isOfficer` flag, never the title text), fail-closed joint-filer
 * attribution, and footnote-verified open-market wording (display metadata only).
 */
import type {
  Form4FilingInput,
  Form4PlanStatus,
  Form4ReportingOwner,
  Form4TransactionInput,
} from '../../shared/contracts.ts';
import { AFF10B5ONE_MANDATE_DATE } from '../../sec/edgar-index.ts';

// ---------------------------------------------------------------------------
// Plan status
// ---------------------------------------------------------------------------

/**
 * `pre_mandate_unknown` before 2023-04-01 or when the checkbox is absent; `plan_indicated_or_mixed`
 * when `AFF10B5ONE = 1`; `no_plan_indicated` only when it is explicitly `0`.
 */
export function classifyPlanStatus(filingDate: string, aff10b5One: '0' | '1' | null): Form4PlanStatus {
  if (filingDate < AFF10B5ONE_MANDATE_DATE || aff10b5One === null) return 'pre_mandate_unknown';
  return aff10b5One === '1' ? 'plan_indicated_or_mixed' : 'no_plan_indicated';
}

/** Officer qualification is the reporting owner's `isOfficer` flag and nothing else. */
export function isQualifiedOfficer(owner: Form4ReportingOwner): boolean {
  return owner.isOfficer === true;
}

// ---------------------------------------------------------------------------
// Line-bound evidence
// ---------------------------------------------------------------------------

/** Footnotes referenced by this transaction line, resolved against the filing's footnotes. */
export function lineFootnotes(filing: Form4FilingInput, tx: Form4TransactionInput): Array<{ id: string; text: string }> {
  return tx.footnoteIds.flatMap((id) => filing.footnotes.filter((note) => note.id === id));
}

const NAME_STOPWORDS = new Set([
  'jr',
  'sr',
  'ii',
  'iii',
  'iv',
  'md',
  'phd',
  'esq',
  'mr',
  'mrs',
  'ms',
  'dr',
  'the',
  'of',
  'and',
  'lp',
  'llc',
  'inc',
  'ltd',
  'corp',
  'co',
  'plc',
]);

function words(text: string): Set<string> {
  return new Set(
    text
      .normalize('NFKC')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word !== ''),
  );
}

function nameTokens(name: string): string[] {
  return [...words(name)].filter((word) => word.length >= 2 && !NAME_STOPWORDS.has(word));
}

/**
 * True when `text` names this owner: every significant name token (initials and suffixes
 * dropped) appears as a whole word, or the owner's CIK (with or without zero padding) appears.
 */
export function evidenceNamesOwner(text: string, owner: Form4ReportingOwner): boolean {
  const tokens = nameTokens(owner.name);
  const present = words(text);
  if (tokens.length > 0 && tokens.every((token) => present.has(token))) return true;
  const bareCik = owner.cik.replace(/^0+/, '');
  return new RegExp(`(?<!\\d)0*${bareCik}(?!\\d)`).test(text);
}

const SHARED_OWNERSHIP_RE = /\bjoint(?:ly)?\b|\bshared\b|\btenants?\s+in\s+common\b|\bcommunity\s+property\b/i;

export type BuyerAttribution =
  | { status: 'attributed'; officer: Form4ReportingOwner; isJointFiling: boolean; reason: string }
  | { status: 'excluded_non_officer'; officer: null; isJointFiling: boolean; reason: string }
  | { status: 'unattributed_joint_filing'; officer: null; isJointFiling: true; reason: string };

/**
 * Single owner: attributed iff that owner is an officer. Joint filing: attributed to one
 * officer only when `natureOfOwnership` / line-bound footnotes name exactly one reporting
 * owner, that owner is an officer, and nothing describes shared ownership; otherwise
 * `unattributed_joint_filing` (fail closed). Joint filings with no officer are excluded.
 */
export function attributeTransactionBuyer(filing: Form4FilingInput, tx: Form4TransactionInput): BuyerAttribution {
  const owners = filing.reportingOwners;
  if (owners.length === 1) {
    const owner = owners[0]!;
    return isQualifiedOfficer(owner)
      ? { status: 'attributed', officer: owner, isJointFiling: false, reason: 'Sole reporting owner is an officer (isOfficer flag).' }
      : {
          status: 'excluded_non_officer',
          officer: null,
          isJointFiling: false,
          reason: `Sole reporting owner is not an officer (relationships: ${owner.relationships.join(', ') || 'none'}).`,
        };
  }

  if (!owners.some(isQualifiedOfficer)) {
    return {
      status: 'excluded_non_officer',
      officer: null,
      isJointFiling: true,
      reason: 'Joint filing with no reporting owner flagged as an officer.',
    };
  }

  const evidence = [tx.natureOfOwnership ?? '', ...lineFootnotes(filing, tx).map((note) => note.text)]
    .filter((text) => text.trim() !== '')
    .join(' ');
  const fail = (why: string): BuyerAttribution => ({
    status: 'unattributed_joint_filing',
    officer: null,
    isJointFiling: true,
    reason: `Joint filing withheld: ${why}`,
  });
  if (evidence === '') return fail('no nature-of-ownership or line footnote identifies the buyer.');
  if (SHARED_OWNERSHIP_RE.test(evidence)) return fail('line evidence describes shared or joint ownership.');

  const named = owners.filter((owner) => evidenceNamesOwner(evidence, owner));
  if (named.length === 0) return fail('line evidence names none of the reporting owners.');
  if (named.length > 1) return fail(`line evidence names ${named.length} reporting owners.`);
  const owner = named[0]!;
  if (!isQualifiedOfficer(owner)) return fail(`line evidence names ${owner.name}, who is not flagged as an officer.`);
  return {
    status: 'attributed',
    officer: owner,
    isJointFiling: true,
    reason: `Joint filing attributed to ${owner.name}: line evidence names only this officer.`,
  };
}

// ---------------------------------------------------------------------------
// Footnote-verified open market (display metadata only)
// ---------------------------------------------------------------------------

const OPEN_MARKET_RE = /\bopen[\s-]market\b|\bweighted[\s-]average\s+price\b|\bmultiple\s+transactions\s+at\s+prices\s+ranging\b/i;
const NOT_OPEN_MARKET_RE =
  /\bprivate(?:ly)?\s+(?:purchase|negotiated|placement|transaction|sale)\b|\bnot\s+(?:an?\s+|in\s+an?\s+|on\s+the\s+|in\s+the\s+)?open[\s-]market\b|\bdirect(?:ly)?\s+from\s+the\s+issuer\b/i;

/**
 * True only when a line-bound footnote explicitly describes open-market execution and no
 * line-bound footnote describes a private or issuer-direct purchase. Purchases without this
 * wording still count; this only labels them.
 */
export function detectFootnoteOpenMarket(
  filing: Form4FilingInput,
  tx: Form4TransactionInput,
): { footnoteVerifiedOpenMarket: boolean; openMarketEvidence: string | null } {
  const notes = lineFootnotes(filing, tx);
  if (notes.some((note) => NOT_OPEN_MARKET_RE.test(note.text))) {
    return { footnoteVerifiedOpenMarket: false, openMarketEvidence: null };
  }
  const hit = notes.find((note) => OPEN_MARKET_RE.test(note.text));
  return hit
    ? { footnoteVerifiedOpenMarket: true, openMarketEvidence: `${hit.id}: ${hit.text}` }
    : { footnoteVerifiedOpenMarket: false, openMarketEvidence: null };
}
