/** Bundles in, and what the overview, a campaign, a cluster or a quarter then claims. Every `derive` is a whole build. */
import { describe, expect, it } from 'vitest';
import { mergeCampaigns, mergeForm13fBundles, type RawCampaignBundleSchema } from '../../src/db/builder.ts';
import { buildForm4Clusters } from '../../src/ingest/form4/clusters.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { run13fPipeline } from '../../src/ingest/13f/index.ts';
import type { Form13fBundleInput, Form4FilingInput } from '../../src/shared/contracts.ts';
import { sha256String } from '../../src/shared/hash.ts';
import type { z } from 'zod';
import { fixture } from '../restore/fixture.ts';
import { derive, releaseFiles, type Files } from './helpers/filings.ts';

type CampaignRow = z.infer<typeof RawCampaignBundleSchema>[number];
const files = releaseFiles();
const pathOf = (prefix: string) => [...files.keys()].find((path) => path.startsWith(prefix))!;
const [firstPath, secondPath] = [pathOf('raw/13d/campaign-0009990001_0009991001-0141'), pathOf('raw/13d/campaign-0009990001_0009991001-0675')];
const [first] = files.get(firstPath) as [CampaignRow];
const [second] = files.get(secondPath) as [CampaignRow];
const [initial] = first.filings as [CampaignRow['filings'][number]];
const [supplement] = second.filings as [CampaignRow['filings'][number]];
const campaignId = `campaign-${first.campaignKey}`;
const purchasePath = pathOf('raw/form4/form4-daily-d61b');
const [purchase] = files.get(purchasePath) as [Form4FilingInput];
const ADA_USD = 2000 * 45;

/** The bundles in both path orders. */
const bothWays = <T>(bundles: T[][], prefix: string, base: Files): Files[] => [bundles, [...bundles].reverse()].map((ordered) =>
  new Map([...base, ...ordered.map((bundle, i): [string, unknown] => [`${prefix}-zz${i}.json`, bundle])]));

