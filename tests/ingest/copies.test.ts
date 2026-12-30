/** What the site claims from two copies of one filing that differ in one field, for every field that a bundle can hold. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mergeCampaigns, mergeForm13fBundles, RawCampaignInputSchema } from '../../src/db/builder.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { run13fPipeline } from '../../src/ingest/13f/index.ts';
import { buildForm4Clusters } from '../../src/ingest/form4/clusters.ts';
import { Form13fBundleInputSchema, Form13fFilingRawInputSchema, Form4FilingInputSchema, type Form4FilingInput } from '../../src/shared/contracts.ts';
import { releaseFiles } from '../db/helpers/filings.ts';

type Change = { path: string; value: unknown; fills: boolean };

const SAMPLES = ['2026-12-19', '2026-12-19T10:00:00-05:00', 'https://www.sec.gov/other', '0009990777', '0009990777-26-000001', 'f'.repeat(64), 'f'.repeat(16)];
/** Another valid value. */
function another(schema: z.ZodType, value: unknown): unknown {
  const inner = (schema as z.ZodOptional<z.ZodType>).def.innerType;
  if (inner) return another(inner, value);
  if (schema instanceof z.ZodEnum) return schema.options.find((option) => option !== value);
  if (schema instanceof z.ZodNumber) return ((value as number | null) ?? 1) + 1;
  if (schema instanceof z.ZodBoolean) return !value;
  return [`${value} changed`, ...SAMPLES].find((text) => text !== value && schema.safeParse(text).success);
}
/** Every way to change one field: to another value, to null, and one item less or twice for a list. */
function* changes(schema: z.ZodType, value: unknown, path = ''): Generator<Change> {
  const inner = (schema as z.ZodOptional<z.ZodType>).def.innerType;
  if (inner) {
    if (value !== null && value !== undefined && schema.safeParse(null).success) yield { path, value: null, fills: true };
    if (value !== null && value !== undefined) yield* changes(inner, value, path);
    else yield { path, value: inner instanceof z.ZodArray ? [] : another(inner, value), fills: true };
  } else if (schema instanceof z.ZodObject) {
    const fields = value as Record<string, unknown>;
    for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
      for (const change of changes(field, fields[key], path ? `${path}.${key}` : key)) yield { ...change, value: { ...fields, [key]: change.value } };
    }
  } else if (schema instanceof z.ZodArray) {
    const items = value as unknown[];
    if (schema.safeParse(items.slice(1)).success) yield { path: `${path}[less]`, value: items.slice(1), fills: false };
    yield { path: `${path}[twice]`, value: [...items, items[0] ?? another(schema.element as z.ZodType, null)], fills: false };
    if (items.length > 0) for (const change of changes(schema.element as z.ZodType, items[0], `${path}[0]`)) yield { ...change, value: [change.value, ...items.slice(1)] };
  } else yield { path, value: another(schema, value), fills: false };
}

const files = [...releaseFiles()];
const bundles = (prefix: string) => files.filter(([path]) => path.startsWith(prefix)).map(([, bundle]) => bundle);
const json = (values: unknown[]) => values.map((value) => JSON.stringify(value)).sort();

const campaignRows = bundles('raw/13d/').flat() as z.infer<typeof RawCampaignInputSchema>[];
const [opening, amended] = campaignRows.map((row) => ({ ...row, filings: [{ issuerCusipHash: 'a'.repeat(16), ...row.filings[0]! }] })) as [typeof campaignRows[number], typeof campaignRows[number]];
const campaigns = (copies: unknown[]) => json(mergeCampaigns([opening, ...copies as typeof campaignRows]).map(reconstructCampaign).filter(({ campaign }) => campaign.uncertaintyState === 'certain' && campaign.exhibitWarnings.length === 0)
  .map(({ campaign, currentActiveEvidence, filings }) => [campaign.issuerCik, campaign.leadReportingGroupKey, campaign.latestFormType, campaign.latestAmendmentNo, campaign.latestFilingDate, campaign.latestAcceptanceTime, campaign.has13gSwitch,
    filings.at(-1)!.accession, filings.at(-1)!.reportingPersons, currentActiveEvidence.map(({ edgarUrl: _, ...paragraph }) => paragraph)]));

const [ada, bram] = bundles('raw/form4/').flat() as [Form4FilingInput, Form4FilingInput];
const note = { id: 'F1', text: 'Bought in the open market.' };
const correction: Form4FilingInput = {
  ...bram, accession: '0009992002-26-000002', formType: '4/A', filingDate: '2026-12-22', edgarAcceptanceTime: '2026-12-22T21:15:00.000Z', dateOfOrigSub: bram.filingDate, remarks: 'Amended to correct the number of shares purchased.', footnotes: [note],
  transactions: [{ ...bram.transactions[0]!, accession: '0009992002-26-000002', lineId: '0009992002-26-000002:ND:1', shares: 1600, natureOfOwnership: 'By trust', footnoteIds: ['F1'] }],
};
const purchases = (rest: Form4FilingInput[]) => (copies: unknown[]) => json(Object.values(buildForm4Clusters([ada, ...rest, ...copies as Form4FilingInput[]]).clustersByWindow).flat().filter(({ cluster }) => cluster.status === 'verified')
  .map(({ cluster: { ticker: _ticker, officerTitles: _titles, latestEdgarUrl: _url, withheldTradeCount: _count, withheldReasons: _reasons, ...cluster }, officers }) =>
    [cluster, officers.map(({ officerName: _name, officerTitle: _title, latestEdgarUrl: _link, ...officer }) => officer)]));

