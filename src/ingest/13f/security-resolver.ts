/**
 * Resolves a 13F INFOTABLE row to a stable `securityId`.
 *
 * Raw CUSIPs stay in ingestion inputs. Automatic identities use a validated CUSIP hash
 * when available, so a newly reported FIGI or issuer does not change the position key.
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
  Form13fFilingRawInput,
  Form13fSecurityMappingInput,
  Form13fSecurityMappingSource,
  Form13fSecurityType,
} from '../../shared/contracts.ts';
import { canonicalJson, sha256String } from '../../shared/hash.ts';
import { inferSecurityType, type CompanyTickerEntry } from './bulk-tsv-parser.ts';
import { IssuerEvidence, issuerNameKey, type IssuerEvidenceInputs } from './issuer-evidence.ts';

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
  /** A FIGI that can refer to this same position in a dated input. */
  referenceFigi?: string;
}

/** Upper-case alphanumerics only, trimmed. */
export function normalizeCusip(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** First 16 hex chars of SHA-256 over the normalized CUSIP. */
export function hashCusip(raw: string): string {
  return sha256String(normalizeCusip(raw)).slice(0, 16);
}

/** Checks the CUSIP check digit before using a raw identifier as issuer evidence. */
export function validCusipHash(raw: string | null | undefined): string | null {
  const compact = raw?.trim().toUpperCase().replace(/[\s-]/g, '');
  if (!compact || !/^[A-Z0-9]{8}\d$/.test(compact) || /^(.)\1{7}/.test(compact)) return null;
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const code = compact.charCodeAt(i);
    const value = (code <= 57 ? code - 48 : code - 55) * (i % 2 + 1);
    sum += Math.floor(value / 10) + value % 10;
  }
  return (10 - sum % 10) % 10 === Number(compact[8]) ? hashCusip(compact) : null;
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
      (c.effectiveDate === best.effectiveDate && (c.securityId < best.securityId ||
        (c.securityId === best.securityId && canonicalJson(c) < canonicalJson(best))))
    ) {
      best = c;
    }
  }
  return best;
}

function declaredFigis(mapping: Form13fSecurityMappingInput): Array<string | null> {
  return [mapping.figi, mapping.shareClassFigi, mapping.compositeFigi]
    .map((figi) => figi?.trim().toUpperCase() || null);
}

function conflictingMappingReferences(winners: ReadonlyArray<Form13fSecurityMappingInput>): boolean {
  return new Set(winners.map((m) => canonicalJson([m.securityId, ...declaredFigis(m)]))).size > 1;
}

function mappingSecurityId(mapping: Form13fSecurityMappingInput, conflictingReferences = false): string {
  const preferred = mapping.shareClassFigi ?? mapping.compositeFigi ?? mapping.figi;
  return mapping.source === 'openfigi' && preferred && !conflictingReferences
    ? `figi:${preferred.trim().toUpperCase()}`
    : mapping.securityId;
}

export interface ExplicitSecurityOwnership {
  exactIds: ReadonlySet<string>;
  byAlias: ReadonlyMap<string, ReadonlySet<string>>;
  ambiguousAliases: ReadonlySet<string>;
}

function hasConflictingIssuers(candidates: Form13fSecurityMappingInput[], effectiveDate: string): boolean {
  return new Set(candidates
    .filter((m) => m.effectiveDate === effectiveDate && m.issuerCik)
    .map((m) => m.issuerCik)).size > 1;
}

function normalizedFigi(holding: Form13fHoldingRawInput): string | null {
  return holding.figi?.trim().toUpperCase() || null;
}

function withFigiReference(
  security: ResolvedSecurity,
  identity: { figi: string | null; ambiguous: boolean },
  explicitFigi?: string | null,
): ResolvedSecurity {
  const declared = explicitFigi?.trim().toUpperCase() || null;
  const figi = identity.figi ?? declared;
  if (!identity.ambiguous && figi !== null &&
      (declared === null || declared === figi) && security.securityId !== `figi:${figi}`) {
    security.referenceFigi = `figi:${figi}`;
  }
  return security;
}

