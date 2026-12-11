/**
 * Resolves a 13F INFOTABLE row to a stable `securityId`.
 *
 * Hygiene: the raw CUSIP is read only inside this module (normalized, hashed and matched); a
 * `ResolvedSecurity` never carries it. Unresolved rows get `unresolved:<cusipHash>`.
 *
 * Priority (first tier with a mapping effective on or before the period wins; within a tier the
 * latest `effectiveDate` wins):
 * 1. 13D/13G XML `<issuerCIK>` / `<issuerCusipNumber>` (`13d_xml`)
 * 2. `company_tickers` (`company_tickers`)
 * 3. 13F `INFOTABLE.FIGI` (`infotable_figi` mappings, then the row's own `figi`)
 * 4. OpenFIGI (`openfigi`: `shareClassFigi` → `compositeFigi` → `figi`)
 * 5. `unresolved:<cusipHash>`
 */
import type {
  Form13fHoldingRawInput,
  Form13fSecurityMappingInput,
  Form13fSecurityMappingSource,
  Form13fSecurityType,
} from '../../shared/contracts.ts';
import { sha256String } from '../../shared/hash.ts';
import { inferSecurityType, type CompanyTickerEntry } from './bulk-tsv-parser.ts';
import { IssuerEvidence, type IssuerEvidenceInputs } from './issuer-evidence.ts';

/** Calendar-quarter label like `2025Q3` (`Form13fQuarterLabelSchema`). */
export type Form13fQuarterLabel = string;

export interface ResolvedSecurity {
  securityId: string;
  mapped: boolean;
  issuerCik: string | null;
  ticker: string | null;
  issuerName: string;
  securityType: Form13fSecurityType;
  source: Form13fSecurityMappingSource;
}

