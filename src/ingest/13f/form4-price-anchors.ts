import type {
  Form13fFilingRawInput,
  Form13fForm4PriceAnchorInput,
  Form13fSecurityMappingInput,
  Form4FilingInput,
} from '../../shared/contracts.ts';
import { reconcileForm4Amendments } from '../form4/reconciler.ts';
import { daysBetween, PRIMARY_MAX_DAYS } from './gates.ts';
import type { ResolvedSecurity, SecurityResolver } from './security-resolver.ts';

export interface Form4PriceTrade {
  tradeId: string;
  issuerCik: string;
  transDate: string;
  transCode: 'P' | 'S';
  pricePerShare: number;
  securityTitle: string;
}

function priceCode(code: string): 'P' | 'S' | null {
  const normalized = code.trim().toUpperCase();
  return normalized === 'P' || normalized === 'S' ? normalized : null;
}

/** Collects reconciled non-derivative purchases and sales independently of officer clusters. */
export function form4PriceTrades(filings: ReadonlyArray<Form4FilingInput>): Form4PriceTrade[] {
  const { lines } = reconcileForm4Amendments(filings, (line) => priceCode(line.transCode) !== null);
  return filings.flatMap((filing) => filing.transactions.flatMap((tx) => {
    const recon = lines.get(tx.lineId);
    const transCode = priceCode(tx.transCode);
    if (!recon || recon.action === 'withheld_ambiguous_amendment' || recon.supersededByAccession !== null ||
        !transCode || tx.shares <= 0 || tx.pricePerShare === null || tx.pricePerShare <= 0 || !tx.securityTitle) return [];
    return [{
      tradeId: tx.lineId,
      issuerCik: filing.issuerCik,
      transDate: tx.transDate,
      transCode,
      pricePerShare: tx.pricePerShare,
      securityTitle: tx.securityTitle,
    }];
  }));
}

interface EquityClass {
  kind: 'common' | 'ordinary' | null;
  designation: string | null;
  voting: string | null;
}

function equityClass(title: string): EquityClass | null {
  const source = title.normalize('NFKC').toUpperCase().replace(/[\u2010-\u2015]/g, '-').trim();
  const words = source.replace(/[^A-Z0-9]+/g, ' ');
  if (/\b(?:PFD|PREF\w*|ADR|ADS|DEPOSITARY|ETF|FUND|TRUST|UNITS?|WARRANTS?|RIGHTS?|OPTIONS?|NOTES?|BONDS?|CONVERTIBLE|SUBCLASS|SUBSERIES|TRANCHE)\b/.test(words)) {
    return null;
  }
  const common = /\b(?:COMMON|COM)\b/.test(words);
  const ordinary = /\b(?:ORDINARY|ORD)\b/.test(words);
  if (common && ordinary) return null;
  // Read the class from the original punctuation before normalizing the descriptive words.
  const classMarkers = source.match(/\b(?:CLASS|CL|SERIES|SER)\b/g) ?? [];
  const classes = [...source.matchAll(/\b(CLASS|CL|SERIES|SER)\s+([A-Z0-9]+(?:\s*-\s*[A-Z0-9]+)*)\b/g)];
  if (classMarkers.length !== classes.length || (classes.length > 0 && /\b(?:AND|OR)\b/.test(words))) return null;
  const designations = new Set<string>();
  for (const match of classes) {
    const label = match[2]!.replace(/\s/g, '');
    const after = source.slice(match.index + match[0].length).replace(/^[\s,)]*/, '');
    if (!label.split('-').every((part) => /^(?:[A-Z][A-Z0-9]{0,2}|\d+)$/.test(part)) ||
        (after && !/^(?:COM|COMMON|ORD|ORDINARY|STOCK|SHARES?|SHS|PAR|(?:(?:NON|SUBORDINATE|MULTIPLE|SUPER|LIMITED|RESTRICTED)[ -]?)?VOTING)\b/.test(after))) {
      return null;
    }
    const kind = match[1] === 'CLASS' || match[1] === 'CL' ? 'class' : 'series';
    designations.add(`${kind} ${label}`);
  }
  if (designations.size > 1 || (!common && !ordinary && classes[0]?.[0] !== source)) return null;
  const voting = words.match(/\b(?:(?:NON|SUBORDINATE|MULTIPLE|SUPER|LIMITED|RESTRICTED) ?)?VOTING\b/g) ?? [];
  if (voting.length > 1) return null;
  return {
    kind: common ? 'common' : ordinary ? 'ordinary' : null,
    designation: designations.values().next().value ?? null,
    voting: voting[0]?.replace(/ /g, '') ?? null,
  };
}