function recordFirstSeen(observations: Map<string, string>, value: string, date: string) {
  const prior = observations.get(value);
  if (prior === undefined || date < prior) observations.set(value, date);
}

function recordAssociation(index: Map<string, Map<string, string>>, key: string, value: string, date: string) {
  const entries = index.get(key) ?? new Map<string, string>();
  recordFirstSeen(entries, value, date);
  index.set(key, entries);
}

function keysAsOf(observations: ReadonlyMap<string, string> | undefined, period: string): string[] {
  const values: string[] = [];
  for (const [key, firstSeen] of observations ?? []) {
    if (firstSeen <= period) values.push(key);
  }
  return values;
}

/** Instrument aliases are indexed separately from dated issuer evidence. */
class HoldingIdentities {
  private readonly figisByHash = new Map<string, Map<string, string>>();
  private readonly hashesByFigi = new Map<string, Map<string, string>>();
  private readonly datedCusipHashes = new Map<string, string>();
  private readonly hashesByRawCusip = new Map<string, string | null>();
  private readonly namesByHash = new Map<string, Map<string, string>>();

  constructor(filings: ReadonlyArray<Form13fFilingRawInput>) {
    for (const filing of filings) {
      for (const holding of filing.holdings) {
        const hash = this.validRawHash(holding.cusip);
        if (!hash) continue;
        recordFirstSeen(this.datedCusipHashes, hash, filing.periodOfReport);
        const figi = normalizedFigi(holding);
        if (figi) {
          recordAssociation(this.figisByHash, hash, figi, filing.periodOfReport);
          recordAssociation(this.hashesByFigi, figi, hash, filing.periodOfReport);
        }
      }
    }
    for (const filing of filings) {
      for (const holding of filing.holdings) {
        const { hash, ambiguous } = this.identify(holding, filing.periodOfReport);
        if (!hash || ambiguous) continue;
        const key = issuerNameKey(holding.nameOfIssuer);
        if (key) recordAssociation(this.namesByHash, hash, key, filing.periodOfReport);
      }
    }
  }

  identify(holding: Form13fHoldingRawInput, period: string) {
    const reportedFigi = normalizedFigi(holding);
    const reportedHash = holding.cusipHash ?? null;
    const dateKnown = reportedHash === null ? undefined : this.datedCusipHashes.get(reportedHash);
    const rawHash = this.validRawHash(holding.cusip) ??
      (holding.cusip === undefined && dateKnown !== undefined && dateKnown <= period ? reportedHash : null);
    const linkedHashes = keysAsOf(reportedFigi ? this.hashesByFigi.get(reportedFigi) : undefined, period);
    const hash = rawHash ??
      (holding.cusip === undefined && linkedHashes.length === 1 ? linkedHashes[0]! : null);
    const figis = keysAsOf(hash ? this.figisByHash.get(hash) : undefined, period);
    const figi = reportedFigi ?? (figis.length === 1 ? figis[0]! : null);
    const hashes = figi === reportedFigi ? linkedHashes : keysAsOf(figi ? this.hashesByFigi.get(figi) : undefined, period);
    const ambiguous = figis.length > 1 || hashes.length > 1 ||
      (reportedFigi !== null && figis.length === 1 && figis[0] !== reportedFigi) ||
      (rawHash !== null && hashes.length === 1 && hashes[0] !== rawHash);
    const securityId = hash ? `cusip:${hash}` : figi && !ambiguous ? `figi:${figi}` : null;
    return { hash, figi, securityId, ambiguous };
  }

  namesAsOf(hash: string, reportedName: string, period: string): Set<string> {
    return new Set([issuerNameKey(reportedName), ...keysAsOf(this.namesByHash.get(hash), period)]);
  }

