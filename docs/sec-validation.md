# Live SEC validation

Run the verifier from the repository root with Node 22.14 or newer and the project dependencies installed. Configure `SEC_USER_AGENT` in your environment or ignored local `.env` with your organization or application name and a contact email.

Use an issuer with a Schedule 13D base filing and amendment from the configured seed cohort, an officer purchase cluster in the selected Form 4 quarter, and common stock held by the same two seed managers in both 13F report quarters. Choose completed quarters. This example shows the argument format. Its issuer and date combination has yet to be validated against live SEC filings.

```sh
pnpm exec tsx --env-file-if-exists=.env src/cli/verify-sec.ts --live \
  --issuer-cik 0001944048 \
  --13d-quarter 2024-Q4 --13d-quarter 2025-Q1 \
  --13d-seed-cik 0001517137 \
  --form4-quarter 2025-Q1 \
  --13f-archive-quarter 2025-Q2
```

- Repeat `--13d-quarter` to cover two consecutive calendar quarters. A base filing predating the XML mandate cannot prove the amendment chain in this run. Use `--13d-seed-cik` to focus Schedule 13D discovery on one manager in `config/seed-activists.json`.
- The Form 4 ingest selects index rows for the supplied issuer. Choose the calendar quarter in which the qualifying trades were filed.
- The example downloads the SEC's `2025Q1` and `2025Q2` 13F archives and checks holding report quarters `2024Q4` and `2025Q1`. Archive quarter refers to the filing archive. Report quarter refers to the portfolio period. Both archive downloads use the configured 13F seed cohort.
- `--limit` sets the oldest-first sample size for each of Schedule 13D and Form 4. The default is 25 and the maximum is 75. The report shows the discovered, selected, ingested and failed counts. Increase the limit or narrow the Schedule 13D seed when the target filings fall outside the sample.

## Checks and exit codes

The command uses the existing ingestion functions, publishes to a new system temporary directory, and calls the Hono API in process against that release. It ignores `ACTIVIST_DATA_DIR`, removes its temporary directory when the run finishes, and uses local exhibit parsing. One SEC client enforces at least 125 ms between request starts. The run can issue up to 400 requests, including redirects, with a three-minute timeout per request and a 15-minute SEC fetch deadline.

A complete run requires all of the following.

- All selected 13D and Form 4 filings ingest successfully. Each of the two 13F archives contributes a new bundle with seed-cohort filings, and the build manifest includes those bundles and the freshly ingested 13D and Form 4 inputs.
- The campaign API returns a base 13D, an amendment sequence with resolved paragraph changes, and a clean EX-99 exhibit tied to text evidence in that campaign.
- The cluster API returns a verified 30-day Form 4 cluster with attributed Code P purchases by at least two qualifying officers.
- The overlap API returns verified portfolios and a positive overlap in both quarters for the same pair of managers and a shared common-stock security mapped to the issuer. The later edge exposes weight deltas against the requested prior quarter.
- The issuer pivot in the same release returns the selected 13D campaign, verified Form 4 cluster, and both current 13F holders.

Exit `0` prints `LIVE PASS` after all checks pass. Exit `1` reports invalid scope or a failed check. Exit `2` reports `BLOCKED` for a missing or blank `SEC_USER_AGENT`. Fix the named stage and rerun the same command. A run with a missing source, partial ingest, fixture-only inputs or withheld-only evidence cannot pass. Other rows withheld by the portfolio gates may coexist with a valid comparison, and the overlap check reports their status counts.

| Stage | Where to look |
| --- | --- |
| Schedule 13D | Check the seed, sample limit and base/amendment filing quarters. Exhibit quality in the report can identify image-only or degraded parses. |
| Form 4 | Check the issuer CIK and quarter for attributed officer purchases that clear the cluster thresholds. The report includes withholding reasons when available. |
| Form 13F | Check archive availability, report quarter coverage, company ticker and security mappings, and the portfolio status counts for unit, denominator or mapping failures. Use integrated `develop` with the automatic 13F mapping changes for live sign-off. |
| Issuer pivot | Check that the validated campaign, cluster and mapped 13F security all resolve to the same issuer CIK. |

The offline verifier tests use committed fixtures to exercise DuckDB and the API evidence checks. Live sign-off requires running the command on integrated `develop` with a configured SEC contact and recording the checked commit, issuer, scope, exit code and stage output. Keep the SEC contact header and raw data out of the report.
