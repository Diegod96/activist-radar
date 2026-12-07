import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ExhibitBlockSchema,
  ReportingPersonSchema,
  Schedule13dFormTypeSchema,
} from '../../../src/shared/contracts.ts';
import { sha256String } from '../../../src/shared/hash.ts';
import {
  normalizeAcceptanceDateTime,
  normalizeWhitespace,
  parsePrimaryDoc13dXml,
  parseSgmlAcceptanceDateTime,
  splitItem4Paragraphs,
} from '../../../src/ingest/13d/xml-parser.ts';

const IsoWithOffset = z.iso.datetime({ offset: true });

/** Initial SCHEDULE 13D: two reporting persons, 13G -> 13D switch, acceptance time in XML. */
const INITIAL_13D_XML = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13D" xmlns:com="http://www.sec.gov/edgar/common">
  <headerData>
    <submissionType>SCHEDULE 13D</submissionType>
    <acceptanceDateTime>20250115163012</acceptanceDateTime>
    <filerInfo>
      <filer><filerCredentials><cik>0001517137</cik></filerCredentials></filer>
    </filerInfo>
  </headerData>
  <formData>
    <coverPageHeader>
      <securitiesClassTitle>Common Stock, $0.001 par value</securitiesClassTitle>
      <dateOfEvent>01/06/2025</dateOfEvent>
      <previouslyFiledFlag>Y</previouslyFiledFlag>
      <issuerInfo>
        <issuerCIK>0000320193</issuerCIK>
        <issuerCUSIP>037833100</issuerCUSIP>
        <issuerName>Example Corp</issuerName>
      </issuerInfo>
    </coverPageHeader>
    <reportingPersons>
      <reportingPersonInfo>
        <reportingPersonCIK>0001517137</reportingPersonCIK>
        <reportingPersonNoCIK>N</reportingPersonNoCIK>
        <reportingPersonName>Starboard Value LP</reportingPersonName>
        <soleVotingPower>5,000,000</soleVotingPower>
        <sharedVotingPower>0</sharedVotingPower>
        <soleDispositivePower>5000000</soleDispositivePower>
        <sharedDispositivePower>0</sharedDispositivePower>
        <aggregateAmountOwned>5000000</aggregateAmountOwned>
        <percentOfClass>6.2</percentOfClass>
        <typeOfReportingPerson>PN</typeOfReportingPerson>
        <typeOfReportingPerson>IA</typeOfReportingPerson>
      </reportingPersonInfo>
      <reportingPersonInfo>
        <reportingPersonNoCIK>Y</reportingPersonNoCIK>
        <reportingPersonName>Jeffrey C. Smith</reportingPersonName>
        <soleVotingPower>0</soleVotingPower>
        <sharedVotingPower>5000000</sharedVotingPower>
        <soleDispositivePower>0</soleDispositivePower>
        <sharedDispositivePower>5000000</sharedDispositivePower>
        <aggregateAmountOwned>5000000</aggregateAmountOwned>
        <percentOfClass>6.2%</percentOfClass>
        <typeOfReportingPerson>IN</typeOfReportingPerson>
      </reportingPersonInfo>
    </reportingPersons>
    <items1To7>
      <item4>
        <transactionPurpose>The Reporting Persons purchased the Shares because they believe the
Shares are undervalued.

The Reporting Persons intend to engage with the Board regarding   board composition,
capital allocation and strategic alternatives.

The Reporting Persons may nominate director candidates at the 2025 annual meeting.</transactionPurpose>
      </item4>
    </items1To7>
  </formData>
</edgarSubmission>`;

/** Amendment No. 3: single reporting person (non-array XML output), no acceptance time in XML. */
const AMENDMENT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13D">
  <headerData><submissionType>SCHEDULE 13D/A</submissionType></headerData>
  <formData>
    <coverPageHeader>
      <amendmentNo>3</amendmentNo>
      <previouslyFiledFlag>false</previouslyFiledFlag>
      <issuerInfo>
        <issuerCIK>320193</issuerCIK>
        <issuerName>Example Corp</issuerName>
      </issuerInfo>
    </coverPageHeader>
    <reportingPersons>
      <reportingPersonInfo>
        <reportingPersonCIK>0001517137</reportingPersonCIK>
        <reportingPersonName>Starboard Value LP</reportingPersonName>
        <aggregateAmountOwned>4200000</aggregateAmountOwned>
        <percentOfClass>5.1</percentOfClass>
        <typeOfReportingPerson>PN</typeOfReportingPerson>
      </reportingPersonInfo>
    </reportingPersons>
    <items1To7>
      <item4><transactionPurpose><p>Item 4 is hereby amended to add the following:</p><p>On February 14, 2025, the Reporting Persons delivered a letter to the Board.</p></transactionPurpose></item4>
    </items1To7>
  </formData>
</edgarSubmission>`;