/** Upper-case alphanumerics only, trimmed. */
export function normalizeCusip(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** First 16 hex chars of SHA-256 over the normalized CUSIP. */
export function hashCusip(raw: string): string {
  return sha256String(normalizeCusip(raw)).slice(0, 16);
}

/** Only full identifiers can establish automatically inferred issuer mappings. */
export function validCusipHash(raw: string | null | undefined): string | null {
  const compact = raw?.trim().toUpperCase().replace(/[\s-]/g, '');
  return compact && /^[A-Z0-9]{9}$/.test(compact) ? hashCusip(compact) : null;
}

/** `2026-09-30` → `2026Q3`. */
export function periodToQuarterLabel(periodOfReport: string): Form13fQuarterLabel {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(periodOfReport.trim());
  const month = match ? Number(match[2]) : NaN;
  if (!match || month < 1 || month > 12) throw new Error(`Invalid periodOfReport: ${JSON.stringify(periodOfReport)}`);
  return `${match[1]}Q${Math.ceil(month / 3)}`;
}

/** `2026Q1` → `2025Q4`. */
export function priorQuarterLabel(quarter: Form13fQuarterLabel): Form13fQuarterLabel {
  const match = /^(\d{4})Q([1-4])$/.exec(quarter);
  if (!match) throw new Error(`Invalid quarter label: ${JSON.stringify(quarter)}`);
  const year = Number(match[1]);
  const q = Number(match[2]);
  return q === 1 ? `${year - 1}Q4` : `${year}Q${q - 1}`;
}

/** The identity hash of a holding: `hashCusip(cusip)`, else its `cusipHash`, else a name/class hash. */
export function holdingCusipHash(holding: Pick<Form13fHoldingRawInput, 'cusip' | 'cusipHash' | 'nameOfIssuer' | 'titleOfClass'>): string {
  if (holding.cusip) return hashCusip(holding.cusip);
  if (holding.cusipHash) return holding.cusipHash;
  return sha256String(`nocusip|${holding.nameOfIssuer.trim().toUpperCase()}|${holding.titleOfClass.trim().toUpperCase()}`).slice(0, 16);
}

const TIERS: ReadonlyArray<Exclude<Form13fSecurityMappingSource, 'unresolved'>> = [
  '13d_xml',
  'company_tickers',
  'infotable_figi',
  'openfigi',
];

function latestEffective(candidates: Form13fSecurityMappingInput[]): Form13fSecurityMappingInput | null {
  let best: Form13fSecurityMappingInput | null = null;
  for (const c of candidates) {
    if (
      best === null ||
      c.effectiveDate > best.effectiveDate ||
      (c.effectiveDate === best.effectiveDate && c.securityId < best.securityId)
    ) {
      best = c;
    }
  }
  return best;
}

function hasConflictingIssuers(candidates: Form13fSecurityMappingInput[], effectiveDate: string): boolean {
  return new Set(candidates
    .filter((m) => m.effectiveDate === effectiveDate && m.issuerCik)
    .map((m) => m.issuerCik)).size > 1;
}

/**
 * Indexes dated security mappings by CUSIP hash (raw `cusip` or provided `cusipHash`) and FIGI,
 * and resolves holdings in the fixed priority order. Optional `companyTickers` fill a missing
 * ticker (by issuer CIK) or issuer CIK (by ticker) on a resolved mapping.
 */
export class SecurityResolver {
  private readonly byHash = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly byFigi = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly tickerByCik = new Map<string, string>();
  private readonly ciksByTicker = new Map<string, Set<string>>();
  private readonly evidence: IssuerEvidence;

  constructor(
    mappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
    companyTickers: ReadonlyArray<CompanyTickerEntry> = [],
    evidence: IssuerEvidenceInputs = {},
  ) {
    this.evidence = new IssuerEvidence(companyTickers, evidence);
    for (const mapping of mappings) {
      const hashes = new Set<string>();
      if (mapping.cusip) hashes.add(hashCusip(mapping.cusip));
      if (mapping.cusipHash) hashes.add(mapping.cusipHash);
      for (const hash of hashes) this.push(this.byHash, hash, mapping);
      if (mapping.source === 'infotable_figi') {
        for (const figi of [mapping.figi, mapping.shareClassFigi, mapping.compositeFigi]) {
          if (figi) this.push(this.byFigi, figi.trim().toUpperCase(), mapping);
        }
      }
    }
    // Preserve undated metadata enrichment for existing curated mappings.
    for (const entry of companyTickers) {
      if (entry.observedOn) continue;
      if (!this.tickerByCik.has(entry.cik)) this.tickerByCik.set(entry.cik, entry.ticker);
      const ciks = this.ciksByTicker.get(entry.ticker) ?? new Set<string>();
      ciks.add(entry.cik);
      this.ciksByTicker.set(entry.ticker, ciks);
    }
  }

  private push(map: Map<string, Form13fSecurityMappingInput[]>, key: string, mapping: Form13fSecurityMappingInput) {
    const list = map.get(key) ?? [];
    list.push(mapping);
    map.set(key, list);
  }

  resolve(holding: Form13fHoldingRawInput, periodOfReport: string): ResolvedSecurity {
    const cusipHash = holdingCusipHash(holding);
    const observedHash = holding.cusip
      ? validCusipHash(holding.cusip)
      : holding.cusipHash && /^[0-9a-f]{16}$/.test(holding.cusipHash) ? holding.cusipHash : null;
    const effective = (list: Form13fSecurityMappingInput[] | undefined, source: Form13fSecurityMappingSource) =>
      (list ?? []).filter((m) => m.source === source && m.effectiveDate <= periodOfReport);
    const holdingFigi = holding.figi?.trim().toUpperCase() || null;
    const securityType = holding.securityType ?? inferSecurityType(holding.titleOfClass);

    for (const tier of TIERS) {
      let candidates = effective(this.byHash.get(cusipHash), tier);
      if (tier === 'infotable_figi' && candidates.length === 0 && holdingFigi) {
        candidates = effective(this.byFigi.get(holdingFigi), tier);
      }
      const mapping = latestEffective(candidates);
      if (tier === '13d_xml' && observedHash) {
        const xmlMappings = this.evidence.cusipObservations(observedHash, periodOfReport)
          .map((row) => ({
            ...row,
            securityId: `sec:${row.issuerCik}:${observedHash}`,
            source: tier,
            securityType,
          }));
        const latestXml = latestEffective(xmlMappings);
        const allCandidates = [...candidates, ...xmlMappings];
        const latest = latestEffective(allCandidates);
        if (latest && hasConflictingIssuers(allCandidates, latest.effectiveDate)) break;
        if (latestXml && (mapping === null || (latest === latestXml && latestXml.issuerCik !== mapping.issuerCik))) {
          return this.fromMapping(latestXml, periodOfReport, true);
        }
      }
      if (mapping) {
        if (hasConflictingIssuers(candidates, mapping.effectiveDate)) break;
        return this.fromMapping(mapping, periodOfReport);
      }
      if (tier === 'company_tickers' && observedHash && securityType === 'common_stock') {
        const listing = this.evidence.byExactName(holding.nameOfIssuer, periodOfReport);
        if (listing) {
          return this.fromMapping({
            cusipHash: observedHash,
            securityId: `sec:${listing.cik}:${observedHash}`,
            issuerCik: listing.cik,
            issuerName: listing.title,
            securityType,
            source: tier,
            effectiveDate: listing.observedOn,
          }, periodOfReport, true);
        }
      }
      if (tier === 'infotable_figi' && holdingFigi) {
        return {
          securityId: `figi:${holdingFigi}`,
          mapped: true,
          issuerCik: null,
          ticker: null,
          issuerName: holding.nameOfIssuer,
          securityType: holding.securityType ?? 'other',
          source: 'infotable_figi',
        };
      }
    }
    return {
      securityId: `unresolved:${cusipHash}`,
      mapped: false,
      issuerCik: null,
      ticker: null,
      issuerName: holding.nameOfIssuer,
      securityType: holding.securityType ?? 'other',
      source: 'unresolved',
    };
  }

  private fromMapping(mapping: Form13fSecurityMappingInput, period: string, inferred = false): ResolvedSecurity {
    let issuerCik = mapping.issuerCik ?? null;
    let ticker = mapping.ticker ?? null;
    if (ticker === null && issuerCik !== null) {
      ticker = this.evidence.unambiguousTicker(issuerCik, period) ?? (inferred ? null : this.tickerByCik.get(issuerCik) ?? null);
    }
    if (issuerCik === null && ticker !== null) {
      const symbol = ticker.toUpperCase();
      const ciks = new Set([...(this.ciksByTicker.get(symbol) ?? []), ...this.evidence.ciksByTicker(symbol, period)]);
      if (ciks.size === 1) issuerCik = [...ciks][0]!;
    }
    const preferredFigi =
      mapping.source === 'openfigi' ? (mapping.shareClassFigi ?? mapping.compositeFigi ?? mapping.figi ?? null) : null;
    return {
      securityId: preferredFigi ? `figi:${preferredFigi.trim().toUpperCase()}` : mapping.securityId,
      mapped: true,
      issuerCik,
      ticker,
      issuerName: mapping.issuerName,
      securityType: mapping.securityType,
      source: mapping.source,
    };
  }
}

/** One-shot convenience wrapper around `SecurityResolver`. */
export function resolveHoldingSecurity(
  holding: Form13fHoldingRawInput,
  periodOfReport: string,
  mappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
  companyTickers: ReadonlyArray<CompanyTickerEntry> = [],
): ResolvedSecurity {
  return new SecurityResolver(mappings, companyTickers).resolve(holding, periodOfReport);
}