describe('a 13D campaign with filings from one day', () => {
  const day = initial.filingDate;
  const at = (time: string | null) => ({ filingDate: day, edgarAcceptanceTime: time === null ? `${day}T00:00:00Z` : `${day}T${time}-05:00` });
  const without = new Map([...files].filter(([path]) => path !== firstPath && path !== secondPath));
  const claims = async (...filings: CampaignRow['filings']) => {
    const results = [];
    for (const given of bothWays(filings.map((filing) => [{ ...first, filings: [filing] }]), 'raw/13d/campaign', without)) {
      const { overview: { items }, campaignDetails } = await derive(given);
      const { campaign, filings: shown, currentActiveEvidence } = campaignDetails[first.campaignKey]!;
      const item = items.find(({ id }) => id === campaignId)!;
      results.push({
        latest: [campaign.latestFormType, item.edgarUrl], state: campaign.uncertaintyState, overview: item.status, reason: item.withheldReason, percent: shown.at(-1)!.reportingPersons[0]!.percentOfClass,
        evidence: [...new Set(currentActiveEvidence.map(({ filingAccession }) => filingAccession))],
      });
    }
    expect(results[1]).toEqual(results[0]);
    return results[0]!;
  };

  it('applies the original before an amendment without a time', async () => {
    expect(await claims(initial, { ...supplement, ...at(null) })).toEqual(
      { latest: ['SCHEDULE 13D/A', supplement.edgarUrl], state: 'certain', overview: 'verified', reason: null, percent: 7.4, evidence: [initial.accession, supplement.accession] });
  });

  it('ends on a new initial that came hours after an amendment of the old one', async () => {
    const accession = '0009991001-26-000003';
    const later = { ...initial, accession, filingDate: supplement.filingDate, edgarAcceptanceTime: `${supplement.filingDate}T16:00:00-05:00`, edgarUrl: `urn:activist-radar:fixture:${accession}` };
    expect(await claims(initial, { ...supplement, edgarAcceptanceTime: `${supplement.filingDate}T09:00:00-05:00` }, later)).toEqual(
      { latest: ['SCHEDULE 13D', later.edgarUrl], state: 'certain', overview: 'verified', reason: null, percent: 6.1, evidence: [accession] });
  });

  it.each<[string, CampaignRow['filings']]>([
    ['exact times contradict the amendment numbers', [initial, { ...supplement, ...at('10:00:00') }]],
    ['an amendment could belong to either of two initials', [{ ...initial, accession: '0009991001-26-000000', ...at('09:00:00') }, { ...initial, ...at('16:00:00') }, { ...supplement, ...at(null) }]],
  ])('withholds it when %s', async (_, filings) => {
    const result = await claims(...filings);
    expect(result).toMatchObject({ state: 'uncertain_amendment_target', overview: 'withheld', evidence: [] });
    expect(result.reason).toContain('the order of the filings');
  });

  const on = (filingDate: string) => ({ filingDate, edgarAcceptanceTime: `${filingDate}T16:05:00-05:00` });
  it.each<[string, CampaignRow['filings']]>([
    ['its date, around another filing', [{ ...initial, ...on('2026-12-21') }, { ...initial, ...on('2026-12-23') }, { ...supplement, ...on('2026-12-22') }]],
    ['its date, after every other filing', [initial, supplement, { ...supplement, ...on('2026-12-23') }]],
    ['its time', [initial, supplement, { ...supplement, edgarAcceptanceTime: `${supplement.filingDate}T18:00:00-05:00` }]],
    ['its number', [initial, supplement, { ...supplement, amendmentNo: 7 }]],
    ['its form', [initial, supplement, { ...supplement, formType: 'SCHEDULE 13D', amendmentNo: 0 }]],
    ['the percentage owned', [initial, supplement, { ...supplement, reportingPersons: [{ ...supplement.reportingPersons[0]!, percentOfClass: 9.1 }] }]],
    ['a word that is cited', [initial, supplement, { ...supplement, item4Text: supplement.item4Text.replace('delivered', 'withdrew') }]],
  ])('withholds it when two copies of a filing disagree about %s', async (_, filings) => {
    const result = await claims(...filings);
    expect(result).toMatchObject({ state: 'uncertain_amendment_target', overview: 'withheld', evidence: [] });
    const [twice] = filings.filter(({ accession }, i) => filings.findIndex((other) => other.accession === accession) !== i);
    expect(result.reason).toContain(`Copies of filing ${twice!.accession} disagree`);
    // A new initial from after all of them settles it, and nothing else about the campaign is lost.
    const accession = '0009991001-26-000009';
    expect(await claims(...filings, { ...initial, accession, ...on('2026-12-28') })).toMatchObject({ state: 'certain', overview: 'verified', evidence: [accession] });
  });

  it('knows the same moment in two time formats', async () => {
    const same = { ...supplement, edgarAcceptanceTime: new Date(supplement.edgarAcceptanceTime).toISOString() };
    expect(same.edgarAcceptanceTime).not.toBe(supplement.edgarAcceptanceTime);
    expect(await claims(initial, supplement, same)).toEqual(await claims(initial, supplement));
  });

  it('names the filings whose copies disagree in one order', async () => {
    const twice = [supplement, { ...supplement, accession: '0009991001-26-000009', amendmentNo: 2, exhibits: [], exhibitBlocks: [] }];
    const result = await claims(initial, ...twice, ...twice.map((filing) => ({ ...filing, reportingPersons: [{ ...filing.reportingPersons[0]!, percentOfClass: 9.1 }] })));
    expect(result.reason).toContain(`Copies of filing ${supplement.accession}, 0009991001-26-000009 disagree`);
  });

  const LATER = '0009991001-26-000009';
  const plain = (no: number, accession: string) => ({ ...supplement, accession, amendmentNo: no, exhibits: [], exhibitBlocks: [], edgarUrl: `urn:activist-radar:fixture:${accession}`, ...on('2026-12-24'), edgarAcceptanceTime: '2026-12-24T00:00:00Z' });
  it.each<[string, CampaignRow['filings']]>([
    ['a new initial came later that day', [{ ...initial, accession: LATER, filingDate: '2026-12-22', edgarAcceptanceTime: '2026-12-22T16:00:00-05:00' }]],
    ['numbers order the amendments of a new initial', [{ ...initial, accession: LATER, ...on('2026-12-23') }, plain(1, '0009991001-26-000010'), plain(2, '0009991001-26-000011')]],
    ['it is an earlier filing whose words are no longer current', [{ ...initial, accession: LATER, ...on('2026-12-23') }]],
  ])('keeps what each of two copies of an earlier filing gives: %s', async (_, rest) => {
    const copies = ['09:00:00', '10:00:00'].map((time) => ({ ...supplement, edgarAcceptanceTime: `2026-12-22T${time}-05:00` }));
    const [one, other] = [await claims(initial, copies[0]!, ...rest), await claims(initial, copies[1]!, ...rest)];
    expect(one).toMatchObject({ state: 'certain', overview: 'verified' });
    expect(other).toEqual(one);
    expect(await claims(initial, ...copies, ...rest)).toEqual(one);
  });

  /** Two copies that disagree, and one or a third of all pairs of other filings, over three days. It is certain exactly when each copy alone gives the same certain answer. */
  it.each(['amended and supplemented by adding the following:', 'amended and restated in its entirety as follows:'])('is certain exactly of what holds with either copy, in both campaigns: %s', (wording) => {
    const shapes = [0, 1, 2].flatMap((date) => [null, 1, 2].flatMap((no) => [null, 9, 10].map((time) => ({ date, no, time }))));
    const make = ({ date, no, time }: typeof shapes[number], accession: string): CampaignRow['filings'][number] => ({
      ...initial, accession, formType: no === null ? 'SCHEDULE 13D' : 'SCHEDULE 13D/A', amendmentNo: no ?? 0, filingDate: `2026-12-2${date}`,
      edgarAcceptanceTime: time === null ? `2026-12-2${date}T00:00:00Z` : `2026-12-2${date}T${String(time).padStart(2, '0')}:00:00-05:00`,
      item4Text: no === null ? initial.item4Text : `Item 4 is hereby ${wording}\n\n${accession} text`, item4Blocks: [],
    });
    const other = { ...first, issuerCik: '0009990000', campaignKey: '0009990000:0009991001' };
    const shown = (rows: CampaignRow[]) => {
      const { campaign, currentActiveEvidence } = reconstructCampaign(mergeCampaigns(rows).find(({ campaignKey }) => campaignKey === first.campaignKey)!);
      return { certain: campaign.uncertaintyState === 'certain', evidence: [campaign.latestFormType, campaign.latestAmendmentNo, campaign.latestAcceptanceTime, ...currentActiveEvidence.map(({ filingAccession }) => filingAccession).sort()].join() };
    };
    const wrong: string[] = [];
    const seen = { certain: 0, withheld: 0 };
    const alone = new Map<string, ReturnType<typeof shown>>();
    const check = (rows: CampaignRow[], either: CampaignRow[][]) => {
      const result = shown(rows);
      expect(shown([...rows].reverse())).toEqual(result);
      seen[result.certain ? 'certain' : 'withheld']++;
      const only = either.map((set) => { const key = JSON.stringify(set); if (!alone.has(key)) alone.set(key, shown(set)); return alone.get(key)!; });
      const holds = only.every(({ certain, evidence }) => certain && evidence === only[0]!.evidence);
      if (result.certain !== holds || (holds && result.evidence !== only[0]!.evidence)) wrong.push(JSON.stringify(rows.map(({ campaignKey, filings }) => [campaignKey, filings.map(({ accession, formType, amendmentNo, edgarAcceptanceTime }) => [accession, formType, amendmentNo, edgarAcceptanceTime])])));
    };
    const plain = shapes.filter(({ time }) => time !== 9);
    const others = [...plain.map((shape) => [shape]), ...plain.flatMap((a, i) => plain.slice(i).map((b) => [a, b])).filter((__, i) => i % 3 === 0)].map((set) => ({ ...first, filings: set.map((shape, i) => make(shape, `F${i}`)) }));
    shapes.forEach((a, i) => {
      const one = { ...first, filings: [make(a, 'X')] };
      for (const rest of others) check([rest, one, { ...one, ...other, filings: one.filings }], [[rest, one], [rest]]);
      for (const b of shapes.slice(i + 1)) {
        // One copy only knows less than the other, so they do not disagree.
        if (a.date === b.date && (a.no === null) === (b.no === null) && (a.no === b.no) && (a.time === null || b.time === null)) continue;
        const two = { ...first, filings: [make(b, 'X')] };
        for (const rest of others) check([rest, one, two], [[rest, one], [rest, two]]);
      }
    });
    expect({ wrong: wrong.length, first: wrong.slice(0, 5) }).toEqual({ wrong: 0, first: [] });
    expect(Math.min(seen.certain, seen.withheld)).toBeGreaterThan(1000);
  }, 60_000);

  it('keeps it when one copy knows a time and a number that the other does not', async () => {
    expect(await claims(initial, supplement, { ...supplement, amendmentNo: 0, edgarAcceptanceTime: `${supplement.filingDate}T00:00:00Z` })).toEqual(await claims(initial, supplement));
  });

  it('withholds both campaigns when two copies of a filing name different ones', async () => {
    const key = `${first.issuerCik}:0009991777`;
    const other = { ...first, campaignKey: key, leadReportingGroupKey: '0009991777' };
    const own = { ...initial, accession: '0009991777-26-000001', edgarUrl: 'urn:activist-radar:fixture:other' };
    const results = [];
    for (const given of bothWays([[{ ...first, filings: [initial, supplement] }], [{ ...other, filings: [own, supplement] }]], 'raw/13d/campaign', without)) {
      const { overview: { items }, campaignDetails } = await derive(given);
      results.push([first.campaignKey, key].map((campaignKey) => [items.find(({ id }) => id === `campaign-${campaignKey}`)!.status, campaignDetails[campaignKey]!.currentActiveEvidence]));
    }
    expect(results).toEqual(Array(2).fill([['withheld', []], ['withheld', []]]));
  });
});

