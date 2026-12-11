import { normalizeEntityName } from '../../sec/edgar-index.ts';
import type { CompanyTickerEntry } from './bulk-tsv-parser.ts';

export interface IssuerCusipObservation {
  cusipHash: string;
  issuerCik: string;
  issuerName: string;
  effectiveDate: string;
}

export interface Form4IssuerObservation {
  issuerCik: string;
  issuerName: string;
  ticker: string | null;
  filingDate: string;
}

export interface IssuerEvidenceInputs {
  issuerCusips?: ReadonlyArray<IssuerCusipObservation>;
  form4Issuers?: ReadonlyArray<Form4IssuerObservation>;
}

type DatedTicker = CompanyTickerEntry & { observedOn: string };

function add<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

function nameKey(name: string): string {
  return normalizeEntityName(name).replace(/\s+/g, ' ');
}

function tickerKey(cik: string, name: string, ticker: string): string {
  return `${cik}|${name}|${ticker}`;
}

/** Uses the directory as dated evidence or to corroborate a dated Form 4 issuer record. */
export class IssuerEvidence {
  private readonly byCusipHash = new Map<string, IssuerCusipObservation[]>();
  private readonly byName = new Map<string, DatedTicker[]>();
  private readonly byCik = new Map<string, DatedTicker[]>();
  private readonly byTicker = new Map<string, DatedTicker[]>();

  constructor(companyTickers: ReadonlyArray<CompanyTickerEntry>, inputs: IssuerEvidenceInputs) {
    for (const row of inputs.issuerCusips ?? []) add(this.byCusipHash, row.cusipHash, row);

    const directoryKeys = new Set<string>();
    const earliestByListing = new Map<string, DatedTicker>();
    const record = (key: string, row: DatedTicker) => {
      const prior = earliestByListing.get(key);
      if (!prior || row.observedOn < prior.observedOn) earliestByListing.set(key, row);
    };
    for (const row of companyTickers) {
      const name = nameKey(row.title);
      if (!name) continue;
      const key = tickerKey(row.cik, name, row.ticker);
      directoryKeys.add(key);
      if (row.observedOn) record(key, { ...row, observedOn: row.observedOn });
    }
    for (const row of inputs.form4Issuers ?? []) {
      const ticker = row.ticker?.toUpperCase().trim();
      if (!ticker) continue;
      const key = tickerKey(row.issuerCik, nameKey(row.issuerName), ticker);
      if (directoryKeys.has(key)) {
        record(key, { cik: row.issuerCik, ticker, title: row.issuerName, observedOn: row.filingDate });
      }
    }
    for (const row of earliestByListing.values()) {
      add(this.byName, nameKey(row.title), row);
      add(this.byCik, row.cik, row);
      add(this.byTicker, row.ticker, row);
    }
  }

  cusipObservations(hash: string, period: string): IssuerCusipObservation[] {
    return (this.byCusipHash.get(hash) ?? []).filter((row) => row.effectiveDate <= period);
  }

  /** A normalized name is usable only while every effective candidate identifies the same issuer. */
  byExactName(name: string, period: string): DatedTicker | null {
    const candidates = (this.byName.get(nameKey(name)) ?? []).filter((row) => row.observedOn <= period);
    if (new Set(candidates.map((row) => row.cik)).size !== 1) return null;
    return candidates[0]!;
  }

  unambiguousTicker(cik: string, period: string): string | null {
    const tickers = new Set((this.byCik.get(cik) ?? []).filter((row) => row.observedOn <= period).map((row) => row.ticker));
    return tickers.size === 1 ? [...tickers][0]! : null;
  }

  ciksByTicker(ticker: string, period: string): string[] {
    return (this.byTicker.get(ticker) ?? []).filter((row) => row.observedOn <= period).map((row) => row.cik);
  }
}
