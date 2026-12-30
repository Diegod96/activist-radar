# Incremental SEC refresh

Run a refresh from the repository root with `SEC_USER_AGENT` configured in the environment or `.env`. The data directory defaults to `ACTIVIST_DATA_DIR`, with `data` as the local fallback. Use a data directory without the legacy demo fixtures and leave `ACTIVIST_BOOTSTRAP_SAMPLE` unset or `false`.

```sh
pnpm --silent refresh
```

## Database connection

Refresh publishes to the Postgres database in `DIRECT_URL`. Use the Supavisor session pooler on port `5432`. Refresh holds session advisory locks for the whole attempt, and those do not survive the transaction pooler on `6543`, so a hosted Supabase URL requires `DIRECT_URL` on port `5432` and rejects `DATABASE_URL` fallback or any other port at `config` before the disk, the database or the SEC is touched. For self-hosted Postgres without `DIRECT_URL`, refresh falls back to `DATABASE_URL` on port `5432` (or any non-`6543` loopback port). With neither set it uses local PGlite under `<dataDir>/releases/pglite`.

Checkpoints, manifests, the release pointer, poison-filing counts and the latest status all live in Postgres. Apply every migration in `supabase/migrations` before the first run.

To replace a published sample release, pass `--replace-sample` or set `ACTIVIST_REPLACE_SAMPLE=true`. Coverage then starts fresh. The sample stays active if the run ingests no EDGAR filings. Without the flag, refresh refuses to run over a sample. The flag has no effect once an EDGAR release is active.

## Coverage and retries

- **Schedule 13D and Form 4.** Refresh reads SEC quarterly master indexes, filters by filing date and uses the existing filing ingesters. At least one valid filing row must belong to the requested quarter, even when no rows match the supported forms. Refresh rejects malformed relevant rows, incomplete payloads indicated by the response, and truncated final rows. Schedule 13D is limited to the configured seed cohort. Form 4 includes all issuers. UTC dates through yesterday are eligible. With no prior release, or when replacing a sample, the default start is seven days before today, with December 18, 2024 as the earliest supported date. `--from-date YYYY-MM-DD` sets an explicit first date. `--max-days` bounds forward progress per attempt (default 7, range 1–31). Refresh also revisits the prior `--lookback-days` (default 7, range 1–31) and skips known accessions in its retained window. Changing the window later applies to future attempts. The ordinary filing replay deduplicates accessions that were already imported manually or fall outside the retained window. For arrivals indexed outside the lookback, build a new base snapshot from explicit ingest backfills or establish coverage on an empty database (with local PGlite, a fresh data directory).
- **Filings read twice.** An ordinary refresh does not read a filing again that its window already has. Another copy comes from a manual ingest, a base built over older bundles, or an archive that was read again. A filing at the SEC does not change, so its copies must say the same:
  - What only one copy knows, such as a time, an amendment number or the date of the original, is filled in, as long as the copies agree about the rest. A daily Form 4 copy beats a bulk one, which then only fills gaps. Of the exhibits of a 13D filing, the better parsed copy counts. So a newer parser that reads the same or learns more withholds nothing. Links, the archive's own row numbers and the list of followed managers are not compared. One moment written in two time formats is the same.
  - Any other difference is a disagreement, down to one word or one share, and nobody decides which copy is right. The build then works out the result once for each choice of copies. What they all give stands, and the rest is withheld. The reason names the filing.
  - Withheld are then: for a 13D campaign everything about now, that is the current Item 4 text and its summary, the stake and the people. For a Form 4, the purchase, and each cluster at its issuer that not every choice gives with the same amount, window, officers and names. For a 13F, that manager's whole quarter, and the changes to the next quarter, which start from it.
  - A campaign's names come from the run that starts with the latest filing. If two such runs give different names, the CIK is shown in place of the name, and the rest stands.
  - One copy can also contradict itself: a stored paragraph of an exhibit whose page, ID or exhibit does not exist, or two under one ID. Then no exhibit of that filing is cited and the campaign is withheld, as for an exhibit that could not be read. A copy that fits counts instead.
  - This withholds more than needed in these cases. The answer for a campaign, a line or a quarter is one unit, so a disputed stake also withholds an undisputed Item 4 text, and one disputed position, manager name or filing date withholds the whole 13F quarter. A ticker, an officer's title or a footnote on a Form 4 line is left out alone. If a line's number in the filing or the minute the filing came in differs, the purchase is withheld even when it is the same, and so is the cluster that would count it. And with more than 64 combinations of copies in one campaign, 13F quarter, or issuer with Form 4 filings, none of it is worked out, and all of it is withheld.
  - To settle a disagreement, read the filing from the SEC again and build a new base snapshot without the older bundles that hold it. One more copy beside them settles nothing.