describe('the names of a 13D campaign', () => {
  const without = new Map([...files].filter(([path]) => path !== firstPath && path !== secondPath));
  const headline = async (...runs: CampaignRow[]) => {
    const results = [];
    for (const given of bothWays(runs.map((run) => [run]), 'raw/13d/campaign', without)) {
      const { status, issuerName, headline: text } = (await derive(given)).overview.items.find(({ id }) => id === campaignId)!;
      results.push({ status, issuerName, text });
    }
    expect(results[1]).toEqual(results[0]);
    return results[0]!;
  };

  it.each([
    ['issuer', { issuerName: 'Zulu Fixture Holdings' }, `CIK ${first.issuerCik}`, first.leadActivistName],
    ['lead activist', { leadActivistName: 'Zulu Fixture Partners' }, first.issuerName, `CIK ${first.leadReportingGroupKey}`],
  ])('give way to the CIK when two copies of its first filing name another %s', async (_, other, issuerName, lead) => {
    expect(await headline(first, { ...first, ...other })).toEqual({ status: 'verified', issuerName, text: `${lead} filed an initial Schedule 13D on ${issuerName}` });
  });

  it('are those of the run that starts latest, when an earlier filing spelled them differently', async () => {
    const both = { ...first, issuerName: 'Zulu Fixture Holdings', leadActivistName: 'Zulu Fixture Partners', filings: [initial, supplement] };
    expect(await headline(both, second)).toMatchObject({ status: 'verified', issuerName: second.issuerName, text: `${second.leadActivistName} filed Schedule 13D/A Amendment No. 1 on ${second.issuerName}` });
  });
});

