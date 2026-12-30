/**
 * Deterministic Form 4 officer purchase clusters. All arithmetic (USD totals, per-officer
 * collapse, window membership, thresholds) happens here in TypeScript; nothing is inferred
 * by an LLM.
 *
 * Pipeline: reconcile 4/A amendments → classify every non-derivative Code P line (plan status,
 * officer attribution, amendment status) → for each issuer and rolling window (7/14/30 calendar
 * days, inclusive) pick the latest window that verifies, else the latest window with a withheld
 * trade.
 */
import {
  Form4AttributedTradeSchema,
  Form4ClusterDetailSchema,
  type ClusterOfficerSummary,
  type ClusterWindow,
  type Form4AttributedTrade,
  type Form4ClusterDetail,
  type Form4FilingInput,
  type Form4ReconciliationRecord,
  type Form4TradeStatus,
  type Form4WithheldReason,
} from '../../shared/contracts.ts';
import { AFF10B5ONE_MANDATE_DATE } from '../../sec/edgar-index.ts';
import { attributeTransactionBuyer, classifyPlanStatus, detectFootnoteOpenMarket } from './attribution.ts';
import { compareReadings, copiesDisagree, groupBy, readingsByPlace } from '../copies.ts';
import { compareFilingChronology, form4Readings, isPurchaseLine, mergeForm4Copies, reconcileForm4Amendments } from './reconciler.ts';

export const DEFAULT_MIN_BUYER_USD = 25_000;
export const DEFAULT_MIN_CLUSTER_USD = 100_000;
export const DEFAULT_MIN_DISTINCT_OFFICERS = 2;
export const CLUSTER_WINDOWS = ['7d', '14d', '30d'] as const;

const WINDOW_DAYS: Record<ClusterWindow, number> = { '7d': 7, '14d': 14, '30d': 30 };
const WITHHELD_STATUSES: ReadonlySet<Form4TradeStatus> = new Set(['unattributed_joint_filing', 'withheld_ambiguous_amendment']);

export interface BuildForm4ClustersOptions {
  minBuyerUsd?: number;
  minClusterUsd?: number;
  minDistinctOfficers?: number;
}

export interface Form4ClusterBuild {
  trades: Form4AttributedTrade[];
  reconciliations: Form4ReconciliationRecord[];
  clustersByWindow: Record<ClusterWindow, Form4ClusterDetail[]>;
  /** Why a cluster is withheld that not every choice of copies gives, by its ID. */
  doubts: ReadonlyMap<string, string>;
}

export function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function laterTrade(a: Form4AttributedTrade, b: Form4AttributedTrade): Form4AttributedTrade {
  return compareFilingChronology(a, b) >= 0 ? a : b;
}

// ---------------------------------------------------------------------------
// Trades
// ---------------------------------------------------------------------------

