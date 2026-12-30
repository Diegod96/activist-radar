/**
 * `SnapshotReaderInterface` over a precomputed `DemoSnapshotPayload`, for the static demo.
 * Filtering, ordering, defaults and null (404) semantics mirror `src/db/snapshot-manager.ts`;
 * `tests/demo/static-reader-parity.test.ts` asserts byte-level API parity. Browser-safe.
 */
import {
  ReleaseEvictedError,
  toOverlapPairs,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignDetailQueryOptions,
  type CampaignsListData,
  type CampaignsQueryOptions,
  type ClusterDetailQueryOptions,
  type ClustersListData,
  type ClustersQueryOptions,
  type Form4ClusterDetail,
  type ManagerHoldingsDetail,
  type ManagerHoldingsQueryOptions,
  type OverlapEdgeDetail,
  type OverlapEdgeDetailQueryOptions,
  type OverlapListData,
  type OverlapQueryOptions,
  type OverviewData,
  type OverviewQueryOptions,
  type SnapshotReaderInterface,
  type TickerPivotData,
  type TickerPivotQueryOptions,
} from '../../shared/contracts.ts';
import {
  managerHoldingsKey,
  overlapEdgeKey,
  overlapVariantKey,
  tickerPivotKey,
  type DemoSnapshotPayload,
} from '../../shared/demo-contract.ts';
import type { GuestRelease } from '../../shared/publication.ts';

/** Case-insensitive substring match with `coalesce(x, '')`. */
const has = (value: string | null, q: string) => (value ?? '').toLowerCase().includes(q);
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

export class StaticSnapshotReader implements SnapshotReaderInterface {
  private readonly payload: DemoSnapshotPayload;

  constructor(payload: DemoSnapshotPayload) {
    this.payload = payload;
  }

  getCurrentInfo(): GuestRelease {
    const { releaseId, builtAt, sourceMode, filingCoverage, servedSequence } = this.payload;
    return { releaseId, builtAt, sourceMode, filingCoverage, servedSequence };
  }

  getReleaseInfo(releaseId: string): GuestRelease | null {
    return releaseId === this.payload.releaseId ? this.getCurrentInfo() : null;
  }

  async getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>> {
    const q = options?.q?.trim().toLowerCase();
    const { summary, items } = this.payload.overview;
    return this.envelope(options?.releaseId, {
      summary,
      items: items.filter(
        (i) =>
          (!q || has(i.ticker, q) || has(i.issuerName, q) || has(i.issuerCik, q) || has(i.headline, q)) &&
          (!options?.pillar || i.pillar === options.pillar) &&
          (!options?.status || i.status === options.status),
      ).slice(0, options?.limit),
    });
  }

  async getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>> {
    const q = options?.q?.trim().toLowerCase();
    const { summary, campaigns } = this.payload.campaigns;
    return this.envelope(options?.releaseId, {
      summary,
      campaigns: campaigns.filter(
        (c) =>
          (!q ||
            has(c.ticker, q) ||
            has(c.issuerName, q) ||
            has(c.issuerCik, q) ||
            has(c.leadActivistName, q) ||
            has(c.campaignKey, q)) &&
          (!options?.uncertaintyState || c.uncertaintyState === options.uncertaintyState) &&
          (options?.hasExhibitWarning !== 'true' || c.exhibitWarnings.length > 0) &&
          (options?.hasExhibitWarning !== 'false' || c.exhibitWarnings.length === 0) &&
          (!options?.extractionStatus || c.extractionStatus === options.extractionStatus) &&
          (!options?.issuer || c.issuerCik === options.issuer),
      ),
    });
  }

  async getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null> {
    return this.envelopeOrNull(options?.releaseId, own(this.payload.campaignDetails, campaignKey));
  }

  async getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>> {
    const window = options?.window ?? '14d';
    const base = this.payload.clustersByWindow[window];
    const q = options?.q?.trim().toLowerCase();
    const title = options?.title?.trim().toLowerCase();
    return this.envelope(options?.releaseId, {
      ...base,
      clusters: base.clusters.filter(
        (c) =>
          (!q ||
            has(c.ticker, q) ||
            has(c.issuerName, q) ||
            has(c.issuerCik, q) ||
            has(JSON.stringify(c.officerTitles), q) ||
            has(c.clusterId, q)) &&
          (!options?.status || c.status === options.status) &&
          (!options?.issuer || c.issuerCik === options.issuer) &&
          (!title || c.officerTitles.some((t) => t.trim().toLowerCase() === title)),
      ),
    });
  }

  async getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null> {
    return this.envelopeOrNull(options?.releaseId, own(this.payload.clusterDetails, clusterId));
  }