describe('a cited 13D paragraph', () => {
  const cited = async (given: Files) => {
    const { extraction, currentActiveEvidence } = (await derive(given)).campaignDetails[first.campaignKey]!;
    for (const { text, textSha256 } of currentActiveEvidence) expect(textSha256).toBe(sha256String(text));
    return { summary: extraction.status, evidence: currentActiveEvidence.map(({ id, text }) => [id, text]) };
  };
  const [block] = supplement.exhibitBlocks;

  it('keeps no summary that was made from another text of the exhibit', async () => {
    const text = 'The Reporting Person opposes the addition of independent directors.';
    const { summary, evidence } = await cited(new Map([...files, [secondPath, [{ ...second, filings: [{ ...supplement, exhibitBlocks: [{ ...block!, text }] }] }]]]));
    expect(evidence).toContainEqual([block!.id, text]);
    expect(summary).toBe('pending_extraction');
  });

  it.each([
    ['another', () => ['The Reporting Person withdraws every request it made to the Board of Directors.']],
    ['a new first', (blocks: ReadonlyArray<string>) => ['Item 4 changes: The Reporting Person no longer intends the following.', ...blocks]],
  ])('comes from the Item 4 text and not from paragraphs stored for %s text', async (_, item4) => {
    const paragraphs = item4(initial.item4Blocks);
    const { summary, evidence } = await cited(new Map([...files, [firstPath, [{ ...first, filings: [{ ...initial, item4Text: paragraphs.join('\n\n') }] }]]]));
    expect(evidence.filter(([id]) => id!.startsWith(initial.accession))).toEqual(paragraphs.map((text, i) => [`${initial.accession}:item4:${i}`, text]));
    expect(summary).toBe('pending_extraction');
  });

  it.each<[string, Partial<CampaignRow['filings'][number]>]>([
    ['page', { exhibitBlocks: [{ ...block!, pageNum: 6 }] }],
    ['page, under an ID to match', { exhibitBlocks: [{ ...block!, pageNum: 6, id: block!.id.replace('-p1-', '-p6-') }] }],
    ['exhibit', { exhibitBlocks: [{ ...block!, exhibitSeq: 'EX99.7' }] }],
    ['exhibit, in a filing without any', { exhibits: [] }],
    ['ID', { exhibitBlocks: [{ ...block!, id: `${block!.id}1` }] }],
    ['block', { exhibits: supplement.exhibits.map((exhibit) => ({ ...exhibit, blockCount: 2 })) }],
    ['number of pages', { exhibits: supplement.exhibits.map((exhibit) => ({ ...exhibit, totalPages: null })) }],
    ['second block under an ID of its own', { exhibits: supplement.exhibits.map((exhibit) => ({ ...exhibit, blockCount: 2 })), exhibitBlocks: [block!, { ...block!, text: 'Another text.' }] }],
  ])('is withheld with its campaign when the filing does not have its %s', async (_, more) => {
    const changed = [{ ...second, filings: [{ ...supplement, ...more }] }];
    const campaignsOf = (...runs: unknown[][]) => bothWays(runs, 'raw/13d/campaign', new Map([...files].filter(([path]) => path !== firstPath && path !== secondPath)));
    for (const given of campaignsOf([first], changed)) {
      const { campaignDetails, overview: { items } } = await derive(given);
      const { extraction, currentActiveEvidence } = campaignDetails[first.campaignKey]!;
      expect(currentActiveEvidence.map(({ sourceKind }) => sourceKind)).toEqual(['item4', 'item4', 'item4']);
      expect(extraction.status).toBe('pending_extraction');
      expect(items.find(({ id }) => id === campaignId)).toMatchObject({ status: 'withheld', withheldReason: expect.stringContaining('1 exhibit could not be fully read') });
    }
    // Another copy that fits is a better reading of the same exhibit.
    if (changed[0]!.filings[0]!.exhibits.length > 0) for (const given of campaignsOf([first], changed, [second])) expect((await cited(given)).summary).toBe('citations_valid');
  });

  const degraded = { parseState: 'degraded_cloud_failed', parseQuality: 'local_complex_layout_fallback' } as const;
  it.each<[string, Partial<CampaignRow['filings'][number]>, Partial<CampaignRow['filings'][number]>]>([
    ['was read with difficulty', { exhibitBlocks: [{ ...block!, pageNum: 6 }] }, { exhibits: supplement.exhibits.map((exhibit) => ({ ...exhibit, ...degraded })), exhibitBlocks: [{ ...block!, parseQuality: degraded.parseQuality }] }],
    ['has no exhibits', { exhibits: [] }, { exhibits: [], exhibitBlocks: [] }],
  ])('comes from the copy that fits its filing, also when that one %s', (_, broken, fits) => {
    const copies = [broken, fits].map((more) => ({ ...second, filings: [{ ...supplement, ...more }] }));
    for (const runs of [copies, copies.toReversed()]) expect(mergeCampaigns(runs)[0]!.filings[0]).toMatchObject(fits);
  });

  /** The stored paragraphs leave out the opening one, as in the samples. */
  it.each([
    ['a withdrawal', 'Item 4 of the Schedule 13D is hereby amended and supplemented to state that the Reporting Person now opposes the addition of independent directors, no longer seeks a strategic review, and further states:'],
    ['a demand', 'Item 4 is hereby amended to demand that the Board of Directors resign, and as follows:'],
    ['an exception', 'Item 4 is hereby amended and supplemented by adding the following, except that the request for a strategic review is withdrawn:'],
    ['a second sentence', 'Item 4 is hereby amended as follows. The Reporting Person withdraws its request for a strategic review and adds the following:'],
  ])('is also the opening paragraph of an amendment when it holds %s', async (_, opening) => {
    const changed = { ...supplement, item4Text: [opening, ...supplement.item4Blocks].join('\n\n') };
    const results = [];
    for (const given of bothWays([[first], [{ ...second, filings: [changed] }]], 'raw/13d/campaign', new Map([...files].filter(([path]) => path !== firstPath && path !== secondPath)))) results.push(await cited(given));
    expect(results[1]).toEqual(results[0]);
    expect(results[0]!.evidence).toContainEqual([`${supplement.accession}:item4:0`, opening]);
    expect(results[0]!.summary).toBe('pending_extraction');
  });
});

/** The Form 4 bundle of the second officer, with these filings in its place, each in a bundle of its own. */
const withPurchases = (filings: Form4FilingInput[]) => bothWays(filings.map((filing) => [filing]), 'raw/form4/form4', new Map([...files, [purchasePath, []]]));
const amended = (accession: string, shares: number, remarks: string, more: Partial<Form4FilingInput> = {}): Form4FilingInput => ({
  ...purchase, accession, formType: '4/A', filingDate: '2026-12-22', edgarAcceptanceTime: '2026-12-22T21:15:00.000Z', dateOfOrigSub: purchase.filingDate, remarks, edgarUrl: `urn:activist-radar:fixture:${accession}`,
  transactions: [{ ...purchase.transactions[0]!, accession, lineId: `${accession}:ND:1`, shares }], ...more,
});
/** As the bulk files give it: a filing date, and a fixed time at the end of that day. */
const dateOnly = (filing: Form4FilingInput): Form4FilingInput =>
  ({ ...filing, timestampPrecision: 'filing_date', edgarAcceptanceTime: `${filing.filingDate}T23:59:59.000Z` });
const CORRECTS = 'Amended to correct the number of shares purchased.';
const ADDS = 'Amended to add a purchase omitted from the original report.';

