# Compare keyword and cross-amendment retrieval

An offline test of one question: when looking up the paragraphs behind a catalyst, does it help to first drop what later amendments replaced? It uses synthetic filings and a mock reader. It calls no model or provider, and nothing in production uses it.

```sh
node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose tests/ai/retrieval-comparison.test.ts
```

The run prints counts only and sends nothing. One test runs the existing evaluation with the mock reader, which writes its usual per-case report to a private temporary folder. The test deletes that folder when it ends.

## What is compared

Both methods get the same paragraphs from the same selected editions, with the same search terms, ranking and mock reader. Keyword lookup searches all of them. Cross-amendment retrieval searches only those that the existing amendment replay calls current. It also ignores the words of an instruction to delete or replace filed text, whatever the length of the quotation, and keeps the new text that follows. Neither method sees the labels.

A case selects one edition of each accession by the SHA-256 of its contents, or marks the accession withdrawn. The Item 4 blocks must be the paragraphs that the parser would make of the Item 4 text, apart from spacing and quotation marks. Every exhibit block must match its filing, its exhibit and its ID. These cases are counted separately and are in no rate:

- **Held:** a filing is disputed.
- **Skipped, unreadable:** some exhibit text in a selected filing could not be parsed, or its parser record says so in any one field. An empty answer would prove nothing.
- **Skipped, empty scope:** there is no current text, for example because every filing was withdrawn. An empty answer would be right by default. The existing evaluation skips such a case too.
- **Errors:** the input or its labels are invalid, or the replay fails. Each one returns a fixed code.

## Results

| | 18 evaluation cases, keyword | 18 evaluation cases, cross-amendment | 9 amendment cases, keyword | 9 amendment cases, cross-amendment |
|---|---|---|---|---|
| Required paragraphs found | 20/20 | 20/20 | 7/8 | 7/8 |
| Returned paragraphs that still hold | 24/27 | 24/24 | 8/15 | 8/8 |
| Correct lookups, 9 per case | 158/162 | 161/162 | 75/81 | 79/81 |
| Current text but no catalyst, left empty | 2/2 | 2/2 | 0/2 | 1/2 |
| Existing grade: exact match | 13/18 | 16/18 | 3/9 | 7/9 |

The 9 amendment cases were written to exercise amendments, so their rates say nothing about how often this matters. Only 3 of the 18 evaluation cases contain text that no longer holds. Those 3 account for the whole difference there.

Paragraphs are counted once for each catalyst type that returns them. The amendment set also has 1 empty scope, 1 held case and 11 bad inputs. The empty scope was graded at first, which gave both methods one more point: 4/10 and 8/10.

A separate set was added after review, to cover faults found in earlier versions. It has 8 graded cases, 6 unreadable ones and 13 bad inputs. The existing grade gives 0/8 to keyword lookup and 2/8 to cross-amendment retrieval. Cross-amendment retrieval misses a replacement in the same paragraph as the deletion, and 5 supplements that withdraw, deny, delete or replace an earlier demand.

## Claim review

A claim is kept only if it repeats a cited, current paragraph in full, and every cited paragraph shows the claimed type and stance and no other type. It is withheld if a cited paragraph, or any other current paragraph of that type, contains a negation, retraction, rejection, deletion or opposition to a demand. A withdrawal that the replay did not act on and that names no catalyst type withholds every claim in the case.

The tests review 26 seeded inputs, which are not all false claims:

| Seeded input | Kept |
|---|---|
| Accurate claims | 1/6 |
| Claims that the selected edition does not support, or no longer does | 0/16 |
| Accurate claims with a citation that does not show them | 0/2 |
| Malformed, not a claim at all | 0/2 |

It does let one bad citation through in the set added after review. A supplement that replaces a demand "in place of their earlier demand" uses none of the recognized words, so both methods keep an accurate claim that also cites the old demand. The totals count that as wrong, 1 of 1 kept.

The first run did not have the "no other type" rule. On the 18 evaluation cases, cross-amendment retrieval then had 16 of 21 mock claims kept, 1 of them wrong: `buyback-proposal` was kept as a merger claim because the sentence mentions acquisitions. The rule was added after seeing that. It withholds the wrong claim and also 2 correct ones, the buyback claim itself and the board claim in `full-restatement-merger-fight`, which leaves 13 of 21.

The rules on deletions and retractions were added after review, which showed that a deletion instruction could be kept as a demand. They changed no figure on the 18 cases.

None of this is evidence of an improvement, because the same cases led to the rules. The mock reader still makes the wrong claim, and the existing grade still counts `buyback-proposal` as a miss. The search terms and the existing grades did not change. Retrieval changed once, after review, to ignore the words of deletion instructions.

## Limits

- The terms, stance cues and mock reader were written by someone who had read the fixtures. Only the difference between the methods means anything. It does not predict how a model would do.
- Neither method understands language. Both miss a demand in other words and return a denial that uses the keywords.
- Claim review withholds many correct claims, including every paraphrase. Its type and stance checks use the mock reader's own cues.
- Deletions, retractions, denials and rejections are recognized by wording. Unusual wording will get through. A demand that comes before a deletion in the same paragraph is lost.
- The replay does not notice a supplement that withdraws or denies an earlier demand, or a deletion after the first 400 characters of Item 4. Both methods still return that demand. Only claim review can withhold it, and only when it recognizes the wording.
- A withdrawal, or an opposition to a demand, that names no type also withholds the correct claims in its case, whatever it was about.
- Paragraphs whose status is uncertain are dropped, as elsewhere in this repository. Some may still be in effect.
- The edition selections are synthetic. Nothing here tests how editions are chosen in production.
- The timing in the test output is one machine's cost, not a speed comparison. Both methods include the replay, because keyword lookup gets its paragraphs from it here.
