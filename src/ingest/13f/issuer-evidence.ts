import { normalizeEntityName } from '../../sec/edgar-index.ts';
import type { CompanyTickerEntry } from './bulk-tsv-parser.ts';

export interface IssuerCusipObservation {
  cusipHash: string;
  issuerCik: string;
  issuerName: string;
  effectiveDate: string;
}

interface Form4IssuerObservation {
  issuerCik: string;
  issuerName: string;
  ticker: string | null;
  filingDate: string;
  /** Another copy of the filing says otherwise. */
  disputed?: boolean;
}

export interface IssuerEvidenceInputs {
  issuerCusips?: ReadonlyArray<IssuerCusipObservation>;
  form4Issuers?: ReadonlyArray<Form4IssuerObservation>;
}

interface ListingObservation {
  cik: string;
  ticker: string | null;
  title: string;
  observedOn?: string;
  corroborated: boolean;
}

function add<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

export function issuerNameKey(name: string): string {
  return normalizeEntityName(name).replace(/\s+/g, ' ');
}

function tickerKey(cik: string, name: string, ticker: string): string {
  return `${cik}|${name}|${ticker}`;
}

/** Uses the directory as dated evidence or to corroborate a dated Form 4 issuer record. */
export class IssuerEvidence {
  private readonly byCusipHash = new Map<string, IssuerCusipObservation[]>();
  private readonly byName = new Map<string, ListingObservation[]>();
  private readonly byCik = new Map<string, ListingObservation[]>();
  private readonly byTicker = new Map<string, ListingObservation[]>();

  constructor(companyTickers: ReadonlyArray<CompanyTickerEntry>, inputs: IssuerEvidenceInputs) {
    for (const row of inputs.issuerCusips ?? []) add(this.byCusipHash, row.cusipHash, row);

    const directoryKeys = new Set(companyTickers.map((row) => tickerKey(row.cik, issuerNameKey(row.title), row.ticker)));
    const earliestByListing = new Map<string, ListingObservation>();
    const record = (row: ListingObservation) => {
      const key = JSON.stringify([row.cik, issuerNameKey(row.title), row.ticker, row.corroborated, row.observedOn === undefined]);
      const prior = earliestByListing.get(key);
      if (!prior || (row.observedOn ?? '') < (prior.observedOn ?? '')) earliestByListing.set(key, row);
    };
    for (const row of companyTickers) {
      record({ ...row, corroborated: true });
    }
    for (const row of inputs.form4Issuers ?? []) {
      const ticker = row.ticker?.toUpperCase().trim() || null;
      const corroborated = !row.disputed && ticker !== null && directoryKeys.has(tickerKey(row.issuerCik, issuerNameKey(row.issuerName), ticker));
      record({ cik: row.issuerCik, ticker, title: row.issuerName, observedOn: row.filingDate, corroborated });
    }
    for (const row of earliestByListing.values()) {
      const name = issuerNameKey(row.title);
      if (name) add(this.byName, name, row);
      add(this.byCik, row.cik, row);
      if (row.ticker) add(this.byTicker, row.ticker, row);
    }
  }

  cusipObservations(hash: string, period: string): IssuerCusipObservation[] {
    return (this.byCusipHash.get(hash) ?? []).filter((row) => row.effectiveDate <= period);
  }

  /** Every dated observation can veto a name match. Only corroborated observations can establish one. */
  byExactNames(names: Iterable<string>, period: string): ListingObservation | null {
    const candidates = [...names].flatMap((name) => this.effective(this.byName.get(name), period));
    if (new Set(candidates.map((row) => row.cik)).size !== 1) return null;
    const listing = candidates.find((row) => row.corroborated);
    return listing && this.unambiguousTicker(listing.cik, period) ? listing : null;
  }

  unambiguousTicker(cik: string, period: string, allowUndated = false): string | null {
    const listings = this.effective(this.byCik.get(cik), period, allowUndated).filter((row) => row.ticker !== null);
    if (new Set(listings.map((row) => row.ticker)).size !== 1) return null;
    const ticker = listings[0]!.ticker!;
    const owners = this.effective(this.byTicker.get(ticker), period, allowUndated);
    return owners.every((row) => row.cik === cik) && listings.some((row) => row.corroborated) ? ticker : null;
  }

  unambiguousCik(ticker: string, period: string): string | null {
    const owners = this.effective(this.byTicker.get(ticker), period, true);
    const cik = owners[0]?.cik;
    return cik && this.unambiguousTicker(cik, period, true) === ticker ? cik : null;
  }

  private effective(rows: ReadonlyArray<ListingObservation> | undefined, period: string, allowUndated = false): ListingObservation[] {
    return (rows ?? []).filter((row) => row.observedOn === undefined ? allowUndated : row.observedOn <= period);
  }
}
