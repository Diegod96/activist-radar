import { describe, expect, it } from 'vitest';
import { Form4FilingInputSchema } from '../../../src/shared/contracts.ts';
import { acceptanceToUtcIso, normalizeAff10b5One, parseForm4Xml } from '../../../src/ingest/form4/xml-parser.ts';

const OWNERSHIP_DOC = `<?xml version="1.0"?>
<ownershipDocument>
  <schemaVersion>X0508</schemaVersion>
  <documentType>4/A</documentType>
  <periodOfReport>2026-11-10</periodOfReport>
  <dateOfOriginalSubmission>2026-11-12</dateOfOriginalSubmission>
  <aff10b5One>false</aff10b5One>
  <issuer>
    <issuerCik>0001900001</issuerCik>
    <issuerName>Acme Industrial Corp</issuerName>
    <issuerTradingSymbol>acmi</issuerTradingSymbol>
  </issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>1910001</rptOwnerCik><rptOwnerName>RIVERA MARIA</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>1</isDirector><isOfficer>true</isOfficer><isTenPercentOwner>0</isTenPercentOwner><isOther>0</isOther>
      <officerTitle>Chief Executive Officer</officerTitle>
    </reportingOwnerRelationship>
  </reportingOwner>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>0001910004</rptOwnerCik><rptOwnerName>STONE ROBERT</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>0</isDirector><isOfficer>0</isOfficer><isTenPercentOwner>1</isTenPercentOwner>
      <officerTitle>Chief Executive Officer</officerTitle>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeHolding>
      <securityTitle><value>Common Stock</value></securityTitle>
    </nonDerivativeHolding>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-11-10-05:00</value></transactionDate>
      <transactionCoding>
        <transactionFormType>4</transactionFormType>
        <transactionCode>P</transactionCode>
        <equitySwapInvolved>0</equitySwapInvolved>
        <footnoteId id="F1"/>
      </transactionCoding>
      <transactionAmounts>
        <transactionShares><value>2,400</value></transactionShares>
        <transactionPricePerShare><value>50.00</value><footnoteId id="F2"/></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>D</value></directOrIndirectOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-11-11</value></transactionDate>
      <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>100</value></transactionShares>
        <transactionPricePerShare><footnoteId id="F3"/></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <ownershipNature>
        <directOrIndirectOwnership><value>I</value></directOrIndirectOwnership>
        <natureOfOwnership><value>By Rivera Family Trust</value><footnoteId id="F2"/></natureOfOwnership>
      </ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
  <footnotes>
    <footnote id="F1">The shares were purchased in multiple   open market
      transactions.</footnote>
    <footnote id="F2">Weighted average price.</footnote>
    <footnote id="F3">Gift; no price.</footnote>
  </footnotes>
  <remarks>Amended to   add a footnote.</remarks>
</ownershipDocument>`;

const SUBMISSION_TXT = `<SEC-DOCUMENT>0001910001-26-000201.txt : 20261116
<SEC-HEADER>0001910001-26-000201.hdr.sgml : 20261116
<ACCEPTANCE-DATETIME>20261116164500
ACCESSION NUMBER:		0001910001-26-000201
CONFORMED SUBMISSION TYPE:	4/A
</SEC-HEADER>
<DOCUMENT>
<TYPE>4/A
<TEXT>
<XML>
${OWNERSHIP_DOC}
</XML>
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>`;

