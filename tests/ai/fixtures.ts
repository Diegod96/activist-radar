/** Offline campaign fixtures shared by the tests/ai suites. */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReconstructCampaignInput } from '../../src/ingest/13d/state-machine.ts';

export const ACCESSION = '0000000001-25-000001';
export const P0 = `${ACCESSION}:item4:0`;
export const P1 = `${ACCESSION}:item4:1`;
export const P2 = `${ACCESSION}:item4:2`;

export const ITEM4_BLOCKS = [
  'The Reporting Persons intend to engage with the Board regarding a strategic review of the Issuer, including a potential sale of the Company.',
  'The Reporting Persons may seek board representation and intend to nominate director candidates at the next annual meeting.',
  'Except as set forth herein, the Reporting Persons have no present plans or proposals.',
];

export function campaignInput(item4Blocks: ReadonlyArray<string> = ITEM4_BLOCKS): ReconstructCampaignInput {
  return {
    campaignKey: '0001234567:group-a',
    issuerCik: '0001234567',
    ticker: 'ACME',
    issuerName: 'Acme Corp',
    leadReportingGroupKey: 'group-a',
    leadActivistName: 'Example Capital LP',
    filings: [
      {
        accession: ACCESSION,
        formType: 'SCHEDULE 13D',
        amendmentNo: 0,
        filingDate: '2025-02-01',
        edgarAcceptanceTime: '2025-02-01T16:00:00.000Z',
        previouslyFiledFlag: false,
        item4Text: item4Blocks.join('\n\n'),
        item4Blocks,
        reportingPersons: [],
        exhibits: [],
        exhibitBlocks: [],
        edgarUrl: 'https://www.sec.gov/Archives/edgar/data/1234567/000000000125000001.txt',
      },
    ],
  };
}

/** A schema-valid extraction citing allowed paragraphs. */
export const VALID_OUTPUT = {
  catalysts: [
    {
      catalystType: 'strategic_alternatives',
      actionStance: 'exploring',
      summary: 'Engage the Board on a strategic review including a potential sale.',
      paragraphIds: [P0],
    },
    {
      catalystType: 'board_representation',
      actionStance: 'proposing',
      summary: 'Seek board representation by nominating directors.',
      paragraphIds: [P1],
    },
  ],
};

/** Schema-valid but cites a paragraph ID that is not in scope. */
export const HALLUCINATED_OUTPUT = {
  catalysts: [
    {
      catalystType: 'strategic_alternatives',
      actionStance: 'exploring',
      summary: 'Engage the Board on a strategic review.',
      paragraphIds: [`${ACCESSION}:item4:99`],
    },
  ],
};

export async function makeTempDir(prefix = 'activist-ai-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Sidecar JSON files in `dir` (ignores temp files). */
export async function sidecarFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