describe('a Form 4 cluster with amendments', () => {
  const claims = async (...filings: Form4FilingInput[]) => {
    const results = [];
    for (const given of withPurchases(filings)) {
      const { overview: { items }, clustersByWindow, clusterDetails } = await derive(given);
      const [found] = clustersByWindow['14d'].clusters;
      const item = items.find(({ id }) => id === `cluster-${found!.clusterId}`)!;
      expect(item.headline).not.toContain(' 0 trades');
      results.push({
        status: found!.status, totalUsd: found!.totalUsd, overview: item.status, reason: item.withheldReason, link: [found!.latestEdgarUrl, item.edgarUrl],
        counted: clusterDetails[found!.clusterId]!.trades.filter(({ tradeStatus }) => tradeStatus === 'attributed').map(({ accession }) => accession).filter((accession) => filings.some((filing) => filing.accession === accession)),
      });
    }
    expect(results[1]).toEqual(results[0]);
    return results[0]!;
  };
  const sameDay = { filingDate: purchase.filingDate };

  it('applies an original known only by its date before an amendment from the same day', async () => {
    const fix = dateOnly(amended('0009992002-26-000000', 1600, CORRECTS, sameDay));
    expect(await claims(dateOnly(purchase), fix)).toEqual({ status: 'verified', totalUsd: ADA_USD + 1600 * 46, overview: 'verified', reason: null, link: [fix.edgarUrl, fix.edgarUrl], counted: [fix.accession] });
  });

  it.each<[string, Form4FilingInput, Form4FilingInput]>([
    ['the original has only its date, and the correction a time', dateOnly(purchase), amended('0009992002-26-000002', 1600, CORRECTS, { ...sameDay, edgarAcceptanceTime: '2026-12-21T21:15:00.000Z' })],
    // 19:15 Eastern is after midnight in UTC, and so after the end of the day that stands in for the missing time.
    ['the original came in the evening, and the correction has only its date',
      { ...purchase, edgarAcceptanceTime: '2026-12-22T00:15:00.000Z' }, dateOnly(amended('0009992002-26-000002', 1600, CORRECTS, sameDay))],
  ])('counts a correction from the day of its original and links to it: %s', async (_, original, fix) => {
    expect(await claims(original, fix)).toEqual({ status: 'verified', totalUsd: 163_600, overview: 'verified', reason: null, link: [fix.edgarUrl, fix.edgarUrl], counted: [fix.accession] });
  });

  it('verifies no total from two corrections of one day whose order nobody knows', async () => {
    const result = await claims(purchase, ...[1600, 1700].map((shares, i) => dateOnly(amended(`0009992002-26-00000${i + 2}`, shares, CORRECTS, sameDay))));
    expect(result).toMatchObject({ status: 'withheld', totalUsd: ADA_USD, overview: 'withheld', counted: [] });
    expect(result.reason).toContain('the order of the filings');
  });

  it.each([['missing', []], ['one of two', [purchase, {
    ...purchase, accession: '0009992002-26-000007', transactions: [{ ...purchase.transactions[0]!, accession: '0009992002-26-000007', lineId: '0009992002-26-000007:ND:1' }],
  }]]])('verifies no total from an added purchase whose original is %s', async (_, originals) => {
    const result = await claims(...originals, amended('0009992002-26-000002', 1600, ADDS));
    expect(result).toMatchObject({ status: 'withheld', totalUsd: ADA_USD, overview: 'withheld', counted: [] });
    expect(result.reason).toContain('missing or not the only one');
  });

  const older = { ...purchase, accession: '0009992002-26-000009', filingDate: '2026-12-19', edgarAcceptanceTime: '2026-12-19T21:15:00.000Z',
    transactions: [{ ...purchase.transactions[0]!, accession: '0009992002-26-000009', lineId: '0009992002-26-000009:ND:1', shares: 1300 }] };
  const correction = amended('0009992002-26-000002', 1600, CORRECTS);
  it.each<[string, Form4FilingInput[]]>([
    ['the original it corrects', [older, purchase, correction, { ...correction, dateOfOrigSub: older.filingDate }]],
    ['the date of the original', [purchase, { ...purchase, filingDate: '2026-12-22' }]],
    ['the time of the original', [purchase, { ...purchase, edgarAcceptanceTime: '2026-12-21T22:15:00.000Z' }]],
    ['its form', [purchase, { ...purchase, formType: '4/A' }]],
    ['its owners', [purchase, { ...purchase, reportingOwners: [{ ...purchase.reportingOwners[0]!, cik: '0009992777' }] }]],
    ['the shares of a correction', [purchase, correction, amended(correction.accession, 2600, CORRECTS)]],
    ['whether a purchase is corrected or added', [purchase, correction, amended(correction.accession, 1600, ADDS)]],
  ])('withholds a filing and what depends on it when two copies disagree about %s', async (_, filings) => {
    const result = await claims(...filings);
    expect(result).toMatchObject({ status: 'withheld', totalUsd: ADA_USD, overview: 'withheld', counted: [] });
    // It holds for either cause, and for a cluster as well as for its purchases.
    expect(result.reason).toMatch(/It is unclear what was purchased, or by whom\. .* or copies of a filing disagree\. What this affects is not counted\./);
    expect(result.reason).toContain(`Copies of filing ${filings.at(-1)!.accession} disagree`);
  });

  it('counts a purchase whose copies differ only in words around it, and leaves those out', async () => {
    const wordy = (natureOfOwnership: string, officerTitle: string) => ({ ...purchase, reportingOwners: [{ ...purchase.reportingOwners[0]!, officerTitle }], transactions: [{ ...purchase.transactions[0]!, natureOfOwnership }] });
    const copies = [wordy('By trust', 'CFO'), wordy('By a trust', 'Finance Chief')];
    expect(await claims(...copies)).toEqual(await claims(purchase));
    const [trade] = buildForm4Clusters(copies).trades;
    expect(trade).toMatchObject({ tradeStatus: 'attributed', natureOfOwnership: null, officerTitle: null });
  });

  it('knows the same moment in two time formats', async () => {
    const same = { ...purchase, edgarAcceptanceTime: purchase.edgarAcceptanceTime.replace(/T.*/, 'T16:15:00-05:00') };
    expect([same.edgarAcceptanceTime === purchase.edgarAcceptanceTime, Date.parse(same.edgarAcceptanceTime)]).toEqual([false, Date.parse(purchase.edgarAcceptanceTime)]);
    expect(await claims(purchase, same)).toEqual(await claims(purchase));
  });

  /** A purchase by a third officer. */
  const third = (shares: number, transDate = '2026-12-21', { officerName = 'Cleo Third', ...more }: Partial<Form4FilingInput> & { officerName?: string } = {}): Form4FilingInput => ({
    ...purchase, accession: '0009992003-26-000001', edgarUrl: 'urn:activist-radar:fixture:third', reportingOwners: [{ ...purchase.reportingOwners[0]!, cik: '0009992003', name: officerName }],
    transactions: [{ ...purchase.transactions[0]!, accession: '0009992003-26-000001', lineId: '0009992003-26-000001:ND:1', transDate, shares }], ...more,
  });
  it('counts it also when the days of the purchases are not in the order of their filings', async () => {
    const earlier = third(1800, '2026-12-12');
    const copies = ['CFO', 'Finance Chief'].map((officerTitle) => ({ ...purchase, reportingOwners: [{ ...purchase.reportingOwners[0]!, officerTitle }] }));
    const alone = await claims(purchase, earlier);
    expect(alone).toMatchObject({ status: 'verified', overview: 'verified' });
    expect(await claims(...copies, earlier)).toEqual(alone);
    expect(await claims(purchase, earlier, { ...earlier, ticker: 'ZULU' })).toEqual(alone);
  });

  it.each([
    ['its shares and its day', third(2800, '2026-12-22')],
    ['its issuer name and ticker', third(1800, '2026-12-21', { issuerName: 'Zulu Fixture Holdings', ticker: 'ZULU' })],
    ['its officer name', third(1800, '2026-12-21', { officerName: 'Cleo Fourth' })],
  ])('verifies no cluster that one of two copies of a third purchase changes: %s', async (_, other) => {
    const alone = [await claims(purchase, third(1800)), await claims(purchase, other)];
    expect(alone).toMatchObject([1800, other.transactions[0]!.shares].map((shares) => ({ status: 'verified', totalUsd: 159_000 + shares * 46, overview: 'verified' })));
    const result = await claims(purchase, third(1800), other);
    expect(result).toMatchObject({ status: 'withheld', overview: 'withheld' });
    expect(result.reason).toContain(`Copies of filing ${other.accession} disagree`);
  });

  it('is verified exactly when every choice of copies gives the same verified cluster', () => {
    const ada = [...files].filter(([path]) => path.startsWith('raw/form4/') && path !== purchasePath).flatMap(([, bundle]) => bundle as Form4FilingInput[]);
    const shown = (rows: Form4FilingInput[]) => Object.values(buildForm4Clusters([...ada, ...rows]).clustersByWindow).map((clusters) => new Map(clusters.filter(({ cluster }) => cluster.status === 'verified').map(({ cluster, officers }) =>
      [cluster.issuerCik, JSON.stringify([cluster.issuerName, cluster.windowStartDate, cluster.windowEndDate, cluster.totalUsd, cluster.totalShares, cluster.totalPurchaseCount, officers.map(({ officerName, totalUsd, meetsBuyerThreshold }) => [officerName, totalUsd, meetsBuyerThreshold])])])));
    const bram = [purchase, { ...purchase, transactions: [{ ...purchase.transactions[0]!, shares: 1600 }] }];
    const copies = [
      ...[400, 1800, 2800].flatMap((shares) => ['2026-10-30', '2026-12-12', '2026-12-21', '2026-12-22'].map((day) => third(shares, day))),
      // The same purchase as one above under another ticker. It has the first day and the last filing number.
      third(1800, '2026-12-12', { ticker: 'ZULU' }),
      third(1800, '2026-12-21', { officerName: 'Cleo Fourth' }), third(1800, '2026-12-21', { issuerName: 'Zulu Fixture Holdings' }), third(1800, '2026-12-21', { issuerCik: '0009990077' }),
      third(400, '2026-12-21', { aff10b5One: '1' }), third(1800, '2026-12-21', { aff10b5One: '1' }), third(2800, '2026-12-21', { aff10b5One: '1' }),
    ];
    const seen = { verified: 0, withheld: 0 };
    const wrong: string[] = [];
    for (const others of [[], bram.slice(0, 1), bram]) copies.forEach((a, i) => copies.slice(i).forEach((b) => {
      const alone = (others.length === 0 ? [[]] : others.map((filing) => [filing])).flatMap((rest) => [shown([...rest, a]), shown([...rest, b])]);
      const both = shown([...others, a, b]);
      expect(shown([b, a, ...others.toReversed()])).toEqual(both);
      both.forEach((clusters, window) => {
        for (const issuer of new Set([...clusters.keys(), ...alone.flatMap((results) => [...results[window]!.keys()])])) {
          const given = alone.map((results) => results[window]!.get(issuer));
          const holds = new Set(given).size === 1 ? given[0] : undefined;
          seen[holds ? 'verified' : 'withheld']++;
          if (clusters.get(issuer) !== holds) wrong.push(JSON.stringify([others.length, window, clusters.get(issuer) ?? null, given]));
        }
      });
    }));
    expect(seen.verified).toBeGreaterThan(0);
    expect(seen.withheld).toBeGreaterThan(0);
    expect([wrong.length, wrong[0]]).toEqual([0, undefined]);
  });

  it.each<[string, string, string[]]>([
    ['of the same days', '2026-12-21', ['0009992003']],
    ['of an earlier week', '2026-12-31', ['0009992003', '0009992004']],
  ])('puts no total on officers and purchases %s that do not add up to it', (_, transDate, ciks) => {
    const ada = [...files].filter(([path]) => path.startsWith('raw/form4/') && path !== purchasePath).flatMap(([, bundle]) => bundle as Form4FilingInput[]);
    const [twice, ...others] = ciks.map((cik, i): Form4FilingInput => ({
      ...purchase, accession: `${cik}-26-000001`, filingDate: transDate, edgarAcceptanceTime: `${transDate}T1${5 + i}:00:00.000Z`, reportingOwners: [{ ...purchase.reportingOwners[0]!, cik, name: `Officer ${cik}` }],
      transactions: [{ ...purchase.transactions[0]!, accession: `${cik}-26-000001`, lineId: `${cik}-26-000001:ND:1`, transDate, shares: 1800 }],
    }));
    // Every choice of copies gives the same cluster, but its purchase is withheld.
    const [found] = buildForm4Clusters([...ada, purchase, ...others, twice!, { ...twice!, edgarAcceptanceTime: `${transDate}T15:01:00.000Z` }]).clustersByWindow['7d'];
    const { cluster, officers, trades } = found!;
    expect(cluster).toMatchObject({ status: 'withheld', totalUsd: officers.reduce((sum, { totalUsd }) => sum + totalUsd, 0) });
    expect(trades.filter((trade) => trade.transDate < cluster.windowStartDate || trade.transDate > cluster.windowEndDate)).toEqual([]);
  });

  it('shows the withheld purchase at both issuers when two copies name different ones', async () => {
    for (const given of withPurchases([purchase, { ...purchase, issuerCik: '0009990777', issuerName: 'Other Issuer' }])) {
      const { clustersByWindow, clusterDetails } = await derive(given);
      const own = clustersByWindow['14d'].clusters.filter(({ issuerCik }) => [purchase.issuerCik, '0009990777'].includes(issuerCik));
      expect(own.map(({ status, withheldTradeCount }) => [status, withheldTradeCount])).toEqual([['withheld', 1], ['withheld', 1]]);
      expect(own.flatMap(({ clusterId }) => clusterDetails[clusterId]!.trades.filter(({ accession }) => accession === purchase.accession).map(({ tradeStatus }) => tradeStatus))).toEqual(Array(2).fill('withheld_ambiguous_amendment'));
    }
  });

  it.each<[string, Form4FilingInput]>([
    ['another copy does not know the original or the time', dateOnly({ ...correction, dateOfOrigSub: null })],
    ['the bulk files say otherwise', dateOnly({ ...correction, sourceKind: 'bulk_tsv', filingDate: '2026-12-23', dateOfOrigSub: older.filingDate })],
  ])('counts a correction as before when %s', async (_, copy) => {
    expect(await claims(purchase, correction, copy)).toEqual(await claims(purchase, correction));
  });
});

