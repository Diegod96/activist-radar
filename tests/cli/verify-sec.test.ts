import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releaseApi, verifyCampaign, verifyCluster, verifyOverlap, verifyPivot } from '../../src/cli/verify-sec-api.ts';
import { requireFilingSample, requireLiveInputs, validationScope } from '../../src/cli/verify-sec.ts';
import { buildRelease, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import {
  ApiEnvelopeSchema,
  CampaignDetailSchema,
  CampaignsListDataSchema,
  type CampaignDetail,
  type Form4FilingInput,
  type ReleaseManifest,
} from '../../src/shared/contracts.ts';

const issuer = '0001944048';
const args = [
  '--live', '--issuer-cik', issuer, '--13d-quarter', '2025-Q3', '--13d-quarter', '2025-Q4',
  '--form4-quarter', '2025-Q4', '--13f-archive-quarter', '2026-Q1',
];
const today = new Date('2026-07-01T00:00:00Z');
const fixture = (name: string) => readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

describe('live SEC validation scope and provenance', () => {
  it('requires explicit live opt-in and bounded scope', () => {
    expect(() => validationScope(args.slice(1), today)).toThrow('Pass --live');
    expect(() => validationScope([...args, '--limit', '76'], today)).toThrow('--limit');
    expect(() => validationScope([...args, '--13d-quarter', '2026-Q2'], today)).toThrow('two consecutive');
    expect(() => validationScope([...args, '--issuer-cik', '1944048x'], today)).toThrow('nonzero SEC CIK');
    expect(() => validationScope([...args, '--13f-archive-quarter', '2026-Q3'], today)).toThrow('completed quarter');
    expect(() => validationScope([...args, '--data-dir', 'data'], today)).toThrow(/Unknown option/);
    expect(validationScope(args, today)).toMatchObject({
      issuer, archives: ['2025Q4', '2026Q1'], reportQuarters: ['2025Q3', '2025Q4'],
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

describe('SEC evidence checks against an offline DuckDB release', () => {
  let manager: SnapshotManager | undefined;
  let dataDir: string | undefined;
  let release: ReleaseManifest;
  let app: ReturnType<typeof createApp>;
  let api: ReturnType<typeof releaseApi>;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'verify-sec-test-'));
    const form4: Form4FilingInput[] = JSON.parse(await fixture('phase3-form4.json'));
    // Let the sample's verified 30-day cluster share the campaign/overlap issuer.
    const purchases = form4.map((row) => row.issuerCik === '0001900001'
      ? { ...row, issuerCik: issuer, issuerName: 'Kenvue Inc.', ticker: 'KVUE' }
      : row);
    const files = [
      ['raw/13d/phase1-campaigns.json', await fixture('phase1-campaigns.json')],
      ['raw/form4/phase3-form4.json', JSON.stringify(purchases)],
      ['raw/13f/phase4-13f.json', await fixture('phase4-13f.json')],
    ] as const;
    for (const [path, content] of files) {
      const dest = join(dataDir, path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content);
    }
    release = await buildRelease({ dataDir });
    manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir) });
    await manager.refresh();
    app = createApp(manager);
    api = releaseApi(app, release.releaseId, release.builtAt);
  });

  afterAll(async () => {
    await manager?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('checks amendment, exhibit, attributed purchases, 13F comparisons and a shared pivot', async () => {
    const quarters = ['2026Q2', '2026Q3'] as const;
    const campaign = await verifyCampaign(api, issuer);
    const cluster = await verifyCluster(api, issuer);
    const overlap = await verifyOverlap(api, issuer, quarters);
    expect(overlap).toMatchObject({ ticker: 'KVUE', managers: ['0001517137', '0001791786'] });
    expect(await verifyPivot(api, issuer, quarters, { ...campaign, ...cluster, ...overlap }))
      .toMatchObject({ detail: expect.stringContaining('KVUE') });
    await expect(verifyPivot(api, issuer, quarters, { ...campaign, ...cluster, ...overlap, clusterId: 'missing' }))
      .rejects.toThrow('did not join');
  });

  it('rejects an empty pillar, withheld-only clusters and a missing prior quarter', async () => {
    await expect(verifyCampaign(api, '0001900001')).rejects.toThrow('No Schedule 13D campaigns');
    await expect(verifyCluster(api, '0001900004')).rejects.toThrow(/No verified .*1 withheld/);
    await expect(verifyOverlap(api, issuer, ['2026Q1', '2026Q2'])).rejects.toThrow(/2026Q1: 0 overlap pair\(s\), no managers/);
  });

  it('requires a campaign baseline and clean exhibit text', async () => {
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
  });

  it('rejects a real fixture-backed release and an incomplete manifest', () => {
    const outputs = {
      campaigns: [join(dataDir!, 'raw/13d/campaign-live.json')],
      form4: join(dataDir!, 'raw/form4/form4-daily-live.json'),
      archives: [join(dataDir!, 'raw/13f/form13f-2026q3-live.json'), join(dataDir!, 'raw/13f/form13f-2026q4-live.json')],
    } as const satisfies Parameters<typeof requireLiveInputs>[2];
    expect(() => requireLiveInputs(dataDir!, release, outputs)).toThrow(/fixture-only|did not declare EDGAR provenance/);
    const inputs = release.inputs.map((input) => ({
      ...input,
      path: input.path.replace('phase1-campaigns', 'campaign-live')
        .replace('phase3-form4', 'form4-daily-live').replace('phase4-13f', 'form13f-2026q3-live'),
    }));
    const partial = { ...release, inputs, sourceMode: 'edgar_release' as const };
    expect(() => requireLiveInputs(dataDir!, partial, outputs)).toThrow(/freshly ingested Form 13F/);
  });

  it('rejects a release conflict', async () => {
    const invalid = releaseApi(app, 'missing-release', release.builtAt);
    await expect(invalid('/api/campaigns', CampaignsListDataSchema)).rejects.toThrow('HTTP 409');
  });
});
