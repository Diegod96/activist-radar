# Live SEC validation

Run the verifier from the repository root with Node 22.14 or newer and the project dependencies installed. Configure `SEC_USER_AGENT` in your environment or ignored local `.env` with your organization or application name and a contact email.

Choose completed quarters and two configured seed managers with concentrated portfolios and common stock in the same pivot issuer in both 13F report quarters. The pivot issuer also needs a Schedule 13D base filing and amendment from the seed cohort and an officer purchase cluster. Choose price issuers from significant common-stock holdings in the two managers' portfolios. The example shows the argument format. Its issuer and date combination has yet to be validated against live SEC filings.

```sh
pnpm exec tsx --env-file-if-exists=.env src/cli/verify-sec.ts --live \
  --issuer-cik 0001944048 \
  --13d-quarter 2024-Q4 --13d-quarter 2025-Q1 \
  --13d-seed-cik 0001517137 \
  --form4-quarter 2025-Q1 \
  --13f-archive-quarter 2025-Q2 \
  --13f-manager-cik 0001517137 --13f-manager-cik 0001791786 \
  --price-issuer-cik 0000320193
```

- Repeat `--13d-quarter` to cover two consecutive calendar quarters. A base filing predating the XML mandate cannot prove the amendment chain in this run. Use `--13d-seed-cik` to focus Schedule 13D discovery on one manager in `config/seed-activists.json`.
- The cluster ingest selects Form 4 index rows for the pivot issuer and the quarter in which the qualifying trades were filed. Purchases from those filings must meet the buyer and cluster thresholds on their own.
- Price and issuer evidence is collected separately for both report ends. The verifier checks the pivot issuer and up to seven additional `--price-issuer-cik` values. It selects at most 12 filings per issuer per window, starting 30 days before each report end and ending 37 days after it to allow for filing lag. Each report end needs a dated issuer filing on or before that date and three positive-price trades within 30 days for at least one price issuer. A dated issuer CIK can qualify without a ticker. The production resolver and price gates determine which observations are usable.
- The earliest supported value for `--13f-archive-quarter` is `2023-Q4`. It covers `2023Q2` and `2023Q3` portfolio reports, both after the April 2023 Form 4 index cutoff. The example downloads the `2025Q1` and `2025Q2` archives and checks `2024Q4` and `2025Q1` reports. The verifier retains only the two selected seed managers' complete filings for each exact report date, including amendments in the selected archive. Choose managers with enough dated issuer evidence to clear the mapping gate and with holdings supported by the sampled Form 4 prices. Peer filings are excluded from these samples.
- `--limit` sets the oldest-first sample size for each of Schedule 13D and Form 4. The default is 25 and the maximum is 75. The report shows the discovered, selected, ingested and failed counts. Increase the limit or narrow the Schedule 13D seed when the target filings fall outside the sample.

## Checks and exit codes

The command uses the production ingestion functions, publishes to a new system temporary directory, and calls the Hono API in process against that release. It uses `ACTIVIST_DATA_DIR` only to find the refresh lock, which it holds while it downloads. So it needs the same database settings as `pnpm refresh`, and stops while a refresh or a downloading `pnpm ingest` is running. Without a database, that includes one with another data directory. It removes its temporary directory on completion or handled failure, and uses local exhibit parsing. One SEC client enforces at least 125 ms between request starts. The run can issue up to 400 requests, including redirects, with a three-minute timeout per request and a 15-minute SEC fetch deadline. Each response is capped at 128 MiB. Each 13F archive is capped at 450 MiB expanded, with at most 16 selected filings and 20,000 complete holding rows. Crossing a cap fails the stage without dropping any selected holding rows.

A complete run requires all of the following.

- All selected 13D and Form 4 filings ingest successfully. Each 13F archive contributes a fresh bundle, and the build manifest includes both bundles, the downloaded SEC ticker directory, and all freshly ingested 13D and Form 4 inputs. Mapping and pricing come from the existing build pipeline.
- The campaign API returns the latest initial 13D, its amendment sequence with resolved paragraph changes, and a clean EX-99 or EX-99.* exhibit tied to text evidence in that sequence.
- The cluster API returns a verified 30-day Form 4 cluster with attributed Code P purchases by at least two qualifying officers.
- The overlap API returns verified portfolios and a positive overlap in both common-stock-only quarters for the same pair of managers and a shared security mapped to the issuer. Each portfolio holds common stock from the dated Form 4 price sample. The later edge exposes share and weight deltas against the requested prior quarter. In both quarters the positive weights and the deltas in the pair's detail agree with both managers' own portfolios, and the issuer-filtered list returns the same pair, overlap and top holdings as the full list.
- The issuer pivot in the same release returns the selected 13D campaign, verified Form 4 cluster, and both current 13F holders.

Exit `0` prints `LIVE PASS` after all checks pass. Exit `1` reports invalid scope or a failed check. Exit `2` reports `BLOCKED` for a missing or blank `SEC_USER_AGENT`. Fix the named stage and rerun the same command. A run with a missing source, partial ingest, fixture-only inputs or withheld-only evidence cannot pass. Other rows withheld by the portfolio gates may coexist with a valid comparison, and the overlap check reports their status counts.

| Stage | Where to look |
| --- | --- |
| Schedule 13D | Check the seed, sample limit and base/amendment filing quarters. Exhibit quality in the report can identify image-only or degraded parses. |
| Form 4 | Check the issuer CIK and quarter for attributed officer purchases that clear the cluster thresholds. The report includes withholding reasons when available. |
| Form 4 price coverage | Check each report-end window and issuer. Choose common-stock holdings with dated issuer records and qualifying priced trades. The report lists filing and candidate counts for each issuer. |
| Form 13F | Check archive availability, exact report dates, sampled manager coverage, and portfolio status counts for unit, denominator or mapping failures. A cap failure calls for a smaller scope or archive. |
| Issuer pivot | Check that the validated campaign, cluster and mapped 13F security all resolve to the same issuer CIK. |

The offline tests exercise isolated sample publication, API assertions, and dated evidence and portfolio collection through mocked SEC responses. For integration verification, use small mocked 13F archives and dated 13D and Form 4 responses whose issuer names and classes match the downloaded ticker directory. Build with the generated raw bundles and verify both portfolio audits and the shared pivot. The mock archives should contain filings and holdings without supplied security mappings or price anchors.

Live sign-off requires running the command on integrated `develop` with a configured SEC contact and recording the checked commit, issuer, scope, exit code and stage output. Keep the SEC contact header and raw data out of the report.