const [older, newer] = bundles('raw/13f/') as [z.infer<typeof Form13fBundleInputSchema>, z.infer<typeof Form13fBundleInputSchema>];
const quarters = (copies: unknown[]) => {
  const inputs = [{ ...older, filings: older.filings.slice(1) }, newer, ...copies.map((filing) => ({ schemaVersion: '1', filings: [filing] }))].map((bundle, i) => [`raw/13f/form13f-${i}.json`, Buffer.from(JSON.stringify(bundle))] as const);
  const { cohort } = run13fPipeline(mergeForm13fBundles(inputs.map(([path]) => ({ path, kind: 'raw' as const, sha256: '0'.repeat(64), bytes: 1 })), new Map(inputs)));
  // A change since the last quarter is a claim of its own, because it depends on two quarters.
  return json(cohort.managers.filter(({ status }) => status === 'verified').flatMap(({ managerCik, managerName, quarterLabel, coverageStatus, latestAcceptanceTime, reportedNonOptionShareValue }) => {
    const quarter = [managerCik, quarterLabel];
    const positions = cohort.positionsByManagerQuarter.get(quarter.join(':'))!;
    return [
      [...quarter, managerName, coverageStatus, latestAcceptanceTime, reportedNonOptionShareValue, positions.map((position) => Object.entries(position).filter(([key]) => !/delta|prior|split|url/i.test(key)))],
      ...positions.filter(({ deltaStatus }) => !deltaStatus.startsWith('withheld')).map((position) => [...quarter, Object.entries(position).filter(([key]) => /delta|prior|split|positionKey/i.test(key))]),
    ];
  }));
};

/** A better parsed exhibit beats a worse one, a time a filing date alone, and a manager on our list one that a run did not look for, so there the claims of one copy may stand. */
const RANKED = /^filings\[0\]\.exhibit|^timestampPrecision$|^isSeedCohort$/;

/** What is withheld although each copy alone gives it. Our readers count the lines of a filing, so two copies never number them differently. */
const LINE_ID = ['transactions[0].lineId'];
/** A quarter counts as a whole, with the changes of the next one. */
const QUARTER = ['managerName', 'filingDate', 'edgarAcceptanceTime', 'tableValueTotal', ...['nameOfIssuer', 'titleOfClass', 'value', 'sshPrnamt'].map((key) => `holdings[0].${key}`)];

describe('two copies of a filing that differ in one field', () => {
  it.each<[string, z.ZodType, unknown, (copies: unknown[]) => string[], string[]]>([
    ['an amended campaign', RawCampaignInputSchema, amended, campaigns, []],
    ['a Form 4 original', Form4FilingInputSchema, bram, purchases([]), LINE_ID],
    ['a corrected Form 4 original', Form4FilingInputSchema, bram, purchases([correction]), LINE_ID],
    ['a Form 4 correction', Form4FilingInputSchema, correction, purchases([bram]), LINE_ID],
    ['a 13F report', Form13fFilingRawInputSchema, older.filings[0], quarters, QUARTER],
  ])('give %s no claim that only one of them supports, and keep the rest', (_, schema, filing, claims, tooMuch) => {
    const before = claims([filing]);
    expect(before.length).toBeGreaterThan(0);
    const found = { byPath: [] as string[], unsupported: [] as string[], lost: [] as string[] };
    let kept = 0;
    for (const { path, value, fills } of changes(schema, filing)) {
      // Another accession is another filing.
      if (/^(filings\[0\]\.)?accession(Number)?$/.test(path)) continue;
      const [both, after] = [claims([filing, value]), claims([value])];
      if (JSON.stringify(claims([value, filing])) !== JSON.stringify(both)) found.byPath.push(path);
      const common = before.filter((claim) => after.includes(claim));
      if (!both.every((claim) => common.includes(claim)) && !((fills || RANKED.test(path)) && [before, after].some((alone) => JSON.stringify(alone) === JSON.stringify(both)))) found.unsupported.push(path);
      if (!common.every((claim) => both.includes(claim))) found.lost.push(path);
      kept += both.length;
    }
    expect(kept).toBeGreaterThan(0);
    expect(JSON.stringify(found)).toBe(JSON.stringify({ byPath: [], unsupported: [], lost: tooMuch }));
  });
});
