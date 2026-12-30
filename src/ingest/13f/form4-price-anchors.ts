import type {
  Form13fFilingRawInput,
  Form13fForm4PriceAnchorInput,
  Form13fSecurityMappingInput,
  Form4FilingInput,
} from '../../shared/contracts.ts';
import { compareReadings } from '../copies.ts';
import { form4Readings, reconcileForm4Amendments } from '../form4/reconciler.ts';
import { daysBetween, PRIMARY_MAX_DAYS } from './pricing-window.ts';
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

/** Collects reconciled non-derivative purchases and sales independently of officer clusters, as far as every choice of copies gives them. */
export function form4PriceTrades(filings: ReadonlyArray<Form4FilingInput>): Form4PriceTrade[] {
  return form4Readings(filings).flatMap((place) =>
    compareReadings(place, (reading) => new Map(readPriceTrades(reading).map((trade) => [trade.tradeId, trade]))).flatMap(({ agreed }) => agreed ?? []));
}

function readPriceTrades(filings: ReadonlyArray<Form4FilingInput>): Form4PriceTrade[] {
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

const CURRENCY = '(?:(?:US|CA|HK|AU)\\$|[$£€]|(?:USD|CAD|AUD|EUR|GBP|HKD)\\s+)';
const NOMINAL_AMOUNT = `(?:${CURRENCY}\\s*)?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:\\s+(?:USD|CAD|AUD|EUR|GBP|HKD))?`;
const NOMINAL_KIND = '(?:PAR|NOMINAL) VALUE';
const NOMINAL_VALUE = new RegExp(
  `(?:^|[\\s,(])(?:NO PAR VALUE|WITHOUT PAR VALUE|${NOMINAL_KIND}\\s+(?:OF\\s+)?${NOMINAL_AMOUNT}|` +
  `${NOMINAL_AMOUNT}\\s+${NOMINAL_KIND})(?:\\s+PER SHARE)?(?:\\.(?=\\s*\\)?$))?(?=$|[\\s,)])`,
  'g',
);

/** Accepts only recognized equity, class, voting and nominal-value terms. */
function equityClass(title: string): EquityClass | null {
  let remainder = title.normalize('NFKC').toUpperCase().trim().replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s+/g, ' ').replace(NOMINAL_VALUE, ' ').replace(/[(),]/g, ' ');
  let designation: string | null = null;
  let voting: string | null = null;
  let kind: EquityClass['kind'] = null;

  remainder = remainder.replace(/\b(CLASS|CL|SERIES|SER)\s+([A-Z0-9]+(?:\s*-\s*[A-Z0-9]+)*)\b/g, (phrase, marker: string, rawLabel: string) => {
    const label = rawLabel.replace(/\s/g, '');
    if (designation !== null || !/^(?:[A-Z][A-Z0-9]{0,2}|\d+)(?:-\d+)?$/.test(label)) return phrase;
    designation = `${marker === 'CLASS' || marker === 'CL' ? 'class' : 'series'} ${label}`;
    return ' ';
  });
  remainder = remainder.replace(/\b(?:(?:NON|SUBORDINATE|MULTIPLE|SUPER|LIMITED|RESTRICTED)[ -]?)?VOTING\b/g, (phrase) => {
    if (voting !== null) return phrase;
    voting = phrase.replace(/[ -]/g, '');
    return ' ';
  });
  remainder = remainder.replace(/\b(COMMON|COM|ORDINARY|ORD)(?:\s+(?:STOCK|SHARES?|SHS))?\b/g, (phrase, token: string) => {
    if (kind !== null) return phrase;
    kind = token.startsWith('COM') ? 'common' : 'ordinary';
    return ' ';
  });
  if (remainder.trim() || (kind === null && designation === null)) return null;
  return { kind, designation, voting };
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
): Form13fForm4PriceAnchorInput[] {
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

  const results = new Map<string, Form13fForm4PriceAnchorInput>();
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
      results.set(trade.tradeId, {
        securityId,
        issuerCik: trade.issuerCik,
        transDate: trade.transDate,
        transCode: trade.transCode,
        pricePerShare: trade.pricePerShare,
      });
    }
  }
  return [...results.values()];
}
