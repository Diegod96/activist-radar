import { describe, expect, it } from 'vitest';
import { ExhibitBlockSchema, FilingExhibitSchema } from '../../../src/shared/contracts.ts';
import { sha256String } from '../../../src/shared/hash.ts';
import {
  EX_99_DOC_TYPE_REGEX,
  decodeHtmlEntities,
  discoverExhibitsFromIndexHtml,
  discoverExhibitsFromSubmissionTxt,
  extractHtmlExhibitBlocks,
  type DiscoveredExhibit,
} from '../../../src/ingest/13d/exhibit-discovery.ts';
import { formatExhibitBlockId } from '../../../src/ingest/13d/xml-parser.ts';

const CONTEXT = { cik: '0001517137', accession: '0000921895-25-000123' };
const FOLDER = 'https://www.sec.gov/Archives/edgar/data/1517137/000092189525000123';

/** Mandatory Phase 1 fixture, filing-detail page variant: three EX-99 exhibits with arbitrary names. */
const INDEX_HTM = `<!DOCTYPE html>
<html><head><title>EDGAR Filing Documents for 0000921895-25-000123</title></head>
<body>
<div id="formDiv">
<div class="formGrouping"><div class="infoHead">Filing Date</div><div class="info">2025-01-15</div></div>
<table class="tableFile" summary="Document Format Files">
  <tr><th scope="col">Seq</th><th scope="col">Description</th><th scope="col">Document</th><th scope="col">Type</th><th scope="col">Size</th></tr>
  <tr><td scope="row">1</td><td scope="row">SCHEDULE 13D</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/xslSCHEDULE_13D_X01/primary_doc.xml">primary_doc.html</a></td><td scope="row">SCHEDULE 13D</td><td scope="row">&nbsp;</td></tr>
  <tr class="evenRow"><td scope="row">2</td><td scope="row">INVESTOR PRESENTATION</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/a991_deck.pdf">a991_deck.pdf</a></td><td scope="row">EX-99.1</td><td scope="row">2345678</td></tr>
  <tr><td scope="row">3</td><td scope="row">LETTER TO THE BOARD</td><td scope="row"><a href="/ix?doc=/Archives/edgar/data/1517137/000092189525000123/letter.htm">letter.htm</a></td><td scope="row">EX-99</td><td scope="row">45678</td></tr>
  <tr class="evenRow"><td scope="row">4</td><td scope="row">SLIDES (IMAGES)</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/slides_img.htm">slides_img.htm</a></td><td scope="row">EX-99.2</td><td scope="row">1234</td></tr>
  <tr><td scope="row">5</td><td scope="row">JOINT FILING AGREEMENT</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/ex1.htm">ex1.htm</a></td><td scope="row">EX-1</td><td scope="row">9876</td></tr>
  <tr><td scope="row">6</td><td scope="row">POWER OF ATTORNEY</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/ex24.htm">ex24.htm</a></td><td scope="row">EX-24</td><td scope="row">5432</td></tr>
  <tr><td scope="row">&nbsp;</td><td scope="row">Complete submission text file</td><td scope="row"><a href="/Archives/edgar/data/1517137/000092189525000123/0000921895-25-000123.txt">0000921895-25-000123.txt</a></td><td scope="row">&nbsp;</td><td scope="row">3456789</td></tr>
</table>
</div>
</body></html>`;

/** Same accession, full submission `.txt` SGML variant. */
const SUBMISSION_TXT = `<SEC-DOCUMENT>0000921895-25-000123.txt : 20250115
<SEC-HEADER>0000921895-25-000123.hdr.sgml : 20250115
<ACCEPTANCE-DATETIME>20250115163012
ACCESSION NUMBER:		0000921895-25-000123
CONFORMED SUBMISSION TYPE:	SCHEDULE 13D
</SEC-HEADER>
<DOCUMENT>
<TYPE>SCHEDULE 13D
<SEQUENCE>1
<FILENAME>primary_doc.xml
<TEXT>
<XML>
<edgarSubmission><headerData><submissionType>SCHEDULE 13D</submissionType></headerData></edgarSubmission>
</XML>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-99.1
<SEQUENCE>2
<FILENAME>a991_deck.pdf
<DESCRIPTION>INVESTOR PRESENTATION
<TEXT>
<PDF>
begin 644 a991_deck.pdf
M)5!$1BTQ+C0*
end
</PDF>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-99
<SEQUENCE>3
<FILENAME>letter.htm
<DESCRIPTION>LETTER TO THE BOARD
<TEXT>
<html><body><p><TYPE>EX-1 should not be read from inside the body</p></body></html>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-99.2
<SEQUENCE>4
<FILENAME>slides_img.htm
<DESCRIPTION>SLIDES (IMAGES)
<TEXT>
<html><body><img src="slides_img001.jpg"></body></html>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-1
<SEQUENCE>5
<FILENAME>ex1.htm
<DESCRIPTION>JOINT FILING AGREEMENT
<TEXT>
<html><body><p>Joint filing agreement.</p></body></html>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>GRAPHIC
<SEQUENCE>6
<FILENAME>slides_img001.jpg
<TEXT>
begin 644 slides_img001.jpg
end
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>
`;