describe('parseForm4Xml', () => {
  const filing = parseForm4Xml(SUBMISSION_TXT, { accession: '000191000126000201', filingDate: '2026-11-16' });

  it('parses a full submission with SGML ACCEPTANCE-DATETIME into a schema-valid filing', () => {
    expect(Form4FilingInputSchema.safeParse(filing).success).toBe(true);
    expect(filing.accession).toBe('0001910001-26-000201');
    expect(filing.formType).toBe('4/A');
    expect(filing.sourceKind).toBe('daily_xml');
    expect(filing.timestampPrecision).toBe('acceptance_datetime');
    // 16:45 US Eastern (standard time) on 2026-11-16 → 21:45Z.
    expect(filing.edgarAcceptanceTime).toBe('2026-11-16T21:45:00.000Z');
    expect(filing.issuerCik).toBe('0001900001');
    expect(filing.issuerName).toBe('Acme Industrial Corp');
    expect(filing.ticker).toBe('ACMI');
    expect(filing.dateOfOrigSub).toBe('2026-11-12');
    expect(filing.aff10b5One).toBe('0');
    expect(filing.remarks).toBe('Amended to add a footnote.');
    expect(filing.edgarUrl).toBe(
      'https://www.sec.gov/Archives/edgar/data/1900001/000191000126000201/0001910001-26-000201-index.htm',
    );
  });

  it('builds relationships strictly from XML flags and keeps officerTitle as display text', () => {
    const [ceo, tenPct] = filing.reportingOwners;
    expect(ceo).toEqual({
      cik: '0001910001',
      name: 'RIVERA MARIA',
      relationships: ['DIRECTOR', 'OFFICER'],
      isOfficer: true,
      isDirector: true,
      isTenPercentOwner: false,
      officerTitle: 'Chief Executive Officer',
    });
    // A CEO title never makes a 10% owner an officer.
    expect(tenPct?.isOfficer).toBe(false);
    expect(tenPct?.relationships).toEqual(['TENPERCENTOWNER']);
    expect(tenPct?.officerTitle).toBe('Chief Executive Officer');
  });

  it('extracts non-derivative transactions with line ids and every footnote reference', () => {
    expect(filing.transactions).toHaveLength(2);
    const [buy, sale] = filing.transactions;
    expect(buy).toEqual({
      lineId: '0001910001-26-000201:ND:1',
      accession: '0001910001-26-000201',
      securityTitle: 'Common Stock',
      transDate: '2026-11-10',
      transCode: 'P',
      acquiredDisposedCode: 'A',
      shares: 2400,
      pricePerShare: 50,
      directOrIndirect: 'D',
      natureOfOwnership: null,
      footnoteIds: ['F1', 'F2'],
    });
    expect(sale?.lineId).toBe('0001910001-26-000201:ND:2');
    expect(sale?.pricePerShare).toBeNull();
    expect(sale?.directOrIndirect).toBe('I');
    expect(sale?.natureOfOwnership).toBe('By Rivera Family Trust');
    expect(sale?.footnoteIds).toEqual(['F3', 'F2']);
    expect(filing.footnotes).toEqual([
      { id: 'F1', text: 'The shares were purchased in multiple open market transactions.' },
      { id: 'F2', text: 'Weighted average price.' },
      { id: 'F3', text: 'Gift; no price.' },
    ]);
  });

  it('reads <acceptanceDateTime> in the XML and falls back to the filing-date baseline without one', () => {
    const withXmlStamp = OWNERSHIP_DOC.replace(
      '<schemaVersion>',
      '<acceptanceDateTime>2026-07-01T09:30:00</acceptanceDateTime><schemaVersion>',
    );
    const stamped = parseForm4Xml(withXmlStamp, { accession: '0001910001-26-000201', filingDate: '2026-07-01' });
    expect(stamped.edgarAcceptanceTime).toBe('2026-07-01T13:30:00.000Z'); // EDT
    expect(stamped.timestampPrecision).toBe('acceptance_datetime');

    const bare = parseForm4Xml(OWNERSHIP_DOC, { accession: '0001910001-26-000201', filingDate: '2026-11-16' });
    expect(bare.timestampPrecision).toBe('filing_date');
    expect(bare.edgarAcceptanceTime).toBe('2026-11-16T23:59:59.000Z');

    const viaHeader = parseForm4Xml(OWNERSHIP_DOC, {
      accession: '0001910001-26-000201',
      filingDate: '2026-11-16',
      sgmlHeader: '<ACCEPTANCE-DATETIME>20261116164500',
    });
    expect(viaHeader.edgarAcceptanceTime).toBe('2026-11-16T21:45:00.000Z');
  });

  it('normalizes AFF10B5ONE and treats a missing checkbox as null', () => {
    expect(normalizeAff10b5One('true')).toBe('1');
    expect(normalizeAff10b5One('1')).toBe('1');
    expect(normalizeAff10b5One('FALSE')).toBe('0');
    expect(normalizeAff10b5One('0')).toBe('0');
    expect(normalizeAff10b5One(null)).toBeNull();
    expect(normalizeAff10b5One('maybe')).toBeNull();
    const noBox = parseForm4Xml(OWNERSHIP_DOC.replace('<aff10b5One>false</aff10b5One>', ''), {
      accession: '0001910001-26-000201',
      filingDate: '2026-11-16',
    });
    expect(noBox.aff10b5One).toBeNull();
    const original = parseForm4Xml(
      OWNERSHIP_DOC.replace('<documentType>4/A</documentType>', '<documentType>4</documentType>').replace(
        /<dateOfOriginalSubmission>.*<\/dateOfOriginalSubmission>/,
        '',
      ),
      { accession: '0001910001-26-000201', filingDate: '2026-11-16' },
    );
    expect(original.formType).toBe('4');
    expect(original.dateOfOrigSub).toBeNull();
  });

  it('rejects non-Form 4 documents and bad input', () => {
    expect(() =>
      parseForm4Xml(OWNERSHIP_DOC.replace('<documentType>4/A</documentType>', '<documentType>5</documentType>'), {
        accession: '0001910001-26-000201',
        filingDate: '2026-11-16',
      }),
    ).toThrow(/Not a Form 4/);
    expect(() => parseForm4Xml('<html/>', { accession: '0001910001-26-000201', filingDate: '2026-11-16' })).toThrow();
    expect(() => parseForm4Xml(OWNERSHIP_DOC, { accession: '0001910001-26-000201', filingDate: '11/16/2026' })).toThrow();
  });

  it('converts EDGAR acceptance stamps to UTC ISO', () => {
    expect(acceptanceToUtcIso('20260115093000')).toBe('2026-01-15T14:30:00.000Z');
    expect(acceptanceToUtcIso('2026-06-15T09:30:00-04:00')).toBe('2026-06-15T13:30:00.000Z');
    expect(acceptanceToUtcIso('garbage')).toBeNull();
  });
});