describe('a 13F quarter', () => {
  const [olderPath, newerPath] = [pathOf('raw/13f/form13f-refresh-2026q3'), pathOf('raw/13f/form13f-refresh-2026q4')];
  const [older, newer] = [olderPath, newerPath].map((path) => files.get(path)) as [Form13fBundleInput, Form13fBundleInput];
  const [report, ...others] = older.filings as [Form13fBundleInput['filings'][number], ...Form13fBundleInput['filings']];

  it('with two originals is withheld, and so are the changes since it', async () => {
    const twice: Files = new Map([...files, ['raw/13f/form13f-zz.json', { ...older, filings: [{ ...report, accessionNumber: '0009991001-26-000013' }] }]]);
    const claims = async (given: Files, quarter: string) => {
      const { manager, positions } = (await derive(given)).managerHoldings[`${report.managerCik}|${quarter}|0`]!;
      return [manager.status, manager.sequenceStatus, ...new Set(positions.map(({ deltaStatus }) => deltaStatus))];
    };
    expect(await claims(files, '2026Q3')).toEqual(['verified', 'verified', 'held']);
    expect(await claims(twice, '2026Q3')).toEqual(['verified', 'verified', 'withheld_missing_or_partial_prior']);
    expect((await claims(twice, '2026Q2')).slice(0, 2)).toEqual(Array(2).fill('withheld_missing_or_ambiguous_amendment_chain'));
  });

  it.each<[string, Partial<Form13fBundleInput['filings'][number]>, string[]]>([
    ['its number', { amendmentNo: 2 }, ['2026Q2']],
    ['its kind of amendment', { amendmentType: 'NEW HOLDINGS' }, ['2026Q2']],
    ['its date', { filingDate: '2026-08-17' }, ['2026Q2']],
    ['its form', { formType: '13F-HR', amendmentNo: null, amendmentType: null }, ['2026Q2']],
    ['what it leaves out', { isConfidentialOmitted: 'Y' }, ['2026Q2']],
    ['its kind of report', { reportType: '13F COMBINATION REPORT' }, ['2026Q2']],
    ['a position', { holdings: report.holdings.map((holding, i) => (i === 0 ? { ...holding, sshPrnamt: holding.sshPrnamt + 100 } : holding)) }, ['2026Q2']],
    ['its quarter', { periodOfReport: newer.filings[0]!.periodOfReport }, ['2026Q2', '2026Q3']],
  ])('is withheld when two copies of an amendment disagree about %s', async (_, more, quarters) => {
    const fix = { ...report, accessionNumber: '0009991001-26-000014', formType: '13F-HR/A', amendmentNo: 1, amendmentType: 'RESTATEMENT', filingDate: '2026-08-14', edgarAcceptanceTime: '2026-08-14T16:05:12-04:00' } as const;
    let [deltas, reasons]: [string[], Array<string | null>] = [[], []];
    const statuses = async (...copies: object[]) => {
      [deltas, reasons] = [[], []];
      const results = [];
      for (const given of bothWays(copies.map((copy) => [copy]), 'raw/13f/form13f', files)) {
        const { managerHoldings } = await derive(new Map([...given].map(([path, bundle]) => [path, path.includes('form13f-zz') ? { schemaVersion: '1', filings: bundle } : bundle])));
        results.push(quarters.map((quarter) => managerHoldings[`${report.managerCik}|${quarter}|0`]!.manager.sequenceStatus));
        const { manager: { withheldReason }, positions } = managerHoldings[`${report.managerCik}|2026Q3|0`]!;
        deltas.push(...positions.map(({ deltaStatus }) => deltaStatus));
        reasons.push(managerHoldings[`${report.managerCik}|2026Q2|0`]!.manager.withheldReason, withheldReason);
      }
      expect(results[1]).toEqual(results[0]);
      return results[0];
    };
    expect(await statuses(fix, { ...fix, timestampPrecision: 'filing_date', edgarAcceptanceTime: '2026-08-14T23:59:59.000Z', amendmentNo: null })).toEqual(quarters.map(() => 'verified'));
    expect(new Set(deltas)).toEqual(new Set(['held']));
    expect(await statuses(fix, { ...fix, ...more })).toEqual(quarters.map(() => 'withheld_missing_or_ambiguous_amendment_chain'));
    expect(deltas).not.toContain('held');
    expect(reasons[0]).toContain(`Copies of filing ${fix.accessionNumber} disagree`);
  });

  it('is verified by exactly one original and every amendment up to the last, whatever the paths and copies', () => {
    const types = [['13F-HR', null, null], ['13F-HR/A', 1, 'RESTATEMENT'], ['13F-HR/A', 1, 'NEW HOLDINGS'], ['13F-HR/A', 2, 'RESTATEMENT'], ['13F-HR/A', 2, 'NEW HOLDINGS']] as const;
    const kinds = types.flatMap(([formType, amendmentNo, amendmentType]) => [report.filingDate, '2026-08-14'].map((filingDate) => ({ formType, amendmentNo, amendmentType, filingDate })));
    const claims = (bundles: unknown[]) => {
      const contents = new Map(bundles.map((bundle, i) => [`raw/13f/form13f-${i}.json`, Buffer.from(JSON.stringify(bundle))]));
      const { cohort } = run13fPipeline(mergeForm13fBundles([...contents.keys()].map((path) => ({ path, kind: 'raw', sha256: '0'.repeat(64), bytes: 1 })), contents));
      return {
        verified: cohort.managers.some(({ managerCik, periodOfReport, status }) => managerCik === report.managerCik && periodOfReport === report.periodOfReport && status === 'verified'),
        positions: [...cohort.positionsByManagerQuarter].filter(([key]) => key.startsWith(report.managerCik)),
      };
    };
    const seen = { verified: 0, withheld: 0 };
    const visit = (set: typeof kinds, from: number) => {
      if (set.length > 0) {
        const own = set.map((kind, i) => ({ schemaVersion: '1', filings: [{ ...report, ...kind, accessionNumber: `0009991001-26-00010${i}`, edgarAcceptanceTime: `${kind.filingDate}T16:05:12-04:00` }] }));
        const rest = [newer, { ...older, filings: others }];
        const result = claims([...rest, ...own]);
        const numbers = set.map(({ amendmentNo }) => amendmentNo ?? 0).sort();
        const dates = [...set].sort((a, b) => (a.amendmentNo ?? 0) - (b.amendmentNo ?? 0)).map(({ filingDate }) => filingDate);
        const complete = numbers.every((no, i) => no === i) && dates.every((date, i) => i === 0 || dates[i - 1]! <= date);
        expect([result.verified, set]).toEqual([complete, set]);
        expect(claims([...own.reverse(), ...rest, own[0]])).toEqual(result);
        seen[complete ? 'verified' : 'withheld']++;
      }
      if (set.length < 3) for (let i = from; i < kinds.length; i++) visit([...set, kinds[i]!], i);
    };
    visit([], 0);
    expect(Math.min(seen.verified, seen.withheld)).toBeGreaterThan(10);
  });
});

