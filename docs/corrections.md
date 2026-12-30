# Corrections of single filings

They are not part of the site. Nobody can correct, approve or deny one filing: a reader sees the filings as they were collected. Where the order of filings, an amendment, an unread exhibit or two copies of one filing leave open what holds, the claim is withheld. [Filings read twice](refresh.md#coverage-and-retries) says how copies are compared. A mistake that every copy shares, in the filing itself or in how it was read, is not noticed. What can be done is to take a whole release away from guests, for good. [Publish, go back, withdraw and restore](publication.md#go-back-or-withdraw) says how.

## The engine that exists

The branch `feature/ar-corrections` holds an engine that keeps every version of a filing, records decisions about them, and rebuilds a release from both. It also holds the recheck model, a weekly budget for fetching filings from the SEC again. Nothing here uses either. **The engine is known to be unsafe.** The last review made it verify something false in five ways:

1. Two unrecorded copies of one amendment disagree, and the path of their bundles decides which verified total or ownership shows.
2. Going back to a release without raw bundles brings back a saved verified entry whose filing was denied since.
3. Denying an exhibit that could not be read, but that the filing incorporates, removes the sign of the gap, and the campaign becomes verified.
4. An approved correction that contradicts itself, in its block text and digest or in its Item 4 text and blocks, keeps an AI summary with valid citations and demands that no longer stand.
5. Approving unchanged filings after an earlier campaign was denied settles an order of filings that nothing proves.

It may not be connected before it has a new design and that design has had its own review.

## The first rule for that design

A correction, a denial or an approval may only make a claim weaker, or leave it withheld, unless a build from the remaining filings alone would verify the same claim by the same rules.