const SGML_HEADER = `<SEC-HEADER>0000921895-25-000456.hdr.sgml : 20250214
<ACCEPTANCE-DATETIME>20250214163012
ACCESSION NUMBER:		0000921895-25-000456
CONFORMED SUBMISSION TYPE:	SCHEDULE 13D/A
`;

describe('acceptance time', () => {
  it('converts EDGAR Eastern YYYYMMDDHHMMSS to ISO with the right DST offset', () => {
    expect(parseSgmlAcceptanceDateTime(SGML_HEADER)).toBe('2025-02-14T16:30:12-05:00');
    expect(parseSgmlAcceptanceDateTime('ACCEPTANCE-DATETIME: 20250715093000')).toBe('2025-07-15T09:30:00-04:00');
    expect(parseSgmlAcceptanceDateTime('<acceptanceDateTime>2025-03-09T03:00:00</acceptanceDateTime>')).toBe(
      '2025-03-09T03:00:00-04:00',
    );
    expect(normalizeAcceptanceDateTime('20250309015959')).toBe('2025-03-09T01:59:59-05:00');
    expect(normalizeAcceptanceDateTime('20251102020000')).toBe('2025-11-02T02:00:00-05:00');
    expect(normalizeAcceptanceDateTime('2025-02-14T21:30:12Z')).toBe('2025-02-14T21:30:12Z');
    expect(normalizeAcceptanceDateTime('20251340000000')).toBeNull();
    expect(parseSgmlAcceptanceDateTime('no header here')).toBeNull();
    for (const value of ['2025-02-14T16:30:12-05:00', '2025-07-15T09:30:00-04:00']) {
      expect(IsoWithOffset.safeParse(value).success).toBe(true);
    }
  });
});

describe('normalizeWhitespace / splitItem4Paragraphs', () => {
  it('collapses whitespace inside paragraphs and keeps paragraph breaks', () => {
    expect(normalizeWhitespace('  a\tb\n c \r\n\r\n\n  d  \n')).toBe('a b c\n\nd');
  });

  it('assigns p0 page-scoped IDs to non-empty paragraphs', () => {
    const blocks = splitItem4Paragraphs('First para.\n\n\n   \n\nSecond\npara.', '0000921895-25-000123', null);
    expect(blocks.map((b) => b.id)).toEqual(['0000921895-25-000123-ITEM4-p0-b0', '0000921895-25-000123-ITEM4-p0-b1']);
    expect(blocks[1]).toEqual({
      id: '0000921895-25-000123-ITEM4-p0-b1',
      filingAccession: '0000921895-25-000123',
      exhibitSeq: 'ITEM4',
      pageNum: 0,
      blockIndex: 1,
      text: 'Second para.',
      sha256: sha256String('Second para.'),
      parseQuality: 'local_clean',
    });
    for (const block of blocks) expect(ExhibitBlockSchema.safeParse(block).success).toBe(true);
  });
});

