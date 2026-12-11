import { readFile } from 'node:fs/promises';
import { daysBetween, PRIMARY_MAX_DAYS, PRIMARY_MIN_TRADES } from '../ingest/13f/gates.ts';
import { buildQuarterlyMasterIdxUrl } from '../sec/edgar-index.ts';
import type { SecFetcher } from '../sec/fetcher.ts';
import { Form4FilingInputSchema, type Form4FilingInput } from '../shared/contracts.ts';
import { ingestForm4Filings } from './ingest.ts';

export const PRICE_FILINGS_PER_WINDOW = 12;
const FILING_LAG_DAYS = 7;

export function reportEnd(quarter: string): string {
  const month = Number(quarter.at(-1)) * 3;
  return new Date(Date.UTC(Number(quarter.slice(0, 4)), month, 0)).toISOString().slice(0, 10);
}

function shiftDate(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

export function priceFilingWindow(period: string) {
  const from = shiftDate(period, -PRIMARY_MAX_DAYS);
  const through = shiftDate(period, PRIMARY_MAX_DAYS + FILING_LAG_DAYS);
  const indexUrls = [from, through].map((day) => {
    const year = Number(day.slice(0, 4));
    const quarter = Math.ceil(Number(day.slice(5, 7)) / 3) as 1 | 2 | 3 | 4;
    return buildQuarterlyMasterIdxUrl(year, quarter);
  });
  return { from, through, indexUrls: [...new Set(indexUrls)] };
}

export async function readForm4Bundle(path: string): Promise<Form4FilingInput[]> {
  return Form4FilingInputSchema.array().parse(JSON.parse(await readFile(path, 'utf8')));
}

function priceCandidates(filings: Form4FilingInput[], issuer: string, period: string) {
  const issuerFilings = filings.filter((filing) => filing.issuerCik === issuer);
  const hasDatedIssuer = issuerFilings.some((filing) => filing.filingDate <= period);
  const count = issuerFilings.flatMap((filing) => filing.transactions).filter((trade) =>
    (trade.transCode === 'P' || trade.transCode === 'S') && trade.shares > 0 && (trade.pricePerShare ?? 0) > 0
    && Math.abs(daysBetween(trade.transDate, period)) <= PRIMARY_MAX_DAYS).length;
  return { hasDatedIssuer, count };
}

/** Collect raw XML filings only. The builder alone resolves holdings and admits price anchors. */
export async function collectForm4Coverage(fetcher: SecFetcher, dataDir: string, period: string, issuers: readonly string[]) {
  const { indexUrls, from, through } = priceFilingWindow(period);
  const paths: string[] = [];
  const candidates: string[] = [];
  const diagnostics: string[] = [];
  for (const issuer of issuers) {
    const result = await ingestForm4Filings({
      fetcher, dataDir, indexUrls, allowedCiks: new Set([issuer]), filingDates: { from, through }, limit: PRICE_FILINGS_PER_WINDOW,
    });
    if (result.failures.length || result.ingested !== Math.min(result.discovered, PRICE_FILINGS_PER_WINDOW)) {
      const failed = result.failures.slice(0, 3).map((failure) => `${failure.accession} ${failure.message}`).join(' | ');
      throw new Error(`Incomplete Form 4 price collection for ${issuer}, ${from} through ${through}. ${failed}`);
    }
    if (result.bundle) paths.push(result.bundle.path);
    const filings = result.bundle ? await readForm4Bundle(result.bundle.path) : [];
    const { hasDatedIssuer, count } = priceCandidates(filings, issuer, period);
    if (hasDatedIssuer && count >= PRIMARY_MIN_TRADES) candidates.push(issuer);
    diagnostics.push(`${issuer} ${result.ingested}/${result.discovered} filings, ${count} price candidates, dated issuer ${hasDatedIssuer ? 'yes' : 'no'}`);
  }
  const detail = `${period} (${from} through ${through}) | ${diagnostics.join(' | ')}`;
  if (candidates.length === 0) {
    throw new Error(`${detail}. Choose price issuers held by the sampled managers with dated Form 4 records and at least ${PRIMARY_MIN_TRADES} nearby priced trades.`);
  }
  return { paths, detail, candidates };
}