/** Every purchase line and what an amendment does to it, by line, from one copy of each filing. */
function readTrades(filings: ReadonlyArray<Form4FilingInput>) {
  const { lines, records } = reconcileForm4Amendments(filings);
  const trades = new Map<string, Form4AttributedTrade>();

  for (const filing of filings) {
    const planStatus = classifyPlanStatus(filing.filingDate, filing.aff10b5One);
    for (const tx of filing.transactions.filter(isPurchaseLine)) {
      if (trades.has(tx.lineId)) continue;
      const recon = lines.get(tx.lineId) ?? { action: 'initial', targetLineId: null, note: null, supersededByAccession: null };
      const buyer = attributeTransactionBuyer(filing, tx);
      const openMarket = detectFootnoteOpenMarket(filing, tx);

      let tradeStatus: Form4TradeStatus;
      let statusReason: string;
      if (recon.supersededByAccession !== null) {
        tradeStatus = 'superseded';
        statusReason = `Superseded by Form 4/A ${recon.supersededByAccession}.`;
      } else if (planStatus === 'pre_mandate_unknown') {
        tradeStatus = 'excluded_pre_mandate';
        statusReason =
          filing.aff10b5One === null && filing.filingDate >= AFF10B5ONE_MANDATE_DATE
            ? 'Rule 10b5-1 checkbox (AFF10B5ONE) not reported; plan status unknown.'
            : 'Filed before the 2023-04-01 Rule 10b5-1 checkbox mandate; plan status unknown.';
      } else if (planStatus === 'plan_indicated_or_mixed') {
        tradeStatus = 'excluded_plan_indicated';
        statusReason = 'Filing checks the Rule 10b5-1 box (AFF10B5ONE = 1).';
      } else if (buyer.status === 'excluded_non_officer') {
        tradeStatus = 'excluded_non_officer';
        statusReason = buyer.reason;
      } else if (recon.action === 'withheld_ambiguous_amendment') {
        tradeStatus = 'withheld_ambiguous_amendment';
        statusReason = recon.note ?? 'Ambiguous Form 4/A line.';
      } else if (buyer.status === 'unattributed_joint_filing') {
        tradeStatus = 'unattributed_joint_filing';
        statusReason = buyer.reason;
      } else {
        tradeStatus = 'attributed';
        statusReason = buyer.isJointFiling
          ? buyer.reason
          : 'Reported officer purchase (Code P), no Rule 10b5-1 plan indicated.';
      }

      const shown = buyer.officer ?? (filing.reportingOwners.length === 1 ? filing.reportingOwners[0]! : null);
      trades.set(
        tx.lineId,
        Form4AttributedTradeSchema.parse({
          tradeId: tx.lineId,
          accession: filing.accession,
          formType: filing.formType,
          issuerCik: filing.issuerCik,
          issuerName: filing.issuerName,
          ticker: filing.ticker,
          filingDate: filing.filingDate,
          edgarAcceptanceTime: filing.edgarAcceptanceTime,
          timestampPrecision: filing.timestampPrecision,
          transDate: tx.transDate,
          transCode: tx.transCode.toUpperCase(),
          shares: tx.shares,
          pricePerShare: tx.pricePerShare,
          totalUsd: roundUsd(tx.shares * (tx.pricePerShare ?? 0)),
          planStatus,
          tradeStatus,
          statusReason,
          officerCik: shown?.cik ?? null,
          officerName: shown?.name ?? null,
          officerRelationships: shown?.relationships ?? [],
          officerTitle: shown?.officerTitle ?? null,
          isJointFiling: filing.reportingOwners.length > 1,
          directOrIndirect: tx.directOrIndirect,
          natureOfOwnership: tx.natureOfOwnership,
          footnoteVerifiedOpenMarket: openMarket.footnoteVerifiedOpenMarket,
          openMarketEvidence: openMarket.openMarketEvidence,
          reconciliationAction: recon.action,
          reconciliationNote: recon.note,
          supersededByAccession: recon.supersededByAccession,
          edgarUrl: filing.edgarUrl,
        }),
      );
    }
  }

  return { trades, records: new Map(records.map((record) => [record.amendmentLineId, record])) };
}

/**
 * The trades and records that every choice of copies gives. What they do not all give is withheld, at every issuer and on
 * every day that a copy names, unless no copy would count it.
 */
