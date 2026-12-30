import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { releaseApi, verifyCampaign, verifyCluster, verifyOverlap, verifyPivot } from '../../src/cli/verify-sec-api.ts';
import { limitSecResponse, requireFilingSample, requireLiveInputs, validationScope } from '../../src/cli/verify-sec.ts';
import { MANIFEST_FILE, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import {
  ApiEnvelopeSchema,
  CampaignDetailSchema,
  CampaignsListDataSchema,
  Form4ClusterDetailSchema,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  ReleaseManifestSchema,
  TickerPivotDataSchema,
  type CampaignDetail,
  type Form13fSharedHolding,
  type OverlapPair,
} from '../../src/shared/contracts.ts';
import type { GuestRelease } from '../../src/shared/publication.ts';

const issuer = '0001944048';
const quarters = ['2026Q2', '2026Q3'] as const;
const purchaseAccessions = ['0001960001-26-000601', '0001960002-26-000602'];
const args = [
  '--live', '--issuer-cik', issuer, '--13d-quarter', '2025-Q3', '--13d-quarter', '2025-Q4',
  '--form4-quarter', '2025-Q4', '--13f-archive-quarter', '2026-Q1',
  '--13f-manager-cik', '0001517137', '--13f-manager-cik', '0001791786',
];
const today = new Date('2026-07-01T00:00:00Z');

describe('live SEC validation scope and provenance', () => {
  it('requires explicit live opt-in and bounded scope', () => {
    expect(() => validationScope(args.slice(1), today)).toThrow('Pass --live');
    expect(() => validationScope([...args, '--limit', '76'], today)).toThrow('--limit');
    expect(() => validationScope([...args, '--13d-quarter', '2026-Q2'], today)).toThrow('two consecutive');
    expect(() => validationScope([...args, '--issuer-cik', '1944048x'], today)).toThrow('nonzero SEC CIK');
    expect(() => validationScope([...args, '--13f-archive-quarter', '2026-Q3'], today)).toThrow('completed quarter');
    expect(() => validationScope([...args, '--data-dir', 'data'], today)).toThrow(/Unknown option/);
    expect(() => validationScope(args.slice(0, -2), today)).toThrow('two distinct');
    expect(() => validationScope([...args.slice(0, -1), '1517137'], today)).toThrow('two distinct');
    expect(validationScope(args, today)).toMatchObject({
      issuer, archives: ['2025Q4', '2026Q1'], reportQuarters: ['2025Q3', '2025Q4'], priceIssuers: [issuer],
      managerCiks: ['0001517137', '0001791786'],
    });
  });

  it('bounds both declared and streamed response sizes', async () => {
    await expect(limitSecResponse(new Response('large', { headers: { 'content-length': '9' } }), 4)).rejects.toThrow('download limit');
    const streamed = await limitSecResponse(new Response('large'), 4);
    await expect(streamed.arrayBuffer()).rejects.toThrow('download limit');
    expect(await (await limitSecResponse(new Response('fits'), 4)).text()).toBe('fits');
  });

  it('uses an earliest 13F archive pair with both report ends after the Form 4 cutoff', () => {
    expect(() => validationScope([...args, '--13f-archive-quarter', '2023-Q3'], today)).toThrow('from 2023-Q4 onward');
    expect(validationScope([...args, '--13f-archive-quarter', '2023-Q4'], today)).toMatchObject({
      archives: ['2023Q3', '2023Q4'], reportQuarters: ['2023Q2', '2023Q3'],
    });
  });

  it('returns a nonzero blocked exit when SEC_USER_AGENT is missing', async () => {
    const cli = fileURLToPath(new URL('../../src/cli/verify-sec.ts', import.meta.url));
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', cli, ...args], {
      env: { ...process.env, SEC_USER_AGENT: '' },
    })).rejects.toMatchObject({
      code: 2, stdout: '', stderr: expect.stringContaining('BLOCKED | Set SEC_USER_AGENT'),
    });
  });

  it('fails for empty or partial samples but allows the explicit selection cap', () => {
    expect(() => requireFilingSample({ discovered: 0, ingested: 0, failures: [] }, 25, 'Check quarter.'))
      .toThrow('0 discovered, 0 selected, 0 ingested, 0 failed. Check quarter.');
    expect(() => requireFilingSample({
      discovered: 40, ingested: 24, failures: [{ accession: 'bad-accession', message: 'HTTP 404' }],
    }, 25, 'Check quarter.')).toThrow('25 selected, 24 ingested, 1 failed. bad-accession HTTP 404.');
    expect(requireFilingSample({ discovered: 40, ingested: 25, failures: [] }, 25, 'Check quarter.'))
      .toBe('40 discovered, 25 selected, 25 ingested, 0 failed.');
  });
});