describe('parsePrimaryDoc13dXml', () => {
  it('parses an initial SCHEDULE 13D with every reporting person kept as its own row', () => {
    const edgarUrl = 'https://www.sec.gov/Archives/edgar/data/1517137/000092189525000123/primary_doc.xml';
    const doc = parsePrimaryDoc13dXml(INITIAL_13D_XML, {
      accession: '0000921895-25-000123',
      filingDate: '2025-01-15',
      edgarUrl,
    });
    expect(doc.formType).toBe('SCHEDULE 13D');
    expect(doc.amendmentNo).toBe(0);
    expect(doc.edgarAcceptanceTime).toBe('2025-01-15T16:30:12-05:00');
    expect(doc.acceptanceTimeFromMetadata).toBe(true);
    expect(doc.issuerCik).toBe('0000320193');
    expect(doc.issuerName).toBe('Example Corp');
    expect(doc.issuerCusip).toBe('037833100');
    expect(doc.previouslyFiledFlag).toBe(true);
    expect(doc.edgarUrl).toBe(edgarUrl);

    expect(doc.reportingPersons).toHaveLength(2);
    expect(doc.reportingPersons[0]).toEqual({
      name: 'Starboard Value LP',
      cik: '0001517137',
      aggregateAmountBeneficiallyOwned: 5_000_000,
      percentOfClass: 6.2,
      soleVotingPower: 5_000_000,
      sharedVotingPower: 0,
      soleDispositivePower: 5_000_000,
      sharedDispositivePower: 0,
      typeOfReportingPerson: ['PN', 'IA'],
    });
    expect(doc.reportingPersons[1]).toMatchObject({
      name: 'Jeffrey C. Smith',
      cik: null,
      aggregateAmountBeneficiallyOwned: 5_000_000,
      percentOfClass: 6.2,
      sharedVotingPower: 5_000_000,
      typeOfReportingPerson: ['IN'],
    });
    // Group members report the same shares: rows are never summed into 10,000,000 / 12.4%.
    expect(doc.reportingPersons.map((p) => p.aggregateAmountBeneficiallyOwned)).toEqual([5_000_000, 5_000_000]);
    for (const person of doc.reportingPersons) expect(ReportingPersonSchema.safeParse(person).success).toBe(true);

    expect(doc.item4Text).toBe(
      'The Reporting Persons purchased the Shares because they believe the Shares are undervalued.\n\n' +
        'The Reporting Persons intend to engage with the Board regarding board composition, capital allocation and strategic alternatives.\n\n' +
        'The Reporting Persons may nominate director candidates at the 2025 annual meeting.',
    );
    expect(doc.item4Blocks.map((b) => b.id)).toEqual([
      '0000921895-25-000123-ITEM4-p0-b0',
      '0000921895-25-000123-ITEM4-p0-b1',
      '0000921895-25-000123-ITEM4-p0-b2',
    ]);
    expect(doc.item4Blocks[2]?.text).toBe('The Reporting Persons may nominate director candidates at the 2025 annual meeting.');
  });

  it('parses a SCHEDULE 13D/A with a single reporting person, nested <p> and SGML acceptance fallback', () => {
    const doc = parsePrimaryDoc13dXml(AMENDMENT_XML, {
      accession: '0000921895-25-000456',
      filingDate: '2025-02-14',
      sgmlHeader: SGML_HEADER,
    });
    expect(Schedule13dFormTypeSchema.parse(doc.formType)).toBe('SCHEDULE 13D/A');
    expect(doc.amendmentNo).toBe(3);
    expect(doc.edgarAcceptanceTime).toBe('2025-02-14T16:30:12-05:00');
    expect(doc.acceptanceTimeFromMetadata).toBe(true);
    expect(doc.issuerCik).toBe('0000320193');
    expect(doc.issuerCusip).toBeNull();
    expect(doc.previouslyFiledFlag).toBe(false);
    expect(doc.reportingPersons).toHaveLength(1);
    expect(doc.reportingPersons[0]).toMatchObject({ cik: '0001517137', soleVotingPower: null, percentOfClass: 5.1 });
    expect(doc.item4Blocks.map((b) => [b.id, b.text])).toEqual([
      ['0000921895-25-000456-ITEM4-p0-b0', 'Item 4 is hereby amended to add the following:'],
      ['0000921895-25-000456-ITEM4-p0-b1', 'On February 14, 2025, the Reporting Persons delivered a letter to the Board.'],
    ]);
    expect(doc.edgarUrl).toBeNull();
  });

  it('falls back to filingDate midnight UTC only when no acceptance time exists', () => {
    const doc = parsePrimaryDoc13dXml(AMENDMENT_XML, { accession: '0000921895-25-000456', filingDate: '2025-02-14' });
    expect(doc.edgarAcceptanceTime).toBe('2025-02-14T00:00:00Z');
    expect(doc.acceptanceTimeFromMetadata).toBe(false);
    expect(IsoWithOffset.safeParse(doc.edgarAcceptanceTime).success).toBe(true);
  });

  it('infers SCHEDULE 13D/A from amendmentNo when submissionType is absent', () => {
    const xml = AMENDMENT_XML.replace('<headerData><submissionType>SCHEDULE 13D/A</submissionType></headerData>', '');
    const doc = parsePrimaryDoc13dXml(xml, { accession: '0000921895-25-000456', filingDate: '2025-02-14' });
    expect(doc.formType).toBe('SCHEDULE 13D/A');
  });

  it('rejects a missing issuer CIK', () => {
    const xml = AMENDMENT_XML.replace('<issuerCIK>320193</issuerCIK>', '');
    expect(() => parsePrimaryDoc13dXml(xml, { accession: 'x', filingDate: '2025-02-14' })).toThrow(/issuer CIK/);
  });
});