- **Daily limits.** `--limit` sets the maximum number of newly discovered filings per source per date (default 2,000, range 1–20,000). Duplicate index rows and known accessions count once or are skipped. If any date exceeds the cap, refresh fails before downloading filings. Increase the cap and rerun. Previously published coverage and the release remain available.
- **Form 13F.** Refresh imports SEC Form 13F bulk archives, which group submissions by filing date: 2023 uses calendar-quarter files (`YYYYqN_form13f.zip`), `2024-Q1` uses the transition window (`01jan2024-29feb2024_form13f.zip`), and `2024-Q2` onward uses rolling three-month windows (`Dec–Feb`, `Mar–May`, `Jun–Aug`, `Sep–Nov`) that span two calendar-quarter master indexes. An archive becomes eligible on the 21st UTC calendar day after its window ends (for example, `2026-Q3` ending August 31 becomes eligible September 21 at 00:00 UTC). This is a refresh policy, and archive availability depends on the SEC. With no prior release, or when replacing a sample, refresh starts with the two most recent eligible windows. Use `--from-quarter YYYY-QN` to start earlier, back to 2023-Q1. Each run advances at most `--max-quarters` new archives (default 2, range 1–4) and rechecks the last two covered archives after seven UTC days, plus any previously failed archive recorded in `pendingArchiveRetries`. A recheck compares ZIP content hashes. Every checked archive must contain the eligible seed accessions across both spanned master indexes, including amendments. An unchanged archive reuses the active parsed bundle and reconciles the current indexes against it. A changed archive replaces that window’s selected bundle, while displaced editions stay on disk for manifest replay. If a Form 13F archive fetch, enrichment, or reconciliation fails, refresh records a warning, keeps any prior good bundle intact, queues the window for retry, and still publishes Schedule 13D and Form 4 updates. A filing from an earlier reporting quarter is included when it appears in an imported filing-window archive. By default refresh parses Form 13F archives in low-memory `seed_only` mode (skipping non-seed rows while scanning `COVERPAGE.tsv`, `SUMMARYPAGE.tsv`, and `INFOTABLE.tsv`); pass `--13f-mode full_universe` or set `ACTIVIST_13F_MODE=full_universe` to retain all non-seed peer managers for peer pricing comparisons.
- **Poison filings.** A Schedule 13D or Form 4 filing that fails to parse, or that the SEC answers with a permanent error, fails its date window and is retried on the next run. After three such failures refresh skips that filing, publishes the rest, and reports `Skipped poison ...` in `warnings` for as long as the filing stays in the lookback window. Outages and throttling do not count towards the limit. To retry a skipped filing, delete its row from `activist_radar.refresh_poison_filings` while it is still in the lookback window.
- **Retention.** `--retain-13f-quarters` (default 5, range 1–100) keeps the newest refreshed Form 13F quarters in new releases. `--retain-form4-days` (default 180, range 31–36,500) drops daily Form 4 bundles whose filings are all older than that, except bundles that a kept amendment still depends on. Manual bulk imports are never dropped. Retention only changes which inputs the next release selects. It deletes no files or R2 objects.
- **Extraction.** `--extract` or `ACTIVIST_REFRESH_EXTRACT=true` enables the existing 13D extraction pipeline. Configure `--ai-profile` or `ACTIVIST_AI_PROFILE` and the matching provider credentials. Use `--max-campaigns` and `--max-input-tokens` to override the existing defaults of 25 and 500,000. Campaign errors and exhausted extraction budgets fail the attempt. Refresh saves validated sidecars outside the publication inputs so retries can continue within the same budget. Withheld results produced by the extraction verifier follow the existing pipeline contract. Local PDF parsing runs during 13D ingest. Refresh disables cloud PDF escalation.

A successful bounded run checkpoints the windows it covered. Repeat the command to catch up on an older start date or quarter. A valid existing release without a refresh checkpoint requires both starting flags. Once a checkpoint exists, omit the starting flags or keep their original values. A change to the seed config requires established coverage for the new cohort. `--seed-file` overrides `config/seed-activists.json`.