type ClassesBySecurity = Map<string, Map<string, EquityClass | null>>;
type CommonClassesByIssuer = Map<string, ClassesBySecurity>;

function addCommonSecurity(
  byIssuer: CommonClassesByIssuer,
  tradedIssuers: ReadonlySet<string>,
  security: ResolvedSecurity,
  title: string,
  curated = false,
): void {
  const { issuerCik, securityId, securityType } = security;
  if (issuerCik === null || securityType !== 'common_stock' || !tradedIssuers.has(issuerCik)) return;
  const ids = byIssuer.get(issuerCik) ?? new Map<string, Map<string, EquityClass | null>>();
  if (curated && ids.has(securityId)) return;
  const classes = ids.get(securityId) ?? new Map<string, EquityClass | null>();
  const instrument = equityClass(title);
  classes.set(JSON.stringify(instrument), instrument);
  ids.set(securityId, classes);
  byIssuer.set(issuerCik, ids);
}

function compatibleSecurityId(classesById: ClassesBySecurity, trade: EquityClass): string | null {
  const multiClass = classesById.size > 1;
  if (multiClass && trade.designation === null && trade.voting === null) return null;
  const matches = new Set<string>();
  for (const [id, classes] of classesById) {
    // An unidentified instrument can be the same class as the trade or as a known class.
    if (multiClass && [...classes.values()].some((instrument) => !instrument?.designation && !instrument?.voting)) return null;
    if ([...classes.values()].every((instrument) =>
      instrument !== null && instrument.designation === trade.designation && instrument.voting === trade.voting &&
      (instrument.kind === null || instrument.kind === trade.kind),
    )) matches.add(id);
  }
  return matches.size === 1 ? matches.values().next().value! : null;
}

/** Harvests Form 4 observations against the same as-of identity the valuation gates use. */
export function harvestForm4PriceAnchors(
  filings: ReadonlyArray<Form13fFilingRawInput>,
  trades: ReadonlyArray<Form4PriceTrade>,
  resolver: SecurityResolver,
  explicitMappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
): Array<{ tradeId: string; anchor: Form13fForm4PriceAnchorInput }> {
  if (trades.length === 0) return [];
  const tradedIssuers = new Set(trades.map((t) => t.issuerCik));
  const byPeriod = new Map<string, CommonClassesByIssuer>();
  for (const filing of filings) {
    const period = filing.periodOfReport;
    const byIssuer = byPeriod.get(period) ?? new Map();
    byPeriod.set(period, byIssuer);
    for (const holding of filing.holdings) {
      if (holding.putCall !== null || holding.sshPrnamtType !== 'SH') continue;
      addCommonSecurity(byIssuer, tradedIssuers, resolver.resolve(holding, period), holding.titleOfClass);
    }
  }

  // Effective curated mappings can identify a competing class even if it is not held this period.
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
      addCommonSecurity(byIssuer, tradedIssuers, security, '', true);
    }
  }

  const results: Array<{ tradeId: string; anchor: Form13fForm4PriceAnchorInput }> = [];
  for (const trade of trades) {
    const instrument = equityClass(trade.securityTitle);
    if (!instrument?.kind) continue;

    let securityId: string | null = null;
    for (const [period, byIssuer] of byPeriod) {
      const classes = byIssuer.get(trade.issuerCik);
      if (!classes || Math.abs(daysBetween(trade.transDate, period)) > PRIMARY_MAX_DAYS) continue;
      const id = compatibleSecurityId(classes, instrument);
      if (id === null || (securityId !== null && id !== securityId)) {
        securityId = null;
        break;
      }
      securityId = id;
    }
    if (securityId !== null) {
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
