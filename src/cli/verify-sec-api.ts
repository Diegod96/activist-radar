import { z } from 'zod';
import type { AppType } from '../server/app.ts';
import {
  ApiEnvelopeSchema,
  CampaignDetailSchema,
  CampaignsListDataSchema,
  ClustersListDataSchema,
  Form4ClusterDetailSchema,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  TickerPivotDataSchema,
  type Form13fOverlapEdgeSummary,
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
    const base = detail.filings.findIndex((filing) => filing.formType === 'SCHEDULE 13D');
    if (base < 0) continue;
    const evidence = [...detail.currentActiveEvidence, ...detail.historyParagraphs];
    const evidenceIds = new Set(evidence.map((row) => row.id));
    const filings = detail.filings.slice(base);
    const amendments = filings.slice(1);
    const contiguous = amendments.every((filing, index) => filing.formType === 'SCHEDULE 13D/A' && filing.amendmentNo === index + 1);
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

export async function verifyCluster(api: ReleaseApi, issuer: string) {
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
  const evidencedBuyers = new Set(trades
    .filter((trade) => trade.issuerCik === issuer && trade.transCode === 'P' && trade.tradeStatus === 'attributed'
      && trade.supersededByAccession === null && trade.officerCik !== null && thresholdBuyers.has(trade.officerCik))
    .map((trade) => trade.officerCik));
  if (detail.clusterId !== cluster.clusterId || detail.issuerCik !== issuer || detail.window !== '30d'
    || detail.status !== 'verified' || evidencedBuyers.size < 2) {
    throw new Error(`${path} lacks the attributed purchase evidence for its verified cluster.`);
  }
  return { clusterId: cluster.clusterId, detail: `${cluster.clusterId} has purchase evidence for ${evidencedBuyers.size} officers.` };
}

function positiveOverlap(edge: Form13fOverlapEdgeSummary, quarter: string): boolean {
  return edge.quarterLabel === quarter && edge.managerACik !== edge.managerBCik && edge.overlapPct > 0
    && edge.sharedHoldingCount === edge.sharedHoldings.length && edge.managerADenominatorUsd > 0
    && edge.managerBDenominatorUsd > 0;
}

export async function verifyOverlap(api: ReleaseApi, issuer: string, quarters: readonly [string, string]) {
  const [priorQuarter, quarter] = quarters;
  const query = (quarter: string) => api('/api/overlap', OverlapListDataSchema, { quarter, commonStockOnly: 'true' });
  const [prior, current] = await Promise.all([query(priorQuarter), query(quarter)]);
  const diagnostics = [prior, current].map((result, index) => {
    const statuses = result.managers.reduce((counts, manager) => {
      counts.set(manager.status, (counts.get(manager.status) ?? 0) + 1);
      return counts;
    }, new Map<string, number>());
    const breakdown = [...statuses].map(([status, count]) => `${status}=${count}`).join(', ');
    return `${quarters[index]}: ${result.summary.overlapPairs} overlap pair(s), ${breakdown || 'no managers'}`;
  }).join('. ');

  const choice = current.edges.flatMap((edge) => {
    if (!positiveOverlap(edge, quarter)) return [];
    const priorEdge = prior.edges.find((candidate) => positiveOverlap(candidate, priorQuarter)
      && candidate.managerACik === edge.managerACik && candidate.managerBCik === edge.managerBCik);
    const holding = edge.sharedHoldings.find((row) => row.issuerCik === issuer && row.ticker !== null
      && row.minWeightPct > 0 && row.managerADeltaStatus === 'held' && row.managerBDeltaStatus === 'held'
      && row.managerAWeightDeltaBps !== null && row.managerBWeightDeltaBps !== null
      && priorEdge?.sharedHoldings.some((p) => p.securityId === row.securityId && p.issuerCik === issuer && p.minWeightPct > 0));
    return holding && priorEdge ? [{ edge, priorEdge, holding }] : [];
  })[0];

  if (prior.quarter !== priorQuarter || current.quarter !== quarter
    || !prior.availableQuarters.includes(priorQuarter) || !current.availableQuarters.includes(quarter) || !choice) {
    throw new Error(
      `No verified two-quarter 13F overlap with weight deltas for issuer ${issuer}. ${diagnostics}. `
      + 'Check archive/report-quarter alignment, mapped portfolio weights and unit and denominator gates.',
    );
  }

  for (const expected of [choice.priorEdge, choice.edge]) {
    const path = `/api/overlap/edges/${encodeURIComponent(expected.edgeId)}`;
    const detail = await api(path, OverlapEdgeDetailSchema, { commonStockOnly: 'true' });
    if (detail.edge.edgeId !== expected.edgeId || !positiveOverlap(detail.edge, expected.quarterLabel)
      || !detail.edge.sharedHoldings.some((row) => row.securityId === choice.holding.securityId && row.issuerCik === issuer)
      || detail.managerA.managerCik !== expected.managerACik || detail.managerB.managerCik !== expected.managerBCik
      || detail.managerA.status !== 'verified' || detail.managerB.status !== 'verified'
      || ![detail.managerAFilings, detail.managerBFilings].every((filings) => filings.some((filing) => filing.contributing))
      || (expected.quarterLabel === quarter && detail.comparisonPriorQuarter !== priorQuarter)) {
      throw new Error(`${path} did not confirm the overlap, contributing filings and prior-quarter comparison.`);
    }
  }
  const filtered = await api('/api/overlap', OverlapListDataSchema, { issuer, quarter, commonStockOnly: 'true' });
  if (!filtered.edges.some((edge) => edge.edgeId === choice.edge.edgeId)) {
    throw new Error(`Issuer filter for ${issuer} dropped the validated ${quarter} overlap edge.`);
  }
  return {
    managers: [choice.edge.managerACik, choice.edge.managerBCik],
    ticker: choice.holding.ticker,
    detail: `${choice.edge.managerACik} and ${choice.edge.managerBCik} share ${choice.holding.ticker} in both quarters. ${diagnostics}.`,
  };
}

export async function verifyPivot(
  api: ReleaseApi, issuer: string, quarters: readonly [string, string],
  expected: { campaignKey: string; clusterId: string; managers: string[]; ticker: string | null },
) {
  const [priorQuarter, quarter] = quarters;
  const data = await api(`/api/tickers/${issuer}/pivot`, TickerPivotDataSchema, { quarter });
  if (data.issuerCik !== issuer || data.ticker !== expected.ticker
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
  return { detail: `${data.ticker} (${issuer}) returned the same campaign, cluster and two 13F managers for ${quarter}.` };
}