## Publication and recovery

Everything below about publishing holds while protection is off. Once [protection is on](publication.md), a refresh prepares a release instead: it stores the inputs, the manifest and the checkpoint in R2, changes no release or pointer in the database, and reports the new ID as `prepared`. `pnpm publication publish` shows it to guests. This needs `DIRECT_URL`, the R2 settings, and [more rights for its login](permissions.md#let-the-refresh-prepare-a-release). Without them the refresh is refused and changes nothing. Until a prepared release is published, the next refresh starts from the published one and prepares another in its place.

One refresh lock covers the complete attempt. It is a Postgres advisory lock, or a lock file under `<dataDir>/releases/.refresh` with local PGlite. The existing build lock protects snapshot publication. Refresh and rollback acquire the refresh lock first. A `pnpm ingest` that downloads and the [live SEC validation](sec-validation.md) take it too, and stop while a refresh is running. Without a database these three also share a lock file under `~/.activist-radar`, so two data directories of one user cannot download at once. Each waits 125 ms after it gets its locks before its first request. Nothing spaces requests between jobs that share neither: two computers or two users without one database, or a job with a database beside one without. Run only one of those at a time. If the database session holding an advisory lock ends, a publish or rollback that has not reached its final lock check stops and the current release stays live. A process that passes the check blocks new lock holders until its transaction ends, so it can still commit safely. Losing the lock after the commit does not undo or fail the publication. The SEC indexes, filings, submissions and archives use one serialized, rate-limited fetcher. Raw ZIPs stay in memory.

Refresh verifies the active manifest and its input hashes before using its checkpoint. It stages new inputs in the data directory and passes the builder the expected hashes for the retained and new input paths. The builder verifies those inputs under its publication lock. The active manifest controls selection after rollback, including the selected Form 13F edition for each archive quarter. Each release's manifest and checkpoint are stored in Postgres, and the active checkpoint changes when the publish transaction moves the release pointer. `refresh-checkpoint.json` in the release directory is a local copy for inspection. If an attempt fails before publication, the previous release and checkpoint remain active. Refreshed PDF artifacts carry a hash of their complete bytes in the filename, so reingesting the same PDF can publish a new parse artifact while keeping the earlier edition replayable. A same-day replay with unchanged coverage, inputs and extraction reuses the existing release. If only coverage changed, refresh publishes that checkpoint in a new release.

Refresh records publication intent in the staging journal before committing the Postgres release pointer (`activist_radar.release_pointer`). During recovery it takes the publication lock before deciding whether to remove live links. It removes a link only when the journal is still in the promotion phase, publication state shows no intervening adoption, and neither retained manifest references the path. A changed release reservation history means another build may have seen the input. It does not establish a publication.

Recovery clears the staging directory and keeps live links when publication intent exists or the journal predates this protocol. It also keeps them when a missing or damaged manifest leaves publication uncertain. This can leave extra files on disk. The active manifest and newly staged input paths still govern refresh selection, and saved manifests can replay the retained files.

When a manual ingest finds an identical snapshot still hard-linked to refresh staging, it replaces the live link with an independent copy at the same path. Recovery checks file identity under the input commit lock so the manual import survives cleanup.

Run manual ingest, build or extraction separately from refresh against the same data directory. Refresh reads only inputs recorded in the active manifest and those it stages itself. To include manual inputs, build a new base snapshot explicitly, then supply both starting bounds the next time refresh runs. A fresh refresh selection can attest EDGAR origin. A verified refresh carries EDGAR provenance from an attested manual build or manifest replay, including one without a checkpoint. An unknown base stays unknown.

## Cloudflare R2 inputs

R2 lets a runner with an empty disk continue from the last release. It is off when no `R2_*` variable is set, and refresh then depends on the local data directory alone.

| Variable | Value |
| --- | --- |
| `R2_ACCOUNT_ID` or `R2_ENDPOINT` | The Cloudflare account ID, or the S3 endpoint as an `https` origin without the bucket. `R2_ENDPOINT` wins if both are set. |
| `R2_BUCKET` | A private bucket. |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | An R2 API token with Object Read & Write on that bucket only. |
| `R2_PREFIX` | Optional key prefix. Defaults to `activist-radar`. |

A partial set fails at `config` before refresh takes a lock or contacts the SEC. The error names the missing variables and never prints values.

1. **Hydrate.** Refresh reads the active manifest from Postgres and downloads each input that is missing or changed on disk from `inputs/sha256/<hash>`. It checks size and SHA-256 before writing the file. A missing or mismatched object fails the attempt at `config` before any SEC request.
2. **Upload objects, then move the pointer.** After staging, refresh uploads the new inputs, and only then does the Postgres publish transaction start. If an upload fails, the attempt fails at `build` and the current release stays active. Objects from a failed attempt are unreferenced and harmless.
3. **Keep paid extractions.** With `--extract`, validated sidecars are saved under `retry-cache/extractions/` before refresh checks for campaign errors or an exhausted budget. The next runner restores them and calls the model only for the remaining campaigns.

To move an existing data directory to R2, run refresh there once with the R2 variables set and confirm that it publishes a new release. That publish also uploads all unconfirmed local inputs from the active manifest (including displaced rollback-target inputs). A run that finds no changes publishes nothing and uploads nothing, so do not switch to an empty runner until a new `releaseId` appears.

Never add a lifecycle rule that expires `inputs/`. Releases, including the rollback target, need those objects. Objects under `retry-cache/` can expire, for example after 30 days.

## Schedule on GitHub Actions

Two workflows in `.github/workflows/` are started by hand on `main`: `refresh.yml` publishes, and `refresh-health-check.yml` checks freshness. The refresh job uses `/tmp/activist-radar-data`, which is empty on every run, so it needs both `DIRECT_URL` and R2.

**Do not turn on the schedules yet.** First complete these steps in order.

1. Rehearse locally against the real database and bucket. Publish once, then run again with a different, empty `--data-dir` and confirm that it succeeds.

   Before the first refresh on a version that takes the overview from the filings alone, look whether the hosted release was built from [saved overview entries](snapshot-provenance.md#saved-overview-entries). The query is there. No rows: go on. If the live release is listed, guests can still read it, but a refresh stops and names the file. Then build a new base snapshot without that file and supply both starting bounds, as [Publication and recovery](#publication-and-recovery) says for manual inputs. An older release that is listed can still be read, but not rebuilt.
2. Fill in the two GitHub environments under **Settings > Environments**. `activist-radar-refresh` needs the secrets `SEC_USER_AGENT`, `DIRECT_URL`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), and the variable `R2_BUCKET`. Its optional variables are `R2_PREFIX`, `ACTIVIST_13F_MODE` and, for extraction, `ACTIVIST_REFRESH_EXTRACT=true` and `ACTIVIST_AI_PROFILE`, with the provider's API key as a secret. `activist-radar-monitor` needs the secret `DATABASE_URL` for a dedicated monitor login. Create it with `NOSUPERUSER` and `NOBYPASSRLS`, do not make it the schema owner or a member of another role, and give it only the grants below. The policies let it read four tables. It sees no rows in the others, only that their columns exist. Do not grant `SELECT` on all tables. The monitor does not need them, and on a database without the latest migration that would include the view `protected_releases`, which shows a pending release. [permissions.md](permissions.md) lists the other roles.

```sql
GRANT USAGE ON SCHEMA activist_radar TO activist_monitor;
GRANT SELECT ON
  activist_radar.refresh_status, activist_radar.release_pointer, activist_radar.committed_pointer, activist_radar.releases, activist_radar.overview_items,
  activist_radar.campaigns_13d, activist_radar.campaign_filings_13d, activist_radar.campaign_reporting_persons_13d,
  activist_radar.campaign_exhibits_13d, activist_radar.campaign_paragraphs_13d, activist_radar.campaign_transitions_13d,
  activist_radar.campaign_extractions_13d, activist_radar.form4_trades, activist_radar.form4_reconciliations,
  activist_radar.form4_clusters, activist_radar.form4_cluster_officers, activist_radar.form4_cluster_trades,
  activist_radar.form4_cluster_reconciliations, activist_radar.form13f_managers, activist_radar.form13f_filings,
  activist_radar.form13f_positions, activist_radar.form13f_overlap_edges,
  activist_radar.unprotected_legacy_releases
  TO activist_monitor;
CREATE POLICY monitor_read_refresh_status ON activist_radar.refresh_status FOR SELECT TO activist_monitor USING (true);
CREATE POLICY monitor_read_release_pointer ON activist_radar.release_pointer FOR SELECT TO activist_monitor USING (true);
CREATE POLICY monitor_read_committed_pointer ON activist_radar.committed_pointer FOR SELECT TO activist_monitor USING (true);
CREATE POLICY monitor_read_releases ON activist_radar.releases FOR SELECT TO activist_monitor USING (true);
GRANT EXECUTE ON FUNCTION activist_radar.guest_releases(TEXT), activist_radar.legacy_slot_open(TEXT) TO activist_monitor;
```

Apply every migration before you run these grants. Once protection is on, the monitor also needs `ACTIVIST_RESTORE_ID`, the same value as the site. Without it, `check` reports `missing` at `guests`.

3. Check that both environments allow deployments from `main` only. Without that limit, a workflow edited on another branch could read the credentials.
4. Run `refresh.yml` on `main` by hand, then `refresh-health-check.yml`. The first live run over a sample release also needs the variable `ACTIVIST_REPLACE_SAMPLE=true` in the refresh environment. Remove it afterwards.
5. Uncomment the `schedule` lines in both workflow files. The health check runs a few hours after the refresh.

The health check exits nonzero when the last completed refresh failed or is older than 26 hours. Turn on GitHub Actions failure notifications so that someone sees it. See [operations.md](operations.md) for each result. Run only one scheduler. Disable the self-hosted schedule below before enabling this one.

## Schedule on a self-hosted server

The Vercel deployment does not use this mode. It suits a long-running Node server with a persistent data directory. Scheduling is off by default. To enable it, set `ACTIVIST_DATA_DIR` to the persistent directory, disable sample bootstrap, set `SEC_USER_AGENT`, and set `ACTIVIST_REFRESH_INTERVAL_MINUTES` (an integer from 1 to 10,080). Point `DATABASE_URL` (read by the server) and `DIRECT_URL` (used by refresh) at the same Postgres database. Start the service with the following command.

```sh
pnpm --silent refresh --schedule
```

The wrapper runs the existing HTTP server and starts a refresh immediately when the interval is configured. It waits for each attempt to finish before starting the interval timer. A failed attempt leaves the server running and is retried on the next interval. Command-line refresh options can follow `--schedule` and apply to each attempt. Unset the interval to run the same start command with scheduling disabled. Retain the regular `pnpm start` command for deployments with manual refreshes.

## Monitoring contract

The one-shot command writes exactly one compact JSON object and a newline to stdout. Use `pnpm --silent refresh` to omit the package manager banner. With scheduling enabled, each finished refresh emits the same line into the shared service logs alongside server output.

```json
{"status":"success","stage":"complete","completedAt":"2026-11-16T12:00:00.000Z","releaseId":"refresh-00000000-0000-0000-0000-000000000000","error":null}
```

| Field | Meaning |
| --- | --- |
| `status` | `success` for exit 0, including healthy no-change runs. `failed` and `skipped` exit 1. `skipped` means another operation held the refresh lock. |
| `stage` | `complete` for success. Otherwise `config` (including R2 configuration and hydration), `lock`, `13d`, `form4`, `13f`, `extract`, `build`, or `status`. Master-index discovery for the filing-date window is reported at `13d`. |
| `completedAt` | The attempt completion time as an ISO 8601 UTC timestamp. |
| `releaseId` | The current published release, or `null` if no valid pointer was available. A completed no-change run reports the same ID as the previous run. |
| `prepared` | Only once protection is on: the release that waits for `pnpm publication publish`. Omitted when nothing changed. |
| `error` | `null` on success. Failed and skipped attempts include a fixed summary suitable for logs and status consumers. |
| `warnings` | Optional array of non-fatal warning strings (omitted when empty), such as a deferred Form 13F archive failure while Schedule 13D and Form 4 still published. Also persisted to `activist_radar.refresh_status.warnings_json` and surfaced by `refresh-operations.ts check`. |

`<dataDir>/releases/refresh-status.json` holds a local copy of the same object for the latest completed success or failure, while `activist_radar.refresh_status` in Postgres is authoritative for remote monitoring. Refresh replaces the local file with a same-directory atomic rename. Lock skips appear only on stdout and preserve the stored result. Invalid command syntax also reports to stdout without opening the data directory. A forced termination, disk error or database error can prevent a status write. When publication succeeds but the status write fails, stdout reports `failed` at `status` with the published release ID. Monitor the age of `completedAt` as well as `status` so an interrupted or stopped schedule can be detected. The status record tracks attempts; use `activist_radar.release_pointer` to determine the release serving data after an independent rollback. Once a baseline is admitted that table is empty, and `activist_radar.committed_pointer` has the committed pair.