  private validRawHash(raw: string | undefined): string | null {
    if (raw === undefined) return null;
    const cached = this.hashesByRawCusip.get(raw);
    if (cached !== undefined) return cached;
    const hash = validCusipHash(raw);
    this.hashesByRawCusip.set(raw, hash);
    return hash;
  }
}

/**
 * Indexes dated security mappings by CUSIP hash (raw `cusip` or provided `cusipHash`) and FIGI,
 * and resolves holdings in the fixed priority order. Optional `companyTickers` fill a missing
 * ticker (by issuer CIK) or issuer CIK (by ticker) on a resolved mapping.
 */
export class SecurityResolver {
  private readonly byHash = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly byFigi = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly withoutHash = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly evidence: IssuerEvidence;
  private readonly identities: HoldingIdentities;

  constructor(
    mappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
    companyTickers: ReadonlyArray<CompanyTickerEntry> = [],
    evidence: IssuerEvidenceInputs = {},
    filings: ReadonlyArray<Form13fFilingRawInput> = [],
  ) {
    this.evidence = new IssuerEvidence(companyTickers, evidence);
    this.identities = new HoldingIdentities(filings);
    for (const mapping of mappings) {
      const hashes = new Set<string>();
      if (mapping.cusip) hashes.add(hashCusip(mapping.cusip));
      if (mapping.cusipHash) hashes.add(mapping.cusipHash);
      for (const hash of hashes) this.push(this.byHash, hash, mapping);
      const figis = declaredFigis(mapping).filter((figi): figi is string => figi !== null);
      if (mapping.source === 'infotable_figi') {
        for (const figi of figis) this.push(this.byFigi, figi, mapping);
      }
      if (hashes.size === 0) {
        const identities = mapping.source === 'infotable_figi' && figis.length > 0
          ? figis.map((figi) => `figi:${figi}`)
          : [mapping.securityId];
        for (const id of identities) this.push(this.withoutHash, id, mapping);
      }
    }
  }

  /** Reserves current explicit identifiers even when the mapped instrument has no holdings. */
  explicitOwnershipAsOf(period: string): ExplicitSecurityOwnership {
    const exactIds = new Set<string>();
    const byAlias = new Map<string, Set<string>>();
    const ambiguousAliases = new Set<string>();
    for (const groups of [this.byHash, this.withoutHash]) {
      for (const declarations of groups.values()) {
        const effective = declarations.filter((m) => m.effectiveDate <= period);
        for (const tier of TIERS) {
          const candidates = effective.filter((m) => m.source === tier);
          const latest = latestEffective(candidates);
          if (!latest) continue;
          const winners = candidates.filter((m) => m.effectiveDate === latest.effectiveDate);
          const conflicting = conflictingMappingReferences(winners);
          for (const mapping of winners) {
            const id = mappingSecurityId(mapping, conflicting);
            exactIds.add(id);
            for (const figi of declaredFigis(mapping)) {
              if (!figi) continue;
              const alias = `figi:${figi}`;
              if (conflicting) ambiguousAliases.add(alias);
              const owners = byAlias.get(alias) ?? new Set<string>();
              owners.add(id);
              byAlias.set(alias, owners);
            }
          }
          break;
        }
      }
    }
    return { exactIds, byAlias, ambiguousAliases };
  }

  private push(map: Map<string, Form13fSecurityMappingInput[]>, key: string, mapping: Form13fSecurityMappingInput) {
    const list = map.get(key) ?? [];
    list.push(mapping);
    map.set(key, list);
  }

