import type {
  Form13fFilingRawInput,
  Form13fForm4PriceAnchorInput,
  Form13fSecurityMappingInput,
  Form4AttributedTrade,
} from '../../shared/contracts.ts';
import { daysBetween, PRIMARY_MAX_DAYS } from './gates.ts';
import type { ResolvedSecurity, SecurityResolver } from './security-resolver.ts';

/** Harvests Form 4 observations against the same as-of identity the valuation gates use. */
export function harvestForm4PriceAnchors(
  filings: Iterable<Form13fFilingRawInput>,
  trades: ReadonlyArray<Form4AttributedTrade>,
  resolver: SecurityResolver,
  explicitMappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
): Array<{ tradeId: string; anchor: Form13fForm4PriceAnchorInput }> {
  type PriceTrade = Form4AttributedTrade & { transCode: 'P' | 'S'; pricePerShare: number };
  const priceTrades = trades.filter((t): t is PriceTrade =>
    (t.transCode === 'P' || t.transCode === 'S') && t.supersededByAccession === null &&
    t.pricePerShare !== null && t.pricePerShare > 0,
  );
  if (priceTrades.length === 0) return [];

  const tradedIssuers = new Set(priceTrades.map((t) => t.issuerCik));
  const byPeriod = new Map<string, Map<string, Set<string>>>();
  for (const filing of filings) {
    const period = filing.periodOfReport;
    const byIssuer = byPeriod.get(period) ?? new Map<string, Set<string>>();
    byPeriod.set(period, byIssuer);
    for (const holding of filing.holdings) {
      if (holding.putCall !== null || holding.sshPrnamtType !== 'SH') continue;
      const security = resolver.resolve(holding, period);
      addCommonSecurity(byIssuer, tradedIssuers, security);
    }
  }

  // An effective curated mapping can establish a second class even if no manager holds it this period.
  for (const [period, byIssuer] of byPeriod) {
    for (const mapping of explicitMappings) {
      if (mapping.effectiveDate > period || mapping.securityType !== 'common_stock') continue;
      const security = resolver.resolve({
        cusip: mapping.cusip,
        cusipHash: mapping.cusipHash,
        figi: mapping.figi ?? mapping.shareClassFigi ?? mapping.compositeFigi,
        nameOfIssuer: mapping.issuerName,
        securityType: mapping.securityType,
        titleOfClass: '',
        value: null,
        sshPrnamt: 0,
        sshPrnamtType: 'SH',
        putCall: null,
      }, period);
      addCommonSecurity(byIssuer, tradedIssuers, security);
    }
  }

  const results: Array<{ tradeId: string; anchor: Form13fForm4PriceAnchorInput }> = [];
  for (const trade of priceTrades) {
    let securityId: string | undefined;
    for (const [period, byIssuer] of byPeriod) {
      const ids = byIssuer.get(trade.issuerCik);
      if (!ids || Math.abs(daysBetween(trade.transDate, period)) > PRIMARY_MAX_DAYS) continue;
      const id = ids.values().next().value;
      if (ids.size > 1 || (securityId !== undefined && id !== securityId)) {
        securityId = undefined;
        break;
      }
      securityId = id;
    }
    if (securityId !== undefined) {
      results.push({
        tradeId: trade.tradeId,
        anchor: {
          securityId,
          issuerCik: trade.issuerCik,
          transDate: trade.transDate,
          transCode: trade.transCode,
          pricePerShare: trade.pricePerShare,
        },
      });
    }
  }
  return results;
}

function addCommonSecurity(
  byIssuer: Map<string, Set<string>>,
  tradedIssuers: ReadonlySet<string>,
  security: ResolvedSecurity,
): void {
  const { issuerCik, securityId, securityType } = security;
  if (issuerCik === null || securityType !== 'common_stock' || !tradedIssuers.has(issuerCik)) return;
  const ids = byIssuer.get(issuerCik) ?? new Set<string>();
  ids.add(securityId);
  byIssuer.set(issuerCik, ids);
}