describe('the overview', () => {
  const clusterOf = async (given: Files) => (await derive(given)).overview.items.filter(({ id }) => id.startsWith(`cluster-${purchase.issuerCik}:`));

  it('shows a cluster once, on the day that a correction moved it to', async () => {
    const moved = amended('0009992002-26-000002', 1600, 'Amended to correct the date and number of the shares purchased on 2026-12-18.');
    moved.transactions[0]!.transDate = '2026-12-19';
    expect(await clusterOf(new Map([...files, ['raw/form4/form4-zz.json', [moved]]]))).toMatchObject([{ id: `cluster-${purchase.issuerCik}:14d:2026-12-19`, status: 'verified' }]);
  });

  it('keeps a cluster verified whose latest filing also has a withheld line', async () => {
    const added = amended('0009992002-26-000002', 1500, '', { remarks: null });
    expect(await clusterOf(new Map([...files, ['raw/form4/form4-zz.json', [added]]]))).toMatchObject([{ status: 'verified', edgarUrl: added.edgarUrl }]);
  });

  const entry = { id: 'campaign-0009990001:0009991777', issuerCik: first.issuerCik, ticker: null, issuerName: 'Saved', pillar: '13d', headline: 'Saved', filedAt: '2026-12-21', status: 'verified', withheldReason: null, edgarUrl: initial.edgarUrl };
  const override = { itemId: campaignId, aiProfile: fixture.activeAiProfile, status: 'verified', headline: 'Saved' };
  it.each<[string, unknown]>([
    ['raw/overview-items.json', [entry]], ['config/overview-items-old.json', [entry]],
    ['cache/extractions/legacy.json', override], [`cache/extractions/archive/${'a'.repeat(64)}.json`, override],
  ])('comes from the filings alone: a build stops at %s and says why', async (path, content) => {
    // Two copies of one initial name different lead filers, and a later initial settles one of the two campaigns.
    const later = { ...initial, accession: '0009991001-26-000009', filingDate: '2026-12-28', edgarAcceptanceTime: '2026-12-28T16:05:00-05:00' };
    const other = { ...first, campaignKey: '0009990001:0009991777', leadReportingGroupKey: '0009991777' };
    const given = new Map<string, unknown>([...files, ['raw/13d/campaign-zz.json', [other, { ...first, filings: [later] }]]]);
    await expect(derive(new Map([...given, [path, content]]))).rejects.toThrow(`${path}: saved overview entries are no longer read`);
    const { overview: { items }, campaignDetails } = await derive(given);
    expect(items.filter(({ pillar }) => pillar === '13d').map(({ id }) => id)).toEqual(Object.keys(campaignDetails).map((key) => `campaign-${key}`));
  });
});