  resolve(holding: Form13fHoldingRawInput, periodOfReport: string): ResolvedSecurity {
    const identity = this.identities.identify(holding, periodOfReport);
    const { hash: observedHash, securityId: observedId } = identity;
    const cusipHash = holding.cusip
      ? observedHash ?? hashCusip(holding.cusip)
      : holding.cusipHash ?? observedHash ?? holdingCusipHash(holding);
    const canInfer = !identity.ambiguous && observedHash !== null && observedId !== null;
    const effective = (list: Form13fSecurityMappingInput[] | undefined, source: Form13fSecurityMappingSource) =>
      (list ?? []).filter((m) => m.source === source && m.effectiveDate <= periodOfReport);
    const holdingFigi = normalizedFigi(holding);
    const securityType = holding.securityType ?? inferSecurityType(holding.titleOfClass);

    for (const tier of TIERS) {
      let candidates = effective(this.byHash.get(cusipHash), tier);
      if (tier === 'infotable_figi' && candidates.length === 0 && holdingFigi) {
        candidates = effective(this.byFigi.get(holdingFigi), tier);
      }
      const mapping = latestEffective(candidates);
      if (tier === '13d_xml' && canInfer) {
        const xmlMappings = this.evidence.cusipObservations(observedHash, periodOfReport)
          .map((row) => ({
            ...row,
            securityId: observedId,
            source: tier,
            securityType,
          }));
        const latestXml = latestEffective(xmlMappings);
        const allCandidates = [...candidates, ...xmlMappings];
        const latest = latestEffective(allCandidates);
        if (latest && hasConflictingIssuers(allCandidates, latest.effectiveDate)) break;
        if (latestXml && (mapping === null || (latest === latestXml && latestXml.issuerCik !== mapping.issuerCik))) {
          return withFigiReference(this.fromMapping(latestXml, periodOfReport, true), identity);
        }
      }
      if (mapping) {
        if (hasConflictingIssuers(candidates, mapping.effectiveDate)) break;
        const winners = candidates.filter((m) => m.effectiveDate === mapping.effectiveDate);
        const conflicting = conflictingMappingReferences(winners);
        const security = this.fromMapping(mapping, periodOfReport, false, conflicting);
        return conflicting ? security : withFigiReference(security, identity, mapping.figi);
      }
      if (tier === 'company_tickers' && canInfer && securityType === 'common_stock') {
        const names = this.identities.namesAsOf(observedHash, holding.nameOfIssuer, periodOfReport);
        const listing = this.evidence.byExactNames(names, periodOfReport);
        if (listing) {
          return withFigiReference(this.fromMapping({
            cusipHash: observedHash,
            securityId: observedId,
            issuerCik: listing.cik,
            issuerName: listing.title,
            securityType,
            source: tier,
            effectiveDate: listing.observedOn!,
          }, periodOfReport, true), identity);
        }
      }
      if (tier === 'infotable_figi' && identity.figi && !identity.ambiguous && identity.securityId) {
        return withFigiReference({
          securityId: identity.securityId,
          mapped: true,
          issuerCik: null,
          ticker: null,
          issuerName: holding.nameOfIssuer,
          securityType: holding.securityType ?? 'other',
          source: 'infotable_figi',
        }, identity);
      }
    }
    return {
      securityId: identity.securityId ?? `unresolved:${cusipHash}`,
      mapped: false,
      issuerCik: null,
      ticker: null,
      issuerName: holding.nameOfIssuer,
      securityType: holding.securityType ?? 'other',
      source: 'unresolved',
    };
  }

  private fromMapping(
    mapping: Form13fSecurityMappingInput, period: string, inferred = false, conflictingReferences = false,
  ): ResolvedSecurity {
    let issuerCik = mapping.issuerCik ?? null;
    let ticker = mapping.ticker ?? null;
    if (ticker === null && issuerCik !== null) {
      ticker = this.evidence.unambiguousTicker(issuerCik, period, !inferred);
    }
    if (issuerCik === null && ticker !== null) {
      issuerCik = this.evidence.unambiguousCik(ticker.toUpperCase(), period);
    }
    return {
      securityId: mappingSecurityId(mapping, conflictingReferences),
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
