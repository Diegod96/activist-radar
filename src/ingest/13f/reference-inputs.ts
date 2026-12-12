import type { Form13fForm4PriceAnchorInput, Form13fSplitEventInput } from '../../shared/contracts.ts';
import { daysBetween, PRIMARY_MAX_DAYS } from './pricing-window.ts';
import { periodToQuarterLabel, type ExplicitSecurityOwnership, type ResolvedSecurity } from './security-resolver.ts';

interface PeriodReferences {
  byId: Map<string, { aliases: Set<string>; issuers: Set<string> }>;
  byAlias: Map<string, Set<string>>;
  explicit?: ExplicitSecurityOwnership;
}

/** Exact IDs keep their existing meaning. Only unambiguous aliases can change a reference. */
export class SecurityReferenceIndex {
  private readonly periods = new Map<string, PeriodReferences>();
  private readonly quarterPeriods = new Map<string, Set<string>>();

  constructor(private readonly explicitOwnership?: (period: string) => ExplicitSecurityOwnership) {}

  add(period: string, security: ResolvedSecurity): void {
    let scope = this.periods.get(period);
    if (!scope) {
      scope = { byId: new Map(), byAlias: new Map(), explicit: this.explicitOwnership?.(period) };
      this.periods.set(period, scope);
      const quarter = periodToQuarterLabel(period);
      const periods = this.quarterPeriods.get(quarter) ?? new Set<string>();
      periods.add(period);
      this.quarterPeriods.set(quarter, periods);
    }
    const id = security.securityId;
    const reference = scope.byId.get(id) ?? { aliases: new Set<string>(), issuers: new Set<string>() };
    if (security.issuerCik !== null) reference.issuers.add(security.issuerCik);
    scope.byId.set(id, reference);
    if (security.referenceFigi) {
      const targets = scope.byAlias.get(security.referenceFigi) ?? new Set<string>();
      targets.add(id);
      scope.byAlias.set(security.referenceFigi, targets);
      reference.aliases.add(security.referenceFigi);
    }
  }

  private lookup(period: string, id: string): string | null | undefined {
    const scope = this.periods.get(period);
    if (!scope) return undefined;
    if (scope.byId.has(id) || scope.explicit?.exactIds.has(id)) return id;
    if (scope.explicit?.ambiguousAliases.has(id)) return null;
    const declaredOwners = scope.explicit?.byAlias.get(id);
    const candidates = scope.byAlias.get(id);
    if (!candidates) return declaredOwners?.size ? null : undefined;
    if (candidates.size !== 1) return null;
    const target = candidates.values().next().value!;
    if (declaredOwners && (declaredOwners.size !== 1 || !declaredOwners.has(target))) return null;
    return scope.byId.get(target)!.issuers.size > 1 ? null : target;
  }

  aliasesFor(period: string, id: string): string[] {
    const alternatives = this.periods.get(period)?.byId.get(id)?.aliases ?? [];
    return [...alternatives].filter((alias) => this.lookup(period, alias) === id);
  }

  matchesIssuer(period: string, id: string, cik: string | null | undefined, translated: boolean): boolean {
    const issuers = this.periods.get(period)?.byId.get(id)?.issuers;
    return cik == null || (issuers?.size ? issuers.has(cik) : !translated);
  }

  splitEvents(events: ReadonlyArray<Form13fSplitEventInput>): Form13fSplitEventInput[] {
    return events.map((event) => {
      const targets = new Set([...(this.quarterPeriods.get(event.toQuarter) ?? [])]
        .map((period) => this.lookup(period, event.securityId)));
      const [target] = targets;
      if (targets.size !== 1 || !target || target === event.securityId) return event;

      // A split is applied in its destination quarter. Evidence can first be present there,
      // provided its source quarter has no conflicting effective association.
      for (const period of this.quarterPeriods.get(event.fromQuarter) ?? []) {
        const prior = this.lookup(period, event.securityId);
        if (prior !== undefined && prior !== target) return event;
      }
      return { ...event, securityId: target };
    });
  }
}

/** The two feeds are separate because matching rows have no shared transaction identifier. */
export class PriceAnchorObservations {
  private readonly byId = new Map<string, Form13fForm4PriceAnchorInput[][]>();

  constructor(
    supplied: ReadonlyArray<Form13fForm4PriceAnchorInput>,
    native: ReadonlyArray<Form13fForm4PriceAnchorInput> = [],
  ) {
    for (const feed of [supplied, native]) {
      const byId = new Map<string, Form13fForm4PriceAnchorInput[]>();
      for (const anchor of feed) {
        if ((anchor.transCode !== 'P' && anchor.transCode !== 'S') || !(anchor.pricePerShare > 0)) continue;
        const entries = byId.get(anchor.securityId) ?? [];
        entries.push(anchor);
        byId.set(anchor.securityId, entries);
      }
      for (const [id, entries] of byId) {
        const sources = this.byId.get(id) ?? [];
        sources.push(entries);
        this.byId.set(id, sources);
      }
    }
  }

  pricesFor(securityId: string, period: string, references?: SecurityReferenceIndex): number[] {
    const observations = new Map<string, { price: number; count: number }>();
    for (const id of [securityId, ...(references?.aliasesFor(period, securityId) ?? [])]) {
      for (const source of this.byId.get(id) ?? []) {
        // A source is one feed and one declared identifier. Optional issuer metadata
        // distinguishes copies within that source when only some rows carry it.
        const counts = new Map<string, { signature: string; price: number; count: number }>();
        for (const trade of source) {
          if (Math.abs(daysBetween(trade.transDate, period)) > PRIMARY_MAX_DAYS ||
              (references && !references.matchesIssuer(period, securityId, trade.issuerCik, id !== securityId))) continue;
          const signature = JSON.stringify([trade.transDate, trade.transCode, trade.pricePerShare]);
          const key = JSON.stringify([signature, trade.issuerCik ?? null]);
          const prior = counts.get(key);
          if (prior) prior.count++;
          else counts.set(key, { signature, price: trade.pricePerShare, count: 1 });
        }
        for (const { signature, price, count } of counts.values()) {
          if (count > (observations.get(signature)?.count ?? 0)) observations.set(signature, { price, count });
        }
      }
    }
    return [...observations.values()].flatMap(({ price, count }) => Array<number>(count).fill(price));
  }
}