  async getOverlap(options?: OverlapQueryOptions): Promise<ApiEnvelope<OverlapListData>> {
    this.checkRelease(options?.releaseId);
    const commonStockOnly = Boolean(options?.commonStockOnly);
    const availableQuarters = this.payload.availableQuarters;
    const quarter = options?.quarter ?? availableQuarters[0] ?? null;
    const variant = quarter === null ? undefined : own(this.payload.overlapByVariant, overlapVariantKey(quarter, commonStockOnly));
    // The full pairs: a search reads every shared holding, not only the ones the list shows.
    let edges = (variant?.edges ?? []).map((e) => this.payload.overlapEdgeDetails[overlapEdgeKey(e.edgeId, commonStockOnly)]!.edge);
    let managers = variant?.managers ?? [];

    // Managers whose current (non-exited) positions in this view match a security predicate.
    const holdersMatching = (predicate: (p: ManagerHoldingsDetail['positions'][number]) => boolean) =>
      new Set(
        managers
          .filter((m) =>
            own(this.payload.managerHoldings, managerHoldingsKey(m.managerCik, quarter!, commonStockOnly))?.positions.some(
              (p) => p.deltaStatus !== 'exited' && predicate(p),
            ),
          )
          .map((m) => m.managerCik),
      );

    const q = options?.q?.trim().toLowerCase();
    if (q) {
      const holders = holdersMatching((p) => has(p.ticker, q) || has(p.issuerName, q) || has(p.issuerCik, q));
      edges = edges.filter(
        (e) =>
          has(e.managerAName, q) ||
          has(e.managerACik, q) ||
          has(e.managerBName, q) ||
          has(e.managerBCik, q) ||
          e.sharedHoldings.some((h) => has(h.ticker, q) || has(h.issuerName, q) || has(h.issuerCik, q)),
      );
      managers = managers.filter((m) => has(m.managerName, q) || has(m.managerCik, q) || holders.has(m.managerCik));
    }
    const issuer = options?.issuer;
    if (issuer) {
      const holders = holdersMatching((p) => p.issuerCik === issuer);
      edges = edges.filter((e) => e.sharedHoldings.some((h) => h.issuerCik === issuer));
      managers = managers.filter((m) => holders.has(m.managerCik));
    }

    const verifiedManagers = managers.filter((m) => m.status === 'verified').length;
    return this.envelope(options?.releaseId, {
      quarter,
      availableQuarters,
      commonStockOnly,
      summary: {
        verifiedManagers,
        withheldManagers: managers.length - verifiedManagers,
        overlapPairs: edges.length,
        maxOverlapPct: edges.length > 0 ? Math.max(...edges.map((e) => e.overlapPct)) : null,
        uniqueSharedSecurities: new Set(edges.flatMap((e) => e.sharedHoldings.map((h) => h.securityId))).size,
      },
      ...toOverlapPairs(edges),
      managers,
    });
  }

  async getOverlapEdgeDetail(
    edgeId: string,
    options?: OverlapEdgeDetailQueryOptions,
  ): Promise<ApiEnvelope<OverlapEdgeDetail> | null> {
    return this.envelopeOrNull(options?.releaseId, own(this.payload.overlapEdgeDetails, overlapEdgeKey(edgeId, options?.commonStockOnly)));
  }

  async getManagerHoldings(
    managerCik: string,
    options?: ManagerHoldingsQueryOptions,
  ): Promise<ApiEnvelope<ManagerHoldingsDetail> | null> {
    this.checkRelease(options?.releaseId);
    // Default: the manager's latest quarter (`max(quarter_label)`; YYYYQn sorts lexically).
    const quarter =
      options?.quarter ??
      Object.keys(this.payload.managerHoldings)
        .filter((key) => key.startsWith(`${managerCik}|`))
        .map((key) => key.split('|')[1]!)
        .sort()
        .at(-1);
    if (!quarter) return null;
    return this.envelopeOrNull(
      options?.releaseId,
      own(this.payload.managerHoldings, managerHoldingsKey(managerCik, quarter, options?.commonStockOnly)),
    );
  }

  async getTickerPivot(issuerCik: string, options?: TickerPivotQueryOptions): Promise<ApiEnvelope<TickerPivotData> | null> {
    this.checkRelease(options?.releaseId);
    const exact = own(this.payload.tickerPivots, tickerPivotKey(issuerCik, options?.quarter));
    if (exact || !options?.quarter) return this.envelopeOrNull(options?.releaseId, exact);
    // A quarter with no 13F rows for this issuer: the quarter-independent pillars still answer.
    const base = own(this.payload.tickerPivots, tickerPivotKey(issuerCik));
    if (!base || (base.form4Clusters.length === 0 && base.campaigns13d.length === 0)) return null;
    const pick = (...values: Array<string | null | undefined>) => values.find((v): v is string => typeof v === 'string') ?? null;
    return this.envelope(options.releaseId, {
      ...base,
      issuerName: pick(base.campaigns13d[0]?.issuerName, base.form4Clusters[0]?.issuerName),
      ticker: pick(...base.campaigns13d.map((c) => c.ticker), ...base.form4Clusters.map((c) => c.ticker)),
      f13Holders: [],
    });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private checkRelease(releaseId: string | undefined): void {
    if (releaseId && releaseId !== this.payload.releaseId) throw new ReleaseEvictedError(releaseId, this.payload.releaseId);
  }

  private envelope<T>(releaseId: string | undefined, data: T): ApiEnvelope<T> {
    this.checkRelease(releaseId);
    return { releaseId: this.payload.releaseId, builtAt: this.payload.builtAt, data };
  }

  private envelopeOrNull<T>(releaseId: string | undefined, data: T | undefined): ApiEnvelope<T> | null {
    this.checkRelease(releaseId);
    return data === undefined ? null : this.envelope(releaseId, data);
  }
}