describe('SEC evidence checks against an offline Postgres/PGlite release', () => {
  let manager: SnapshotManager | undefined;
  let dataDir: string | undefined;
  let release: GuestRelease;
  let app: ReturnType<typeof createApp>;
  let api: ReturnType<typeof releaseApi>;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'verify-sec-test-'));
    await buildSampleDemoRelease(dataDir);
    manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir) });
    await manager.refresh();
    release = (await manager.getCurrentInfo())!;
    app = createApp(manager);
    api = releaseApi(app, release.releaseId, release.builtAt);
  }, 120_000);

  afterAll(async () => {
    await manager?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('checks amendment, exhibit, attributed purchases, 13F comparisons and a shared pivot', async () => {
    const campaign = await verifyCampaign(api, issuer);
    const cluster = await verifyCluster(api, issuer, new Set(purchaseAccessions));
    const overlap = await verifyOverlap(api, issuer, quarters, [[issuer], [issuer]]);
    expect(overlap).toMatchObject({ ticker: 'KVUE', managers: ['0001517137', '0001791786'] });
    expect(await verifyPivot(api, issuer, quarters, { ...campaign, ...cluster, ...overlap }))
      .toMatchObject({ detail: expect.stringContaining('KVUE') });
    await expect(verifyPivot(api, issuer, quarters, { ...campaign, ...cluster, ...overlap, clusterId: 'missing' }))
      .rejects.toThrow('did not join');
    await expect(verifyOverlap(api, issuer, quarters, [[issuer], ['0000000001']]))
      .rejects.toThrow('matching the dated Form 4 price issuers');
  });

  it('rejects an empty pillar, withheld-only clusters and a missing prior quarter', async () => {
    await expect(verifyCampaign(api, '0001900001')).rejects.toThrow('No Schedule 13D campaigns');
    await expect(verifyCluster(api, '0001900004', new Set())).rejects.toThrow(/No verified .*1 withheld/);
    await expect(verifyOverlap(api, issuer, ['2026Q1', '2026Q2'])).rejects.toThrow(/2026Q1: 0 overlap pair\(s\), no managers/);
  });

  it('requires purchases from the selected cluster sample even when another window verifies', async () => {
    const earlierSaleAccession = '0001960001-26-000550';
    await expect(verifyCluster(api, issuer, new Set([earlierSaleAccession]))).rejects.toThrow(
      'lacks qualifying purchases from the selected Form 4 sample (qualifying officers 0, purchase total 0 USD)',
    );
    await expect(verifyCluster(api, issuer, new Set([earlierSaleAccession, purchaseAccessions[0]!]))).rejects.toThrow(
      'lacks qualifying purchases from the selected Form 4 sample (qualifying officers 1',
    );
    await expect(verifyCluster(api, issuer, new Set([earlierSaleAccession, ...purchaseAccessions]))).resolves.toMatchObject({
      detail: expect.stringContaining('selected-sample purchase evidence for 2 officers'),
    });
  });

  it('requires the selected purchases alone to meet the cluster dollar threshold', async () => {
    const withSupplementalPurchases = releaseApi({
      request: async (input) => {
        const response = await app.request(input);
        if (!String(input).startsWith('/api/clusters/')) return response;
        const body = ApiEnvelopeSchema(Form4ClusterDetailSchema).parse(await response.json());
        body.data.trades = body.data.trades.flatMap((trade) => [
          { ...trade, totalUsd: 30_000 },
          { ...trade, accession: 'price-only', tradeId: `price-only:${trade.tradeId}`, totalUsd: trade.totalUsd - 30_000 },
        ]);
        return Response.json(body);
      },
    }, release.releaseId, release.builtAt);
    await expect(verifyCluster(withSupplementalPurchases, issuer, new Set(purchaseAccessions))).rejects.toThrow(
      'lacks qualifying purchases from the selected Form 4 sample (qualifying officers 2, purchase total 60000 USD)',
    );
  });

  /** The list names only the top holdings of a pair, so `changePair` changes the list and `change` the pair's own answer. */
  function withOverlapResponse(
    change: (url: URL, holdings: Form13fSharedHolding[]) => void, wrongScope = false, changePair: (url: URL, pair: OverlapPair) => void = () => {},
  ) {
    return releaseApi({
      request: async (input) => {
        const response = await app.request(input);
        const url = new URL(String(input), 'http://local');
        if (url.pathname === '/api/overlap') {
          const body = ApiEnvelopeSchema(OverlapListDataSchema).parse(await response.json());
          if (wrongScope) body.data.commonStockOnly = false;
          for (const edge of body.data.edges) changePair(url, edge);
          return Response.json(body);
        }
        if (url.pathname.startsWith('/api/overlap/edges/')) {
          const body = ApiEnvelopeSchema(OverlapEdgeDetailSchema).parse(await response.json());
          change(url, body.data.edge.sharedHoldings);
          return Response.json(body);
        }
        if (url.pathname.endsWith('/pivot')) {
          const body = ApiEnvelopeSchema(TickerPivotDataSchema).parse(await response.json());
          body.data.ticker = null;
          return Response.json(body);
        }
        return response;
      },
    }, release.releaseId, release.builtAt);
  }

  it('rejects a mismatched stock filter or an ETF carrying the same issuer CIK', async () => {
    await expect(verifyOverlap(withOverlapResponse(() => {}, true), issuer, quarters)).rejects.toThrow('common-stock-only scope');
    const etf = withOverlapResponse((_url, holdings) => {
      for (const row of holdings) if (row.issuerCik === issuer) row.securityType = 'etf';
    });
    await expect(verifyOverlap(etf, issuer, quarters)).rejects.toThrow('No verified two-quarter 13F overlap');
  });

  it('rejects missing deltas and changes to detail or issuer-filtered evidence', async () => {
    const missing = withOverlapResponse((_url, holdings) => {
      for (const row of holdings) if (row.issuerCik === issuer) row.managerAWeightDeltaBps = null;
    });
    await expect(verifyOverlap(missing, issuer, quarters)).rejects.toThrow('No verified two-quarter 13F overlap');

    const wrongDetail = withOverlapResponse((url, holdings) => {
      if (!url.pathname.includes('/edges/')) return;
      for (const row of holdings) if (row.issuerCik === issuer) row.managerAShareDeltaPct = 98765;
    });
    await expect(verifyOverlap(wrongDetail, issuer, quarters)).rejects.toThrow('did not confirm the same common-stock holding, weights, deltas');

    const wrongFiltered = withOverlapResponse(() => {}, false, (url, pair) => {
      if (!url.searchParams.has('issuer') || url.searchParams.get('quarter') !== quarters[1]) return;
      for (const row of pair.topHoldings) if (row.issuerCik === issuer) row.issuerCik = '0000000001';
    });
    await expect(verifyOverlap(wrongFiltered, issuer, quarters)).rejects.toThrow('did not return the same 2026Q3 manager pair');
  });

  it.each(['managerAWeightPct', 'managerBWeightPct', 'minWeightPct'] as const)(
    'rejects a witness with zero %s', async (key) => {
      const zeroWeight = withOverlapResponse((_url, holdings) => {
        for (const row of holdings) if (row.issuerCik === issuer) row[key] = 0;
      });
      await expect(verifyOverlap(zeroWeight, issuer, quarters)).rejects.toThrow('No verified two-quarter 13F overlap');
    },
  );

  it('rejects a change to a manager weight even when the minimum stays the same', async () => {
    const changeWeights = (holdings: Form13fSharedHolding[]) => {
      for (const row of holdings) {
        if (row.issuerCik !== issuer) continue;
        const larger = row.managerAWeightPct >= row.managerBWeightPct ? 'managerAWeightPct' : 'managerBWeightPct';
        row[larger] += (100 - row[larger]) / 2;
      }
    };
    const wrongDetail = withOverlapResponse((url, holdings) => {
      if (url.pathname.includes('/edges/')) changeWeights(holdings);
    });
    await expect(verifyOverlap(wrongDetail, issuer, quarters)).rejects.toThrow('did not confirm the same common-stock holding, weights');
    for (const quarter of quarters) {
      const wrongFiltered = withOverlapResponse(() => {}, false, (url, pair) => {
        if (url.searchParams.has('issuer') && url.searchParams.get('quarter') === quarter) pair.overlapPct /= 2;
      });
      await expect(verifyOverlap(wrongFiltered, issuer, quarters)).rejects.toThrow(`did not return the same ${quarter} manager pair, overlap`);
    }
  });

  it('accepts an absent ticker when the holding and pivot match by issuer', async () => {
    const untickered = withOverlapResponse((_url, holdings) => {
      for (const row of holdings) if (row.issuerCik === issuer) row.ticker = null;
    });
    const overlap = await verifyOverlap(untickered, issuer, quarters);
    expect(overlap.ticker).toBeNull();
    const campaign = await verifyCampaign(api, issuer);
    const cluster = await verifyCluster(api, issuer, new Set(purchaseAccessions));
    await expect(verifyPivot(untickered, issuer, quarters, { ...campaign, ...cluster, ...overlap })).resolves.toMatchObject({
      detail: expect.stringContaining(issuer),
    });
  });

  it('requires a campaign baseline and clean EX-99 exhibit text', async () => {
    const withoutEvidence = (remove: (campaign: CampaignDetail) => void) => releaseApi({
      request: async (input) => {
        const response = await app.request(input);
        if (!String(input).startsWith('/api/campaigns/')) return response;
        const body = ApiEnvelopeSchema(CampaignDetailSchema).parse(await response.json());
        remove(body.data);
        return Response.json(body);
      },
    }, release.releaseId, release.builtAt);

    const orphaned = withoutEvidence((data) => {
      data.filings = data.filings.filter((filing) => filing.formType === 'SCHEDULE 13D/A');
    });
    await expect(verifyCampaign(orphaned, issuer)).rejects.toThrow('Campaigns with resolved amendments: 0');

    const withheld = withoutEvidence((data) => {
      for (const filing of data.filings) {
        filing.exhibits = filing.exhibits.map((exhibit) => ({
          ...exhibit, parseState: 'withheld', parseQuality: 'withheld_exhibit_parse_failed', blockCount: 0,
        }));
      }
    });
    await expect(verifyCampaign(withheld, issuer)).rejects.toThrow('Exhibit quality: withheld_exhibit_parse_failed');

    const wrongType = withoutEvidence((data) => {
      for (const filing of data.filings) for (const exhibit of filing.exhibits) exhibit.docType = 'EX-10.1';
    });
    await expect(verifyCampaign(wrongType, issuer)).rejects.toThrow('Exhibit quality: none');

    const restarted = withoutEvidence((data) => {
      data.filings.unshift({ ...data.filings[0]!, accession: 'earlier-initial' });
    });
    await expect(verifyCampaign(restarted, issuer)).resolves.toMatchObject({ campaignKey: expect.stringContaining(issuer) });

    const numberedInitial = withoutEvidence((data) => {
      for (const filing of data.filings) if (filing.amendmentNo > 0) filing.formType = 'SCHEDULE 13D';
    });
    await expect(verifyCampaign(numberedInitial, issuer)).resolves.toMatchObject({ campaignKey: expect.stringContaining(issuer) });

    const noCurrentAmendment = withoutEvidence((data) => {
      data.filings.push({ ...data.filings[0]!, accession: 'new-initial' });
    });
    await expect(verifyCampaign(noCurrentAmendment, issuer)).rejects.toThrow('Campaigns with resolved amendments: 0');
  });

  it('rejects a real fixture-backed release and an incomplete manifest', async () => {
    const manifest = ReleaseManifestSchema.parse(JSON.parse(
      await readFile(join(releasesDirFor(dataDir!), release.releaseId, MANIFEST_FILE), 'utf8')));
    const outputs = {
      campaigns: [join(dataDir!, 'raw/13d/campaign-live.json')],
      form4: [join(dataDir!, 'raw/form4/form4-daily-live.json')],
      archives: [join(dataDir!, 'raw/13f/form13f-2026q3-live.json'), join(dataDir!, 'raw/13f/form13f-2026q4-live.json')],
      tickers: [join(dataDir!, 'raw/13f/company_tickers.json')],
    } as const satisfies Parameters<typeof requireLiveInputs>[2];
    expect(() => requireLiveInputs(dataDir!, manifest, outputs)).toThrow(/fixture-only|did not declare EDGAR provenance/);
    // Model a manifest that lists only the prior Form 13F archive. Never alter the sample release.
    const inputs = ['raw/13d/campaign-live.json', 'raw/form4/form4-daily-live.json', 'raw/13f/form13f-2026q3-live.json']
      .map((path) => ({ path, kind: 'raw' as const, sha256: '0'.repeat(64), bytes: 10 }));
    const partial = {
      releaseId: 'hypothetical', builtAt: manifest.builtAt, schemaVersion: manifest.schemaVersion, activeAiProfile: null,
      stats: manifest.stats, inputs, sourceMode: 'edgar_release' as const,
    };
    expect(() => requireLiveInputs(dataDir!, partial, outputs)).toThrow(/freshly ingested Form 13F/);
  });

  it('rejects a release conflict', async () => {
    const invalid = releaseApi(app, 'missing-release', release.builtAt);
    await expect(invalid('/api/campaigns', CampaignsListDataSchema)).rejects.toThrow('HTTP 409');
  });
});