const LETTER_HTM = `<html>
<head><title>Letter</title><style>p { margin: 0 }</style><script>var x = '<p>hidden</p>';</script></head>
<body>
<!-- <p>commented out</p> -->
<noscript><p>Enable JavaScript</p></noscript>
<p align="center"><b>STARBOARD VALUE LP</b></p>
<p>Dear Members of the Board:</p>
<p>Starboard Value LP owns approximately&nbsp;6.2% of the outstanding common stock of Example&nbsp;Corp,
making us one of the Company&#8217;s largest shareholders.</p>
<div><p>We believe there are significant opportunities to improve operating margins &amp; refresh the Board.</p></div>
<ul><li>Reduce SG&amp;A spending</li><li>Return capital to shareholders</li></ul>
<table><tr><td>Metric</td><td>Example Corp</td><td>Peers</td></tr><tr><td>EBITDA margin</td><td>12%</td><td>21%</td></tr></table>
<p>&nbsp;</p>
<p>Best Regards,<br>Jeffrey C. Smith</p>
</body></html>`;

const SLIDES_IMG_HTM = `<html><body>
<p style="text-align:center"><img src="slides_img001.jpg" alt=""></p>
<p><IMG SRC="slides_img002.jpg"></p>
<p>Source: Company filings.</p>
</body></html>`;

const EXPECTED_EXHIBITS: Array<Omit<DiscoveredExhibit, 'description'>> = [
  {
    accession: CONTEXT.accession,
    sequence: '2',
    docType: 'EX-99.1',
    filename: 'a991_deck.pdf',
    edgarUrl: `${FOLDER}/a991_deck.pdf`,
    kind: 'pdf',
    exhibitSeq: 'EX99.1',
  },
  {
    accession: CONTEXT.accession,
    sequence: '3',
    docType: 'EX-99',
    filename: 'letter.htm',
    edgarUrl: `${FOLDER}/letter.htm`,
    kind: 'html',
    exhibitSeq: 'EX99',
  },
  {
    accession: CONTEXT.accession,
    sequence: '4',
    docType: 'EX-99.2',
    filename: 'slides_img.htm',
    edgarUrl: `${FOLDER}/slides_img.htm`,
    kind: 'html',
    exhibitSeq: 'EX99.2',
  },
];

function byFilename(exhibits: DiscoveredExhibit[], filename: string): DiscoveredExhibit {
  const exhibit = exhibits.find((e) => e.filename === filename);
  if (!exhibit) throw new Error(`missing ${filename}`);
  return exhibit;
}

describe('EX_99_DOC_TYPE_REGEX', () => {
  it('matches bare EX-99 and EX-99.* only', () => {
    for (const type of ['EX-99', 'EX-99.1', 'EX-99.2', 'ex-99.A', 'EX-99.(A)(1)']) expect(EX_99_DOC_TYPE_REGEX.test(type)).toBe(true);
    for (const type of ['EX-1', 'EX-24', 'EX-990', 'EX-99A', 'SCHEDULE 13D', 'GRAPHIC', '']) {
      expect(EX_99_DOC_TYPE_REGEX.test(type)).toBe(false);
    }
  });
});

