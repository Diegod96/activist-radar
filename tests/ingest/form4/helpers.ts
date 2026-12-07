/** Builders for hand-written Form 4 test filings (validated against the shared schema) and test ZIPs. */
import { crc32, deflateRawSync } from 'node:zlib';
import {
  Form4FilingInputSchema,
  type Form4FilingInput,
  type Form4Footnote,
  type Form4ReportingOwner,
} from '../../../src/shared/contracts.ts';

export function owner(cik: string, name: string, relationships: string[], officerTitle: string | null = null): Form4ReportingOwner {
  return {
    cik,
    name,
    relationships,
    isOfficer: relationships.includes('OFFICER'),
    isDirector: relationships.includes('DIRECTOR'),
    isTenPercentOwner: relationships.includes('TENPERCENTOWNER'),
    officerTitle,
  };
}

export interface LineSpec {
  date: string;
  shares: number;
  price: number | null;
  code?: string;
  di?: 'D' | 'I' | null;
  nature?: string | null;
  fn?: string[];
  title?: string;
}

export interface FilingSpec {
  accession: string;
  formType?: '4' | '4/A';
  issuerCik?: string;
  filingDate: string;
  acceptedAt?: string;
  owners: Form4ReportingOwner[];
  lines: LineSpec[];
  footnotes?: Form4Footnote[];
  aff10b5One?: '0' | '1' | null;
  dateOfOrigSub?: string | null;
  remarks?: string | null;
}

export function makeFiling(spec: FilingSpec): Form4FilingInput {
  const issuerCik = spec.issuerCik ?? '0001900001';
  return Form4FilingInputSchema.parse({
    accession: spec.accession,
    formType: spec.formType ?? '4',
    sourceKind: 'daily_xml',
    timestampPrecision: 'acceptance_datetime',
    issuerCik,
    issuerName: 'Test Issuer Inc',
    ticker: 'TEST',
    filingDate: spec.filingDate,
    edgarAcceptanceTime: spec.acceptedAt ?? `${spec.filingDate}T21:00:00.000Z`,
    dateOfOrigSub: spec.dateOfOrigSub ?? null,
    aff10b5One: spec.aff10b5One === undefined ? '0' : spec.aff10b5One,
    remarks: spec.remarks ?? null,
    reportingOwners: spec.owners,
    footnotes: spec.footnotes ?? [],
    transactions: spec.lines.map((line, i) => ({
      lineId: `${spec.accession}:ND:${i + 1}`,
      accession: spec.accession,
      securityTitle: line.title ?? 'Common Stock',
      transDate: line.date,
      transCode: line.code ?? 'P',
      acquiredDisposedCode: 'A',
      shares: line.shares,
      pricePerShare: line.price,
      directOrIndirect: line.di === undefined ? 'D' : line.di,
      natureOfOwnership: line.nature ?? null,
      footnoteIds: line.fn ?? [],
    })),
    edgarUrl: `https://www.sec.gov/Archives/edgar/data/${Number(issuerCik)}/${spec.accession.replace(/-/g, '')}/${spec.accession}-index.htm`,
  });
}

export const CEO = owner('0001910001', 'RIVERA MARIA', ['DIRECTOR', 'OFFICER'], 'Chief Executive Officer');
export const CFO = owner('0001910002', 'CHEN DAVID', ['OFFICER'], 'Chief Financial Officer');
export const COO = owner('0001910003', 'PATEL ANIL', ['OFFICER'], 'Chief Operating Officer');
export const TEN_PCT_CEO_TITLE = owner('0001910004', 'STONE ROBERT', ['TENPERCENTOWNER'], 'Chief Executive Officer');
export const DIRECTOR_ONLY = owner('0001910006', 'BAKER LEE', ['DIRECTOR'], 'Chief Executive Officer');
export const FAMILY_TRUST = owner('0001910007', 'RIVERA FAMILY TRUST', ['TENPERCENTOWNER']);

/** Minimal ZIP writer (stored or deflate) for tests. */
export function buildZip(files: Array<{ name: string; data: Buffer; method: 0 | 8 }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const body = file.method === 8 ? deflateRawSync(file.data) : file.data;
    const crc = crc32(file.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(file.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(file.method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}
