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

function effectiveWinners(
  candidates: ReadonlyArray<Form13fSecurityMappingInput>,
  period: string,
  source?: Form13fSecurityMappingSource,
): Form13fSecurityMappingInput[] {
  for (const tier of source === undefined ? TIERS : [source]) {
    const effective = candidates.filter((m) => m.source === tier && m.effectiveDate <= period);
    const latest = latestEffective(effective);
    if (latest) return effective.filter((m) => m.effectiveDate === latest.effectiveDate);
  }
  return [];
}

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

function normalizeReportedHash(value: string | undefined): string | null {
  const hash = value?.trim().toLowerCase();
  return hash && /^[0-9a-f]{16}$/.test(hash) ? hash : null;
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
  private readonly reportedFigisByHash = new Map<string, Map<string, string>>();
  private readonly reportedHashesByFigi = new Map<string, Map<string, string>>();
  private readonly datedCusipHashes = new Map<string, string>();
  private readonly hashesByRawCusip = new Map<string, string | null>();
  private readonly namesByHash = new Map<string, Map<string, string>>();

  constructor(
    filings: ReadonlyArray<Form13fFilingRawInput>,
    private readonly acceptsPair: (hash: string, figi: string, period: string) => boolean,
  ) {
    for (const filing of filings) {
      for (const holding of filing.holdings) {
        const hash = this.validRawHash(holding.cusip);
        const reported = normalizeReportedHash(holding.cusipHash);
        const figi = normalizedFigi(holding);
        if (!holding.cusip && reported && figi) {
          recordAssociation(this.reportedFigisByHash, reported, figi, filing.periodOfReport);
          recordAssociation(this.reportedHashesByFigi, figi, reported, filing.periodOfReport);
        }
        if (holding.cusipHash !== undefined && reported !== hash) continue;
        if (!hash) continue;
        recordFirstSeen(this.datedCusipHashes, hash, filing.periodOfReport);
        if (figi) {
          recordAssociation(this.figisByHash, hash, figi, filing.periodOfReport);
          recordAssociation(this.hashesByFigi, figi, hash, filing.periodOfReport);
        }
      }
    }
    for (const filing of filings) {
      for (const holding of filing.holdings) {
        const { issuerEvidenceHash, ambiguous } = this.identify(holding, filing.periodOfReport);
        if (!issuerEvidenceHash || ambiguous) continue;
        const key = issuerNameKey(holding.nameOfIssuer);
        if (key) recordAssociation(this.namesByHash, issuerEvidenceHash, key, filing.periodOfReport);
      }
    }
  }

  identify(holding: Form13fHoldingRawInput, period: string) {
    const reportedFigi = normalizedFigi(holding);
    const reportedHash = normalizeReportedHash(holding.cusipHash);
    const rawHash = this.validRawHash(holding.cusip);
    const linkedHashes = keysAsOf(reportedFigi ? this.hashesByFigi.get(reportedFigi) : undefined, period);
    const hash = rawHash ?? (!holding.cusip ? reportedHash ?? (linkedHashes.length === 1 ? linkedHashes[0]! : null) : null);
    const rawDate = hash === null ? undefined : this.datedCusipHashes.get(hash);
    // A supplied hash is a stable position key. Only raw, corroborated evidence can authorize issuer inference.
    const issuerEvidenceHash = rawHash ?? (rawDate !== undefined && rawDate <= period ? hash : null);
    const figis = keysAsOf(hash ? this.figisByHash.get(hash) : undefined, period);
    const candidate = reportedFigi ?? (figis.length === 1 ? figis[0]! : null);
    // Check historical associations before they can contribute names, issuer evidence or aliases.
    // A current CUSIP still identifies the position even when its old FIGI has been retired.
    const inferredPair = !reportedFigi || (!rawHash && !reportedHash);
    const figi = inferredPair && hash && candidate && !this.acceptsPair(hash, candidate, period) ? null : candidate;
    if (reportedFigi && !figi) {
      return {
        hash: null, issuerEvidenceHash: null, figi: null, ambiguous: true, conflictingIdentifiers: true,
        securityId: `unresolved:${sha256String(`figi:${reportedFigi}`).slice(0, 16)}`,
      };
    }
    const hashes = figi === reportedFigi ? linkedHashes : keysAsOf(figi ? this.hashesByFigi.get(figi) : undefined, period);
    const otherReportedFigis = keysAsOf(hash ? this.reportedFigisByHash.get(hash) : undefined, period);
    const otherReportedHashes = keysAsOf(figi ? this.reportedHashesByFigi.get(figi) : undefined, period);
    const conflictingIdentifiers = holding.cusipHash !== undefined &&
      (reportedHash === null || (Boolean(holding.cusip) && reportedHash !== rawHash) ||
        linkedHashes.some((linked) => linked !== reportedHash));
    const ambiguous = conflictingIdentifiers || figis.length > 1 || hashes.length > 1 ||
      (reportedFigi !== null && figis.length === 1 && figis[0] !== reportedFigi) ||
      (hash !== null && hashes.length === 1 && hashes[0] !== hash) ||
      (figis.length === 0 && figi !== null && otherReportedFigis.some((other) => other !== figi)) ||
      (hashes.length === 0 && (hash !== null
        ? otherReportedHashes.some((other) => other !== hash)
        : otherReportedHashes.length > 1));
    const securityId = hash ? `cusip:${hash}` : figi && !ambiguous ? `figi:${figi}` : null;
    return { hash, issuerEvidenceHash, figi, securityId, ambiguous, conflictingIdentifiers };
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

interface ResolutionContext {
  holding?: Form13fHoldingRawInput;
  hash: string | null;
  identity: ReturnType<HoldingIdentities['identify']>;
}

interface ResolutionDecision {
  security: ResolvedSecurity;
  declarations?: Form13fSecurityMappingInput[];
}

type HeldContexts = {
  byHash: Map<string, ResolutionContext[]>;
  byFigi: Map<string, ResolutionContext[]>;
};

function append<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const entries = index.get(key);
  if (entries) entries.push(value);
  else index.set(key, [value]);
}

/**
 * Indexes dated security mappings by CUSIP hash (raw `cusip` or provided `cusipHash`) and FIGI,
 * and resolves holdings in the fixed priority order. Optional `companyTickers` fill a missing
 * ticker (by issuer CIK) or issuer CIK (by ticker) on a resolved mapping.
 */
export class SecurityResolver {
  private readonly byHash = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly byFigi = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly byId = new Map<string, Form13fSecurityMappingInput[]>();
  private readonly idWinnersByPeriod = new Map<string, Map<string, Form13fSecurityMappingInput[]>>();
  private readonly hashesByMapping = new Map<Form13fSecurityMappingInput, ReadonlySet<string>>();
  private readonly filingsByPeriod = new Map<string, Form13fFilingRawInput[]>();
  private readonly heldContextsByPeriod = new Map<string, HeldContexts>();
  private readonly evidence: IssuerEvidence;
  private readonly identities: HoldingIdentities;

  constructor(
    mappings: ReadonlyArray<Form13fSecurityMappingInput> = [],
    companyTickers: ReadonlyArray<CompanyTickerEntry> = [],
    evidence: IssuerEvidenceInputs = {},
    filings: ReadonlyArray<Form13fFilingRawInput> = [],
  ) {
    this.evidence = new IssuerEvidence(companyTickers, evidence);
    for (const filing of filings) append(this.filingsByPeriod, filing.periodOfReport, filing);
    for (const mapping of mappings) {
      const hashes = new Set<string>();
      if (mapping.cusip) hashes.add(hashCusip(mapping.cusip));
      if (mapping.cusipHash) hashes.add(normalizeReportedHash(mapping.cusipHash) ?? mapping.cusipHash);
      this.hashesByMapping.set(mapping, hashes);
      append(this.byId, mapping.securityId, mapping);
      for (const hash of hashes) append(this.byHash, hash, mapping);
      const figis = declaredFigis(mapping).filter((figi): figi is string => figi !== null);
      if (mapping.source === 'infotable_figi') {
        for (const figi of figis) append(this.byFigi, figi, mapping);
      }
    }
    this.identities = new HoldingIdentities(filings, (hash, figi, period) => {
      if (!this.byHash.has(hash)) return true;
      const winners = effectiveWinners(this.hashDeclarations(hash, period), period);
      const mapping = latestEffective(winners);
      // A vendor mapping ranks below the reported INFOTABLE pair and cannot retire it.
      if (!mapping || mapping.source === 'openfigi') return true;
      const conflicting = conflictingMappingReferences(winners);
      if (mappingSecurityId(mapping, conflicting) === `figi:${figi}`) return true;
      const declared = declaredFigis(mapping).filter(Boolean);
      return !conflicting && (declared.length === 0 || declared.includes(figi));
    });
  }

  /** Uses the same decisions that resolve holdings, plus declarations for unheld instruments. */
  explicitOwnershipAsOf(period: string): ExplicitSecurityOwnership {
    const exactIds = new Set<string>();
    const reservedIds = new Set<string>();
    const byAlias = new Map<string, Set<string>>();
    const ambiguousAliases = new Set<string>();
    const reserve = (
      winners: ReadonlyArray<Form13fSecurityMappingInput>,
      acceptsAlias: (mapping: Form13fSecurityMappingInput, figi: string) => boolean = () => true,
    ) => {
      const conflicting = conflictingMappingReferences(winners);
      for (const mapping of winners) {
        reservedIds.add(mapping.securityId);
        const id = mappingSecurityId(mapping, conflicting);
        const figis = declaredFigis(mapping).filter((figi): figi is string => figi !== null);
        const active = figis.filter((figi) => acceptsAlias(mapping, figi));
        if (figis.length === 0 || active.length > 0) exactIds.add(id);
        for (const figi of active) {
          const alias = `figi:${figi}`;
          if (conflicting) ambiguousAliases.add(alias);
          const owners = byAlias.get(alias) ?? new Set<string>();
          owners.add(id);
          byAlias.set(alias, owners);
        }
      }
    };
    for (const hash of this.byHash.keys()) {
      reserve(this.activeHashDeclarations(hash, period));
    }
    for (const [id, declarations] of this.byId) {
      const winners = this.idWinners(id, period);
      const hashless = winners.filter((m) => this.hashesByMapping.get(m)!.size === 0);
      if (hashless.length === 0) continue;
      if (this.hasKnownBinding(declarations, period)) {
        // An unbound revision cannot authorize a new FIGI lookup for a known CUSIP.
        // Preserve the claim as a reservation while there is no safe dated binding for it.
        if (hashless.length === winners.length) reserve(hashless);
        else if (reservedIds.has(id) && conflictingMappingReferences(winners)) {
          for (const mapping of winners) {
            for (const figi of declaredFigis(mapping)) {
              if (figi) ambiguousAliases.add(`figi:${figi}`);
            }
          }
        }
        continue;
      }
      if (winners[0]?.source !== 'infotable_figi') {
        reserve(winners);
        continue;
      }
      const relevantHoldings = winners.flatMap((mapping) => declaredFigis(mapping).flatMap((figi) =>
        figi === null ? [] : this.heldContexts(period).byFigi.get(figi) ?? [],
      ));
      const acceptsAlias = (mapping: Form13fSecurityMappingInput, figi: string) => this.hashlessFigiClaims(figi, period).includes(mapping);
      if (relevantHoldings.length === 0) {
        reserve(winners, acceptsAlias);
        continue;
      }
      for (const context of relevantHoldings) {
        const selected = this.decide(context, period).declarations ?? [];
        reserve(selected.filter((mapping) => winners.includes(mapping)), acceptsAlias);
      }
    }
    return { exactIds, byAlias, ambiguousAliases };
  }

  private idWinners(id: string, period: string): Form13fSecurityMappingInput[] {
    const byId = this.idWinnersByPeriod.get(period) ?? new Map<string, Form13fSecurityMappingInput[]>();
    const cached = byId.get(id);
    if (cached) return cached;
    const winners = effectiveWinners(this.byId.get(id) ?? [], period);
    byId.set(id, winners);
    this.idWinnersByPeriod.set(period, byId);
    return winners;
  }

  private hasKnownBinding(declarations: ReadonlyArray<Form13fSecurityMappingInput>, period: string): boolean {
    return declarations.some((mapping) =>
      mapping.source !== 'unresolved' && mapping.effectiveDate <= period && this.hashesByMapping.get(mapping)!.size > 0);
  }

  private hashDeclarations(hash: string, period: string): Form13fSecurityMappingInput[] {
    return (this.byHash.get(hash) ?? []).filter((mapping) => this.idWinners(mapping.securityId, period).includes(mapping));
  }

  private activeHashDeclarations(hash: string, period: string): Form13fSecurityMappingInput[] {
    const held = this.heldContexts(period).byHash.get(hash);
    const contexts = held ?? [{
      hash,
      identity: { hash, issuerEvidenceHash: hash, figi: null, securityId: `cusip:${hash}`, ambiguous: false, conflictingIdentifiers: false },
    }];
    const eligible = this.byHash.get(hash) ?? [];
    const selected = contexts.flatMap((context) => this.decide(context, period).declarations ?? []);
    return [...new Set(selected.filter((mapping) => eligible.includes(mapping)))];
  }

  private heldContexts(period: string): HeldContexts {
    const cached = this.heldContextsByPeriod.get(period);
    if (cached) return cached;
    const contexts: HeldContexts = { byHash: new Map(), byFigi: new Map() };
    for (const filing of this.filingsByPeriod.get(period) ?? []) {
      for (const holding of filing.holdings) {
        if (holding.putCall !== null || holding.sshPrnamtType !== 'SH') continue;
        const context = this.context(holding, period);
        if (context.hash !== null && this.byHash.has(context.hash)) append(contexts.byHash, context.hash, context);
        const figi = context.identity.figi;
        if (figi && this.byFigi.has(figi)) append(contexts.byFigi, figi, context);
      }
    }
    this.heldContextsByPeriod.set(period, contexts);
    return contexts;
  }

  private context(holding: Form13fHoldingRawInput, period: string): ResolutionContext {
    const identity = this.identities.identify(holding, period);
    const hash = holding.cusip
      ? identity.hash ?? hashCusip(holding.cusip)
      : identity.hash;
    return { holding, hash, identity };
  }

  private hashlessFigiClaims(figi: string, period: string): Form13fSecurityMappingInput[] {
    const claims = (this.byFigi.get(figi) ?? []).filter((declaration) =>
      this.hashesByMapping.get(declaration)!.size === 0 &&
      this.idWinners(declaration.securityId, period).includes(declaration) &&
      !this.hasKnownBinding(this.byId.get(declaration.securityId) ?? [], period),
    );
    return effectiveWinners(claims, period, 'infotable_figi');
  }

  private figiWinners(context: ResolutionContext, period: string): Form13fSecurityMappingInput[] | null {
    const figi = context.identity.figi;
    if (!figi || context.identity.ambiguous) return [];
    const eligible = new Set<Form13fSecurityMappingInput>();
    const owners = new Set<string>();
    const claimedHashes = new Set<string>();
    for (const declaration of this.hashlessFigiClaims(figi, period)) {
      const winners = this.idWinners(declaration.securityId, period);
      for (const winner of winners) eligible.add(winner);
      owners.add(declaration.securityId);
    }
    // Once a CUSIP is known, its declarations were already considered by hash.
    if (context.hash !== null) return owners.size > 1 ? null : [...eligible];

    for (const declaration of this.byFigi.get(figi) ?? []) {
      if (declaration.effectiveDate > period) continue;
      const hashes = this.hashesByMapping.get(declaration)!;
      if (hashes.size === 0) continue;
      const winners = [...hashes].flatMap((hash) => this.activeHashDeclarations(hash, period));
      if (!winners.includes(declaration)) continue;
      const sameId = this.idWinners(declaration.securityId, period);
      if (sameId.some((m) => this.hashesByMapping.get(m)!.size === 0) && conflictingMappingReferences(sameId)) return null;
      for (const winner of winners) eligible.add(winner);
      owners.add(declaration.securityId);
      for (const hash of hashes) claimedHashes.add(hash);
    }
    return owners.size > 1 || claimedHashes.size > 1 ? null : [...eligible];
  }

  resolve(holding: Form13fHoldingRawInput, periodOfReport: string): ResolvedSecurity {
    return this.decide(this.context(holding, periodOfReport), periodOfReport).security;
  }

  private decide(context: ResolutionContext, period: string): ResolutionDecision {
    const { holding, hash, identity } = context;
    const { issuerEvidenceHash: observedHash, securityId: observedId } = identity;
    const canInfer = !identity.ambiguous && observedHash !== null && observedId !== null;
    const securityType = holding?.securityType ?? inferSecurityType(holding?.titleOfClass);
    const declarations = hash === null ? [] : this.hashDeclarations(hash, period);
    let ambiguousDeclarations: Form13fSecurityMappingInput[] | undefined;

    for (const tier of identity.conflictingIdentifiers ? [] : TIERS) {
      let candidates = effectiveWinners(declarations, period, tier);
      if (tier === 'infotable_figi' && candidates.length === 0) {
        const fallback = this.figiWinners(context, period);
        if (fallback === null) break;
        candidates = fallback;
      }
      const mapping = latestEffective(candidates);
      if (tier === '13d_xml' && canInfer) {
        const xmlMappings = this.evidence.cusipObservations(observedHash, period)
          .map((row) => ({
            ...row,
            securityId: observedId,
            source: tier,
            securityType,
          }));
        const latestXml = latestEffective(xmlMappings);
        const allCandidates = [...candidates, ...xmlMappings];
        const latest = latestEffective(allCandidates);
        if (latest && hasConflictingIssuers(allCandidates, latest.effectiveDate)) {
          ambiguousDeclarations = candidates.filter((m) => m.effectiveDate === latest.effectiveDate);
          break;
        }
        if (latestXml && (mapping === null || (latest === latestXml && latestXml.issuerCik !== mapping.issuerCik))) {
          return { security: withFigiReference(this.fromMapping(latestXml, period, true), identity) };
        }
      }
      if (mapping) {
        const winners = candidates.filter((m) => m.effectiveDate === mapping.effectiveDate);
        if (hasConflictingIssuers(winners, mapping.effectiveDate)) {
          ambiguousDeclarations = winners;
          break;
        }
        const conflicting = conflictingMappingReferences(winners);
        const security = this.fromMapping(mapping, period, false, conflicting);
        return { security: conflicting ? security : withFigiReference(security, identity, mapping.figi), declarations: winners };
      }
      if (tier === 'company_tickers' && holding && canInfer && securityType === 'common_stock') {
        const names = this.identities.namesAsOf(observedHash, holding.nameOfIssuer, period);
        const listing = this.evidence.byExactNames(names, period);
        if (listing) {
          return { security: withFigiReference(this.fromMapping({
            cusipHash: observedHash,
            securityId: observedId,
            issuerCik: listing.cik,
            issuerName: listing.title,
            securityType,
            source: tier,
            effectiveDate: listing.observedOn!,
          }, period, true), identity) };
        }
      }
      if (tier === 'infotable_figi' && identity.figi && !identity.ambiguous && identity.securityId) {
        return { security: withFigiReference({
          securityId: identity.securityId,
          mapped: true,
          issuerCik: null,
          ticker: null,
          issuerName: holding?.nameOfIssuer ?? 'Unknown issuer',
          securityType: holding?.securityType ?? 'other',
          source: 'infotable_figi',
        }, identity) };
      }
    }
    const unresolvedId = `unresolved:${holding && holding.cusipHash === undefined
      ? holdingCusipHash(holding)
      : sha256String(holding?.cusipHash ?? hash ?? '').slice(0, 16)}`;
    return {
      declarations: ambiguousDeclarations,
      security: {
        securityId: identity.securityId ?? unresolvedId,
        mapped: false,
        issuerCik: null,
        ticker: null,
        issuerName: holding?.nameOfIssuer ?? 'Unknown issuer',
        securityType: holding?.securityType ?? 'other',
        source: 'unresolved',
      },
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