describe('exhibit discovery (mandatory Phase 1 fixture)', () => {
  it('finds exactly the three EX-99 exhibits from the -index.htm table with exact EDGAR URLs', () => {
    const exhibits = discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT);
    expect(exhibits.map(({ description: _d, ...rest }) => rest)).toEqual(EXPECTED_EXHIBITS);
    expect(exhibits.map((e) => e.description)).toEqual(['INVESTOR PRESENTATION', 'LETTER TO THE BOARD', 'SLIDES (IMAGES)']);
    // `/ix?doc=` viewer prefix is stripped; the outbound URL points at the raw Archives document.
    expect(byFilename(exhibits, 'letter.htm').edgarUrl).not.toContain('/ix?doc=');
  });

  it('finds the same three exhibits from the full submission .txt <DOCUMENT> headers', () => {
    const exhibits = discoverExhibitsFromSubmissionTxt(SUBMISSION_TXT, CONTEXT);
    expect(exhibits.map(({ description: _d, ...rest }) => rest)).toEqual(EXPECTED_EXHIBITS);
    expect(exhibits).toEqual(discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT));
  });

  it('excludes non-EX-99 documents (SCHEDULE 13D, EX-1, EX-24, GRAPHIC, complete submission)', () => {
    const filenames = [
      ...discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT),
      ...discoverExhibitsFromSubmissionTxt(SUBMISSION_TXT, CONTEXT),
    ].map((e) => e.filename);
    for (const excluded of ['primary_doc.xml', 'ex1.htm', 'ex24.htm', 'slides_img001.jpg', '0000921895-25-000123.txt']) {
      expect(filenames).not.toContain(excluded);
    }
  });

  it('disambiguates exhibits that share a docType with their sequence', () => {
    const txt = SUBMISSION_TXT.replace('<TYPE>EX-99.2', '<TYPE>EX-99');
    const tokens = discoverExhibitsFromSubmissionTxt(txt, CONTEXT).map((e) => e.exhibitSeq);
    expect(tokens).toEqual(['EX99.1', 'EX99.seq3', 'EX99.seq4']);
    expect(new Set(tokens).size).toBe(3);
  });

  it('extracts clean p0 blocks from letter.htm and flags slides_img.htm as image-only', () => {
    const exhibits = discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT);
    const letter = extractHtmlExhibitBlocks(LETTER_HTM, byFilename(exhibits, 'letter.htm'));
    const slides = extractHtmlExhibitBlocks(SLIDES_IMG_HTM, byFilename(exhibits, 'slides_img.htm'));

    expect(letter.parseQuality).toBe('local_clean');
    expect(letter.parseState).toBe('clean');
    expect(letter.hasImages).toBe(false);
    expect(letter.edgarUrl).toBe(`${FOLDER}/letter.htm`);
    expect(letter.blocks.map((b) => b.text)).toEqual([
      'STARBOARD VALUE LP',
      'Dear Members of the Board:',
      'Starboard Value LP owns approximately 6.2% of the outstanding common stock of Example Corp, making us one of the Company’s largest shareholders.',
      'We believe there are significant opportunities to improve operating margins & refresh the Board.',
      'Reduce SG&A spending',
      'Return capital to shareholders',
      'Metric Example Corp Peers',
      'EBITDA margin 12% 21%',
      'Best Regards, Jeffrey C. Smith',
    ]);
    expect(letter.blocks.map((b) => b.id)).toEqual(
      letter.blocks.map((_, i) => `0000921895-25-000123-EX99-p0-b${i}`),
    );
    expect(letter.blocks[1]).toEqual({
      id: '0000921895-25-000123-EX99-p0-b1',
      filingAccession: '0000921895-25-000123',
      exhibitSeq: 'EX99',
      pageNum: 0,
      blockIndex: 1,
      text: 'Dear Members of the Board:',
      sha256: sha256String('Dear Members of the Board:'),
      parseQuality: 'local_clean',
    });
    for (const block of letter.blocks) expect(ExhibitBlockSchema.safeParse(block).success).toBe(true);
    const joined = letter.blocks.map((b) => b.text).join(' ');
    for (const hidden of ['hidden', 'commented out', 'Enable JavaScript', 'margin: 0', 'Letter']) {
      expect(joined).not.toContain(hidden);
    }

    expect(slides).toEqual({
      parseQuality: 'unresolved_image_only_exhibit',
      parseState: 'clean',
      blocks: [],
      visibleCharCount: 'Source: Company filings.'.length,
      hasImages: true,
      edgarUrl: `${FOLDER}/slides_img.htm`,
    });
  });

  it('produces distinct citation IDs across all three exhibits and schema-valid exhibit rows', () => {
    const exhibits = discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT);
    const letter = extractHtmlExhibitBlocks(LETTER_HTM, byFilename(exhibits, 'letter.htm'));
    // The PDF deck's blocks come from the PDF pipeline; its IDs share the same token scheme.
    const deckIds = [formatExhibitBlockId(CONTEXT.accession, byFilename(exhibits, 'a991_deck.pdf').exhibitSeq, 12, 3)];
    expect(deckIds).toEqual(['0000921895-25-000123-EX99.1-p12-b3']);
    const ids = [...letter.blocks.map((b) => b.id), ...deckIds];
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(exhibits.map((e) => e.exhibitSeq)).size).toBe(3);

    for (const exhibit of exhibits) {
      const row = FilingExhibitSchema.safeParse({
        accession: exhibit.accession,
        sequence: exhibit.sequence,
        docType: exhibit.docType,
        filename: exhibit.filename,
        description: exhibit.description,
        edgarUrl: exhibit.edgarUrl,
        kind: exhibit.kind,
        parseQuality: exhibit.filename === 'slides_img.htm' ? 'unresolved_image_only_exhibit' : 'local_clean',
        parseState: 'clean',
        totalPages: null,
        unresolvedScannedPages: [],
        complexFallbackPages: [],
        blockCount: 0,
        errorMessage: null,
      });
      expect(row.success).toBe(true);
    }
  });

  it('keeps a text-heavy HTML exhibit with images as local_clean', () => {
    const exhibit = byFilename(discoverExhibitsFromIndexHtml(INDEX_HTM, CONTEXT), 'letter.htm');
    const html = `<p><img src="logo.jpg"></p><p>${'Long letter text. '.repeat(10)}</p>`;
    const result = extractHtmlExhibitBlocks(html, exhibit);
    expect(result.parseQuality).toBe('local_clean');
    expect(result.hasImages).toBe(true);
    expect(result.blocks).toHaveLength(1);
  });
});

describe('decodeHtmlEntities', () => {
  it('decodes named and numeric entities and leaves unknown ones', () => {
    expect(decodeHtmlEntities('A&amp;B &#8220;x&#x201D; &mdash; &bogus;')).toBe('A&B “x” — &bogus;');
  });
});
