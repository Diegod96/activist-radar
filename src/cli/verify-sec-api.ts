import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isCampaignAmendment } from '../ingest/13d/amendment.ts';
import { EX_99_DOC_TYPE_REGEX } from '../ingest/13d/exhibit-discovery.ts';
import {
  DEFAULT_MIN_BUYER_USD,
  DEFAULT_MIN_CLUSTER_USD,
  DEFAULT_MIN_DISTINCT_OFFICERS,
  roundUsd,
  summarizeOfficers,
} from '../ingest/form4/clusters.ts';
import type { AppType } from '../server/app.ts';
import {
  ApiEnvelopeSchema,
  CampaignDetailSchema,
  CampaignsListDataSchema,
  ClustersListDataSchema,
  Form4ClusterDetailSchema,
  ManagerHoldingsDetailSchema,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  TickerPivotDataSchema,
  type Form13fOverlapEdgeSummary,
  type Form13fSharedHolding,
  type ManagerHoldingsDetail,
  type OverlapPair,
} from '../shared/contracts.ts';

export function releaseApi(app: Pick<AppType, 'request'>, releaseId: string, builtAt: string) {
  return async <T extends z.ZodType>(path: string, schema: T, filters: Record<string, string> = {}): Promise<z.output<T>> => {
    const query = new URLSearchParams({ ...filters, releaseId });
    const response = await app.request(`${path}?${query}`);
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status} for release ${releaseId}.`);
    const envelope = ApiEnvelopeSchema(z.unknown()).safeParse(await response.json());
    if (!envelope.success) throw new Error(`${path} returned an invalid release envelope.`);
    if (envelope.data.releaseId !== releaseId || envelope.data.builtAt !== builtAt) {
      throw new Error(`${path} returned a different snapshot than release ${releaseId}.`);
    }
    const parsed = schema.safeParse(envelope.data.data);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`${path} returned an invalid payload at ${issue.path.join('.')}: ${issue.message}`);
    }
    return parsed.data;
  };
}

type ReleaseApi = ReturnType<typeof releaseApi>;

export async function verifyCampaign(api: ReleaseApi, issuer: string) {
  const list = await api('/api/campaigns', CampaignsListDataSchema, { issuer });
  if (list.campaigns.length === 0) {
    throw new Error(`No Schedule 13D campaigns for issuer ${issuer}. Check the seed CIK, index quarters and filing limit.`);
  }

  let resolvedCampaigns = 0;
  const exhibitStates = new Set<string>();
  for (const summary of list.campaigns) {
    const path = `/api/campaigns/${encodeURIComponent(summary.campaignKey)}`;
    const detail = await api(path, CampaignDetailSchema);
    if (detail.campaign.issuerCik !== issuer || detail.campaign.campaignKey !== summary.campaignKey) {
      throw new Error(`${path} returned a different campaign or issuer.`);
    }
    const base = detail.filings.findLastIndex((filing) => !isCampaignAmendment(filing));
    if (base < 0) continue;
    const evidence = [...detail.currentActiveEvidence, ...detail.historyParagraphs];
    const evidenceIds = new Set(evidence.map((row) => row.id));
    const filings = detail.filings.slice(base);
    const amendments = filings.slice(1);
    const contiguous = amendments.every((filing, index) => filing.amendmentNo === index + 1);
    const resolved = contiguous && detail.campaign.uncertaintyState === 'certain'
      ? amendments.find((filing) => {
        const transition = detail.transitions.find((candidate) => candidate.accession === filing.accession);
        return transition && transition.uncertaintyStateAfter === 'certain'
          && (transition.addedParagraphIds.length > 0 || transition.supersededParagraphIds.length > 0)
          && [...transition.addedParagraphIds, ...transition.supersededParagraphIds].every((id) => evidenceIds.has(id));
      }) : undefined;
    if (resolved) resolvedCampaigns++;
    for (const filing of filings) {
      for (const exhibit of filing.exhibits) {
        if (!EX_99_DOC_TYPE_REGEX.test(exhibit.docType)) continue;
        exhibitStates.add(exhibit.parseQuality);
        if (resolved && exhibit.parseState === 'clean' && exhibit.blockCount > 0
          && evidence.some((p) => p.filingAccession === filing.accession && p.exhibitSeq === exhibit.sequence
            && p.sourceKind !== 'item4' && p.edgarUrl === exhibit.edgarUrl && p.text.trim() !== '')) {
          return {
            campaignKey: summary.campaignKey,
            detail: `${summary.campaignKey} resolved amendment ${resolved.accession} and cited exhibit ${filing.accession}/${exhibit.sequence}.`,
          };
        }
      }
    }
  }
  throw new Error(
    `No campaign for ${issuer} has a base 13D, a resolved amendment with paragraph changes and a clean EX-99 exhibit. `
    + `Campaigns with resolved amendments: ${resolvedCampaigns}. Exhibit quality: ${[...exhibitStates].join(', ') || 'none'}. `
    + 'Choose quarters covering the base and amendment, and an exhibit with usable local text.',
  );
}

export async function verifyCluster(api: ReleaseApi, issuer: string, selectedAccessions: ReadonlySet<string>) {
  const { clusters } = await api('/api/clusters', ClustersListDataSchema, { issuer, window: '30d' });
  const cluster = clusters.find((row) => row.issuerCik === issuer && row.status === 'verified');
  if (!cluster) {
    const withheld = clusters.filter((row) => row.status === 'withheld');
    const reasons = [...new Set(withheld.flatMap((row) => row.withheldReasons))].join(', ');
    throw new Error(
      `No verified 30-day Form 4 cluster for ${issuer} (${clusters.length} returned, ${withheld.length} withheld`
      + `${reasons ? `: ${reasons}` : ''}). Choose a quarter containing qualifying officer purchases.`,
    );
  }
  const path = `/api/clusters/${encodeURIComponent(cluster.clusterId)}`;
  const { cluster: detail, officers, trades } = await api(path, Form4ClusterDetailSchema);
  const thresholdBuyers = new Set(officers.filter((officer) => officer.meetsBuyerThreshold).map((officer) => officer.officerCik));
  const selectedPurchases = trades.filter((trade) => selectedAccessions.has(trade.accession)
    && trade.issuerCik === issuer && trade.transCode === 'P' && trade.supersededByAccession === null
    && trade.transDate >= detail.windowStartDate && trade.transDate <= detail.windowEndDate);
  const evidencedBuyers = summarizeOfficers(selectedPurchases, DEFAULT_MIN_BUYER_USD)
    .filter((officer) => officer.meetsBuyerThreshold && thresholdBuyers.has(officer.officerCik));
  const selectedUsd = roundUsd(evidencedBuyers.reduce((total, officer) => total + officer.totalUsd, 0));
  if (detail.clusterId !== cluster.clusterId || detail.issuerCik !== issuer || detail.window !== '30d'
    || detail.status !== 'verified' || evidencedBuyers.length < DEFAULT_MIN_DISTINCT_OFFICERS || selectedUsd < DEFAULT_MIN_CLUSTER_USD) {
    throw new Error(`${path} lacks qualifying purchases from the selected Form 4 sample (qualifying officers ${evidencedBuyers.length}, purchase total ${selectedUsd} USD). Check the cluster quarter and filing limit.`);
  }
  return { clusterId: cluster.clusterId, detail: `${cluster.clusterId} has selected-sample purchase evidence for ${evidencedBuyers.length} officers.` };
}

function positiveOverlap(edge: Form13fOverlapEdgeSummary, quarter: string): boolean {
  return edge.quarterLabel === quarter && edge.managerACik !== edge.managerBCik && edge.overlapPct > 0
    && edge.sharedHoldingCount === edge.sharedHoldings.length && edge.managerADenominatorUsd > 0
    && edge.managerBDenominatorUsd > 0 && edge.sharedHoldings.every((row) => row.securityType === 'common_stock');
}

function findCommonHolding(edge: Form13fOverlapEdgeSummary, issuer: string, securityId: string) {
  return edge.sharedHoldings.find((row) => row.securityType === 'common_stock' && row.issuerCik === issuer
    && row.securityId === securityId && hasPositiveWeights(row));
}

function hasPositiveWeights(holding: Form13fSharedHolding): boolean {
  const { managerAWeightPct, managerBWeightPct, minWeightPct } = holding;
  return managerAWeightPct > 0 && managerBWeightPct > 0 && minWeightPct > 0
    && minWeightPct === Math.min(managerAWeightPct, managerBWeightPct);
}

/** Whether a manager's own portfolio reports the numbers that the pair shows for that side of a shared holding. */
function sameManagerMetrics(holding: Form13fSharedHolding, side: 'A' | 'B', { positions }: ManagerHoldingsDetail): boolean {
  return positions.some((row) => row.securityId === holding.securityId
    && row.weightPct === holding[`manager${side}WeightPct`]
    && row.deltaStatus === holding[`manager${side}DeltaStatus`]
    && row.shareDeltaPct === holding[`manager${side}ShareDeltaPct`]
    && row.weightDeltaBps === holding[`manager${side}WeightDeltaBps`]);
}

export async function verifyOverlap(
  api: ReleaseApi, issuer: string, quarters: readonly [string, string],
  priceIssuers?: readonly [readonly string[], readonly string[]],
) {
  const [priorQuarter, quarter] = quarters;
  const query = (quarter: string) => api('/api/overlap', OverlapListDataSchema, { quarter, commonStockOnly: 'true' });
  const [prior, current] = await Promise.all([query(priorQuarter), query(quarter)]);
  if (!prior.commonStockOnly || !current.commonStockOnly) {
    throw new Error('The 13F overlap API did not honor the common-stock-only scope.');
  }
  const diagnostics = [prior, current].map((result, index) => {
    const statuses = result.managers.reduce((counts, manager) => {
      counts.set(manager.status, (counts.get(manager.status) ?? 0) + 1);
      return counts;
    }, new Map<string, number>());
    const breakdown = [...statuses].map(([status, count]) => `${status}=${count}`).join(', ');
    return `${quarters[index]}: ${result.summary.overlapPairs} overlap pair(s), ${breakdown || 'no managers'}`;
  }).join('. ');

  // The list names only the top holdings of a pair, so the search for a witness reads each pair, and stops at the first one.
  const readPair = async (pair: OverlapPair) => {
    const path = `/api/overlap/edges/${encodeURIComponent(pair.edgeId)}`;
    return { pair, path, detail: await api(path, OverlapEdgeDetailSchema, { commonStockOnly: 'true' }) };
  };
  const findWitness = async () => {
    for (const pair of current.edges) {
      const priorPair = prior.edges.find((candidate) => candidate.managerACik === pair.managerACik && candidate.managerBCik === pair.managerBCik);
      if (!priorPair) continue;
      const [now, before] = await Promise.all([readPair(pair), readPair(priorPair)]);
      if (!positiveOverlap(now.detail.edge, quarter) || !positiveOverlap(before.detail.edge, priorQuarter)) continue;
      for (const holding of now.detail.edge.sharedHoldings) {
        if (holding.securityType !== 'common_stock' || holding.issuerCik !== issuer || !hasPositiveWeights(holding)
          || holding.managerADeltaStatus !== 'held' || holding.managerBDeltaStatus !== 'held'
          || holding.managerAShareDeltaPct === null || holding.managerBShareDeltaPct === null
          || holding.managerAWeightDeltaBps === null || holding.managerBWeightDeltaBps === null) continue;
        const priorHolding = findCommonHolding(before.detail.edge, issuer, holding.securityId);
        if (priorHolding) return { holding, now: { ...now, holding }, before: { ...before, holding: priorHolding } };
      }
    }
  };
  const choice = await findWitness();

  if (prior.quarter !== priorQuarter || current.quarter !== quarter
    || !prior.availableQuarters.includes(priorQuarter) || !current.availableQuarters.includes(quarter) || !choice) {
    throw new Error(
      `No verified two-quarter 13F overlap with share and weight deltas for issuer ${issuer}. ${diagnostics}. `
      + 'Check archive/report-quarter alignment, mapped portfolio weights and unit and denominator gates.',
    );
  }

  for (const [index, quarterLabel, { pair, path, detail, holding }] of [
    [0, priorQuarter, choice.before], [1, quarter, choice.now],
  ] as const) {
    const [managerA, managerB] = await Promise.all([pair.managerACik, pair.managerBCik].map((cik) =>
      api(`/api/overlap/managers/${cik}`, ManagerHoldingsDetailSchema, { quarter: quarterLabel, commonStockOnly: 'true' }))) as
      [ManagerHoldingsDetail, ManagerHoldingsDetail];
    if (detail.edge.edgeId !== pair.edgeId || detail.edge.overlapPct !== pair.overlapPct
      || detail.edge.managerACik !== pair.managerACik || detail.edge.managerBCik !== pair.managerBCik
      || !sameManagerMetrics(holding, 'A', managerA) || !sameManagerMetrics(holding, 'B', managerB)
      || detail.managerA.managerCik !== pair.managerACik || detail.managerB.managerCik !== pair.managerBCik
      || detail.managerA.status !== 'verified' || detail.managerB.status !== 'verified'
      || ![detail.managerAFilings, detail.managerBFilings].every((filings) => filings.some((filing) => filing.contributing))
      || (index === 1 && detail.comparisonPriorQuarter !== priorQuarter)) {
      throw new Error(`${path} did not confirm the same common-stock holding, weights, deltas, contributing filings and quarter comparison.`);
    }
    if (priceIssuers) {
      for (const [cik, holdings] of [[pair.managerACik, managerA], [pair.managerBCik, managerB]] as const) {
        if (!holdings.commonStockOnly || holdings.manager.managerCik !== cik || holdings.manager.quarterLabel !== quarterLabel
          || holdings.manager.status !== 'verified' || !holdings.positions.some((row) => row.issuerCik !== null
            && priceIssuers[index].includes(row.issuerCik) && row.mapped && row.securityType === 'common_stock'
            && row.weightPct !== null && row.weightPct > 0 && row.deltaStatus !== 'exited')) {
          throw new Error(`${cik} has no verified ${quarterLabel} common-stock position matching the dated Form 4 price issuers. Choose price issuers held by both managers.`);
        }
      }
    }
    const filtered = await api('/api/overlap', OverlapListDataSchema, { issuer, quarter: quarterLabel, commonStockOnly: 'true' });
    if (!filtered.commonStockOnly || filtered.quarter !== quarterLabel
      || !filtered.edges.some((edge) => isDeepStrictEqual(edge, pair))) {
      throw new Error(`Issuer filter for ${issuer} did not return the same ${quarterLabel} manager pair, overlap and top holdings.`);
    }
  }
  return {
    managers: [choice.now.pair.managerACik, choice.now.pair.managerBCik],
    ticker: choice.holding.ticker,
    detail: `${choice.now.pair.managerACik} and ${choice.now.pair.managerBCik} share ${choice.holding.ticker ?? issuer} in both quarters. ${diagnostics}.`,
  };
}

export async function verifyPivot(
  api: ReleaseApi, issuer: string, quarters: readonly [string, string],
  expected: { campaignKey: string; clusterId: string; managers: string[]; ticker: string | null },
) {
  const [priorQuarter, quarter] = quarters;
  const data = await api(`/api/tickers/${issuer}/pivot`, TickerPivotDataSchema, { quarter });
  if (data.issuerCik !== issuer || (data.ticker !== null && expected.ticker !== null && data.ticker !== expected.ticker)
    || !data.campaigns13d.some((row) => row.issuerCik === issuer && row.campaignKey === expected.campaignKey)
    || !data.form4Clusters.some((row) => row.issuerCik === issuer && row.clusterId === expected.clusterId && row.status === 'verified')
    || !expected.managers.every((cik) => data.f13Holders.some((row) => row.managerCik === cik && row.quarterLabel === quarter
      && row.status === 'verified' && row.deltaStatus === 'held' && row.comparisonPriorQuarter === priorQuarter
      && row.weightPct !== null && row.weightPct > 0 && row.weightDeltaBps !== null))) {
    throw new Error(
      `Pivot for ${issuer} did not join the validated campaign, cluster and both 13F managers `
      + `(${data.campaigns13d.length} campaigns, ${data.form4Clusters.length} clusters, ${data.f13Holders.length} holders).`,
    );
  }
  return { detail: `${data.ticker ?? issuer} returned the same campaign, cluster and two 13F managers for ${quarter}.` };
}