function buildTrades(filings: ReadonlyArray<Form4FilingInput>): { trades: Form4AttributedTrade[]; reconciliations: Form4ReconciliationRecord[] } {
  const listed = new Map<string, Form4AttributedTrade>();
  const records = new Map<string, Form4ReconciliationRecord>();
  const withheld = 'withheld_ambiguous_amendment';
  for (const place of form4Readings(filings)) {
    const results = { ...place, readings: place.readings.map((reading) => [readTrades(reading)]) };
    const note = copiesDisagree(place.disputed);
    for (const { key, given, agreed } of compareReadings(results, ([result]) => result!.trades, ['ticker', 'officerName', 'officerTitle', 'directOrIndirect', 'natureOfOwnership', 'openMarketEvidence'])) {
      const counted = given.filter(({ tradeStatus }) => tradeStatus === 'attributed' || WITHHELD_STATUSES.has(tradeStatus));
      const rows = agreed ? [agreed] : counted.length === 0 ? [given[0]!] : [...groupBy(counted, ({ transDate }) => transDate).values()].map(([row]): Form4AttributedTrade =>
        ({ ...row!, tradeStatus: withheld, statusReason: note, reconciliationAction: withheld, reconciliationNote: note, supersededByAccession: null }));
      for (const row of rows) {
        const ids = [key, `${key}@${row.issuerCik}`, `${key}@${row.issuerCik}@${row.transDate}`];
        if (ids.some((id) => listed.get(id)?.issuerCik === row.issuerCik && listed.get(id)?.transDate === row.transDate)) continue;
        const tradeId = ids.find((id) => !listed.has(id))!;
        listed.set(tradeId, { ...row, tradeId });
      }
    }
    for (const { given, agreed } of compareReadings(results, ([result]) => result!.records, ['evidenceText'])) {
      const record = agreed ?? { ...given[0]!, id: `${given[0]!.amendmentLineId}:${withheld}`, originalAccession: null, dateOfOrigSub: null, targetLineId: null, action: withheld, evidenceText: null, reason: note };
      records.set(record.id, record);
    }
  }

  const trades = [...listed.values()].sort(
    (a, b) =>
      byString(a.issuerCik, b.issuerCik) ||
      byString(a.transDate, b.transDate) ||
      compareFilingChronology(a, b) ||
      byString(a.tradeId, b.tradeId),
  );
  return { trades, reconciliations: [...records.values()].sort((a, b) => byString(a.id, b.id)) };
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/** Collapses `attributed` trades by officer CIK into one summary per buyer. */
export function summarizeOfficers(trades: ReadonlyArray<Form4AttributedTrade>, minBuyerUsd: number): ClusterOfficerSummary[] {
  const byOfficer = new Map<string, Form4AttributedTrade[]>();
  for (const trade of trades) {
    if (trade.tradeStatus !== 'attributed' || trade.officerCik === null) continue;
    byOfficer.set(trade.officerCik, [...(byOfficer.get(trade.officerCik) ?? []), trade]);
  }
  const summaries: ClusterOfficerSummary[] = [];
  for (const [officerCik, list] of byOfficer) {
    const totalShares = list.reduce((sum, t) => sum + t.shares, 0);
    const totalUsd = roundUsd(list.reduce((sum, t) => sum + t.totalUsd, 0));
    const latest = list.reduce(laterTrade);
    const dates = list.map((t) => t.transDate).sort(byString);
    summaries.push({
      officerCik,
      officerName: latest.officerName ?? officerCik,
      officerRelationships: latest.officerRelationships,
      officerTitle: latest.officerTitle,
      tradeCount: list.length,
      totalShares,
      totalUsd,
      avgPricePerShare: totalShares > 0 ? Math.round((totalUsd / totalShares) * 10_000) / 10_000 : null,
      firstTransDate: dates[0]!,
      lastTransDate: dates[dates.length - 1]!,
      meetsBuyerThreshold: totalUsd >= minBuyerUsd,
      footnoteVerifiedOpenMarket: list.some((t) => t.footnoteVerifiedOpenMarket),
      latestEdgarUrl: latest.edgarUrl,
    });
  }
  return summaries.sort((a, b) => b.totalUsd - a.totalUsd || byString(a.officerCik, b.officerCik));
}

interface WindowEval {
  start: string;
  end: string;
  trades: Form4AttributedTrade[];
  officers: ClusterOfficerSummary[];
  qualifying: ClusterOfficerSummary[];
  verified: boolean;
  withheld: Form4AttributedTrade[];
}

function evaluateWindow(
  issuerTrades: ReadonlyArray<Form4AttributedTrade>,
  end: string,
  days: number,
  opts: Required<BuildForm4ClustersOptions>,
): WindowEval {
  const start = addDays(end, -(days - 1));
  const trades = issuerTrades.filter((t) => t.transDate >= start && t.transDate <= end);
  const officers = summarizeOfficers(trades, opts.minBuyerUsd);
  const qualifying = officers.filter((o) => o.meetsBuyerThreshold);
  const qualifyingUsd = qualifying.reduce((sum, o) => sum + o.totalUsd, 0);
  return {
    start,
    end,
    trades,
    officers,
    qualifying,
    verified: qualifying.length >= opts.minDistinctOfficers && roundUsd(qualifyingUsd) >= opts.minClusterUsd,
    withheld: trades.filter((t) => WITHHELD_STATUSES.has(t.tradeStatus)),
  };
}

function toDetail(
  evaluation: WindowEval,
  window: ClusterWindow,
  issuerTrades: ReadonlyArray<Form4AttributedTrade>,
  reconciliations: ReadonlyArray<Form4ReconciliationRecord>,
): Form4ClusterDetail {
  const { trades, qualifying } = evaluation;
  const issuerLatest = issuerTrades.reduce(laterTrade);
  const latest = trades.reduce(laterTrade);
  const qualifyingCiks = new Set(qualifying.map((o) => o.officerCik));
  const counted = trades.filter((t) => t.tradeStatus === 'attributed' && t.officerCik !== null && qualifyingCiks.has(t.officerCik));
  const tradeIds = new Set(trades.map((t) => t.tradeId));
  const withheldReasons = [...new Set(evaluation.withheld.map((t) => t.tradeStatus as Form4WithheldReason))].sort(byString);

  return Form4ClusterDetailSchema.parse({
    cluster: {
      clusterId: `${issuerLatest.issuerCik}:${window}:${evaluation.end}`,
      issuerCik: issuerLatest.issuerCik,
      ticker: issuerLatest.ticker,
      issuerName: issuerLatest.issuerName,
      window,
      windowStartDate: evaluation.start,
      windowEndDate: evaluation.end,
      asOfAcceptanceTime: latest.edgarAcceptanceTime,
      status: evaluation.verified ? 'verified' : 'withheld',
      distinctOfficerCount: qualifying.length,
      totalPurchaseCount: counted.length,
      totalShares: qualifying.reduce((sum, o) => sum + o.totalShares, 0),
      totalUsd: roundUsd(qualifying.reduce((sum, o) => sum + o.totalUsd, 0)),
      officerTitles: [...new Set(qualifying.map((o) => o.officerTitle).filter((t): t is string => t !== null && t !== ''))].sort(byString),
      footnoteVerifiedOpenMarket: counted.some((t) => t.footnoteVerifiedOpenMarket),
      openMarketVerifiedCount: counted.filter((t) => t.footnoteVerifiedOpenMarket).length,
      withheldTradeCount: evaluation.withheld.length,
      withheldReasons,
      amendmentReconciledCount: trades.filter(
        (t) => t.tradeStatus !== 'superseded' && (t.reconciliationAction === 'add' || t.reconciliationAction === 'correct'),
      ).length,
      latestFilingDate: trades.map((t) => t.filingDate).sort(byString).at(-1)!,
      latestAcceptanceTime: latest.edgarAcceptanceTime,
      latestEdgarUrl: latest.edgarUrl,
    },
    officers: evaluation.officers,
    trades,
    reconciliations: reconciliations.filter(
      (r) => tradeIds.has(r.amendmentLineId) || (r.targetLineId !== null && tradeIds.has(r.targetLineId)),
    ),
  });
}

/** The latest verified cluster of an issuer in one window, or else the latest with a withheld trade. */
function clusterOf(
  issuerTrades: ReadonlyArray<Form4AttributedTrade>,
  window: ClusterWindow,
  reconciliations: ReadonlyArray<Form4ReconciliationRecord>,
  opts: Required<BuildForm4ClustersOptions>,
): Form4ClusterDetail | null {
  const endDates = [
    ...new Set(
      issuerTrades
        .filter((t) => t.tradeStatus === 'attributed' || WITHHELD_STATUSES.has(t.tradeStatus))
        .map((t) => t.transDate),
    ),
  ].sort((a, b) => byString(b, a));
  const evaluations = endDates.map((end) => evaluateWindow(issuerTrades, end, WINDOW_DAYS[window], opts));
  const chosen = evaluations.find((e) => e.verified) ?? evaluations.find((e) => e.withheld.length > 0);
  return chosen ? toDetail(chosen, window, issuerTrades, reconciliations) : null;
}

/** All that a verified cluster says, with its purchases. Titles are left out where copies differ, and withheld trades are not part of it. */
function verifiedClaims(detail: Form4ClusterDetail | null) {
  if (detail?.cluster.status !== 'verified') return new Map();
  const { ticker, officerTitles: _titles, withheldTradeCount: _count, withheldReasons: _reasons, ...cluster } = detail.cluster;
  return new Map([[cluster.window, {
    ticker, cluster, officers: detail.officers.map(({ officerTitle: _title, ...officer }) => officer),
    purchases: detail.trades.filter(({ tradeStatus }) => tradeStatus === 'attributed').map(({ tradeId, transDate, totalUsd }) => [tradeId, transDate, totalUsd] as const)
      // The merged build lists them by day, one choice of copies by filing.
      .sort(([a], [b]) => byString(a, b)),
  }]]);
}

/**
 * Builds trades, reconciliation records and the per-window cluster list (one entry per issuer at most). A cluster is
 * verified only if every choice of the copies of its issuer's filings gives the same one.
 */
export function buildForm4Clusters(
  filings: ReadonlyArray<Form4FilingInput>,
  options: BuildForm4ClustersOptions = {},
): Form4ClusterBuild {
  const opts: Required<BuildForm4ClustersOptions> = {
    minBuyerUsd: options.minBuyerUsd ?? DEFAULT_MIN_BUYER_USD,
    minClusterUsd: options.minClusterUsd ?? DEFAULT_MIN_CLUSTER_USD,
    minDistinctOfficers: options.minDistinctOfficers ?? DEFAULT_MIN_DISTINCT_OFFICERS,
  };
  const merged = mergeForm4Copies(filings);
  const { trades, reconciliations } = buildTrades(merged);
  const byIssuer = groupBy(trades, ({ issuerCik }) => issuerCik);
  const places = readingsByPlace(merged, ({ accession }) => accession, ({ issuerCik }) => issuerCik);
  const doubts = new Map<string, string>();

  const clustersByWindow = { '7d': [], '14d': [], '30d': [] } as Record<ClusterWindow, Form4ClusterDetail[]>;
  for (const issuerCik of [...byIssuer.keys()].sort(byString)) {
    const place = places.get(issuerCik)!;
    const choices = { ...place, readings: place.disputed.length === 0 ? [] : place.readings.map((reading) => [[...readTrades(reading).trades.values()]]) };
    for (const window of CLUSTER_WINDOWS) {
      const detail = clusterOf(byIssuer.get(issuerCik)!, window, reconciliations, opts);
      if (!detail) continue;
      clustersByWindow[window].push(detail);
      if (detail.cluster.status !== 'verified' || place.disputed.length === 0) continue;
      // This one counts as a reading too: its officers and purchases are what a reader sees under these totals.
      const agreed = compareReadings({ ...choices, readings: [...choices.readings, [byIssuer.get(issuerCik)!]] }, ([own]) => verifiedClaims(clusterOf(own!, window, [], opts)), ['ticker'])[0]?.agreed;
      if (agreed) detail.cluster = { ...detail.cluster, ticker: agreed.ticker };
      else {
        detail.cluster = { ...detail.cluster, status: 'withheld', withheldReasons: [...new Set([...detail.cluster.withheldReasons, 'withheld_ambiguous_amendment' as const])].sort(byString) };
        doubts.set(detail.cluster.clusterId, copiesDisagree(place.disputed));
      }
    }
  }
  for (const window of CLUSTER_WINDOWS) {
    clustersByWindow[window].sort(
      (a, b) =>
        byString(b.cluster.windowEndDate, a.cluster.windowEndDate) || byString(a.cluster.clusterId, b.cluster.clusterId),
    );
  }
  return { trades, reconciliations, clustersByWindow, doubts };
}
