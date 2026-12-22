# Incremental SEC refresh

Run a refresh from the repository root with `SEC_USER_AGENT` configured in the service environment or `.env`. The data directory defaults to `ACTIVIST_DATA_DIR`, with `data` as the local fallback. Use a sample-free directory. On the Railway image set `ACTIVIST_BOOTSTRAP_SAMPLE=false`. If the volume already contains the legacy demo fixtures, point the service at a clean data directory before enabling refresh.

```sh
pnpm --silent refresh --data-dir /data
```

## Coverage and retries

- **Schedule 13D and Form 4.** Refresh reads SEC quarterly master indexes, filters by filing date and uses the existing filing ingesters. At least one valid filing row must belong to the requested quarter, even when no rows match the supported forms. Refresh rejects malformed relevant rows, incomplete payloads indicated by the response, and truncated final rows. Schedule 13D is limited to the configured seed cohort. Form 4 includes all issuers. UTC dates through yesterday are eligible. On a new volume, the default start is seven days before today, with December 18, 2024 as the earliest supported date. `--from-date YYYY-MM-DD` sets an explicit first date. `--max-days` bounds forward progress per attempt (default 7, range 1–31). Refresh also revisits the prior `--lookback-days` (default 7, range 1–31) and skips known accessions in its retained window. Changing the window later applies to future attempts. The ordinary filing replay deduplicates accessions that were already imported manually or fall outside the retained window. For arrivals indexed outside the lookback, build a new base snapshot from explicit ingest backfills or establish coverage on a fresh data directory.
- **Daily limits.** `--limit` sets the maximum number of newly discovered filings per source per date (default 2,000, range 1–20,000). Duplicate index rows and known accessions count once or are skipped. If any date exceeds the cap, refresh fails before downloading filings. Increase the cap and rerun. Previously published coverage and the release remain available.
- **Form 13F.** Refresh imports SEC Form 13F bulk archives, which group submissions by filing date: 2023 uses calendar-quarter files (`YYYYqN_form13f.zip`), `2024-Q1` uses the transition window (`01jan2024-29feb2024_form13f.zip`), and `2024-Q2` onward uses rolling three-month windows (`Dec–Feb`, `Mar–May`, `Jun–Aug`, `Sep–Nov`) that span two calendar-quarter master indexes. An archive becomes eligible on the 21st UTC calendar day after its window ends (for example, `2026-Q3` ending August 31 becomes eligible September 21 at 00:00 UTC). This is a refresh policy, and archive availability depends on the SEC. A fresh volume starts with the two most recent eligible windows. Use `--from-quarter YYYY-QN` to start earlier, back to 2023-Q1. Each run advances at most `--max-quarters` new archives (default 2, range 1–4) and rechecks the last two covered archives after seven UTC days, plus any previously failed archive recorded in `pendingArchiveRetries`. A recheck compares ZIP content hashes. Every checked archive must contain the eligible seed accessions across both spanned master indexes, including amendments. An unchanged archive reuses the active parsed bundle and reconciles the current indexes against it. A changed archive replaces that window’s selected bundle, while displaced editions stay on disk for manifest replay. If a Form 13F archive fetch, enrichment, or reconciliation fails, refresh records a warning, keeps any prior good bundle intact, queues the window for retry, and still publishes Schedule 13D and Form 4 updates. A filing from an earlier reporting quarter is included when it appears in an imported filing-window archive. By default refresh parses Form 13F archives in low-memory `seed_only` mode (skipping non-seed rows while scanning `COVERPAGE.tsv`, `SUMMARYPAGE.tsv`, and `INFOTABLE.tsv`); pass `--13f-mode full_universe` or set `ACTIVIST_13F_MODE=full_universe` to retain all non-seed peer managers for peer pricing comparisons.
- **Extraction.** `--extract` or `ACTIVIST_REFRESH_EXTRACT=true` enables the existing 13D extraction pipeline. Configure `--ai-profile` or `ACTIVIST_AI_PROFILE` and the matching provider credentials. Use `--max-campaigns` and `--max-input-tokens` to override the existing defaults of 25 and 500,000. Campaign errors and exhausted extraction budgets fail the attempt. Refresh saves validated sidecars outside the publication inputs so retries can continue within the same budget. Withheld results produced by the extraction verifier follow the existing pipeline contract. Local PDF parsing runs during 13D ingest. Refresh disables cloud PDF escalation.

A successful bounded run checkpoints the windows it covered. Repeat the command to catch up on an older start date or quarter. A valid existing release without a refresh checkpoint requires both starting flags. Once a checkpoint exists, omit the starting flags or keep their original values. A change to the seed config requires established coverage for the new cohort. `--seed-file` overrides `config/seed-activists.json`.

## Publication and recovery

One refresh lock covers the complete attempt under `<dataDir>/releases/.refresh`. The existing build lock protects snapshot publication. Refresh and rollback acquire the refresh lock first. The SEC indexes, filings, submissions and archives use one serialized, rate-limited fetcher. Raw ZIPs stay in memory.

Refresh verifies the active manifest and its input hashes before using its checkpoint. It stages new inputs on the data volume and passes the builder the expected hashes for the retained and new input paths. The builder verifies those inputs under its publication lock. The active manifest controls selection after rollback, including the selected Form 13F edition for each archive quarter. A release carries its `refresh-checkpoint.json` alongside its manifest. The active checkpoint changes when the builder replaces `current.json`. If an attempt fails before publication, the previous release and checkpoint remain active. Refreshed PDF artifacts carry a hash of their complete bytes in the filename, so reingesting the same PDF can publish a new parse artifact while keeping the earlier edition replayable. A same-day replay with unchanged coverage, inputs and extraction reuses the existing release. If only coverage changed, refresh publishes that checkpoint in a new release.

Refresh records publication intent in the staging journal before replacing `current.json`. During recovery it takes the publication lock before deciding whether to remove live links. It removes a link only when the journal is still in the promotion phase, publication state shows no intervening adoption, and neither retained manifest references the path. A changed release reservation history means another build may have seen the input. It does not establish a publication.

Recovery clears the staging directory and keeps live links when publication intent exists or the journal predates this protocol. It also keeps them when a missing or damaged manifest leaves publication uncertain. This can leave extra files on the volume. The active manifest and newly staged input paths still govern refresh selection, and saved manifests can replay the retained files.

When a manual ingest finds an identical snapshot still hard-linked to refresh staging, it replaces the live link with an independent copy at the same path. Recovery checks file identity under the input commit lock so the manual import survives cleanup.

Run manual ingest, build or extraction separately from refresh against the same volume. Refresh reads only inputs recorded in the active manifest and those it stages itself. To include manual inputs, build a new base snapshot explicitly, then supply both starting bounds the next time refresh runs. With AR-4 provenance support, a fresh refresh selection can attest EDGAR origin. A verified refresh carries EDGAR provenance from an attested manual build or manifest replay, including one without a checkpoint. An unknown base stays unknown.

## Schedule on the persistent volume

Scheduling is off by default. To enable it on the existing Railway service, mount the data volume at `/data`, set `ACTIVIST_DATA_DIR=/data`, disable sample bootstrap, set `SEC_USER_AGENT`, and set `ACTIVIST_REFRESH_INTERVAL_MINUTES` (an integer from 1 to 10,080). Set the service start command to the following.

```sh
pnpm --silent refresh --schedule
```

The wrapper runs the existing HTTP server and starts a refresh immediately when the interval is configured. It waits for each attempt to finish before starting the interval timer. A failed attempt leaves the server running and is retried on the next interval. Command-line refresh options can follow `--schedule` and apply to each attempt. Unset the interval to run the same start command with scheduling disabled. Retain the regular `pnpm start` command for deployments with manual refreshes. Use one service and its existing volume so the snapshot server sees newly published releases.

## Monitoring contract

The one-shot command writes exactly one compact JSON object and a newline to stdout. Use `pnpm --silent refresh` to omit the package manager banner. With scheduling enabled, each finished refresh emits the same line into the shared service logs alongside server output.

```json
{"status":"success","stage":"complete","completedAt":"2026-11-16T12:00:00.000Z","releaseId":"refresh-00000000-0000-0000-0000-000000000000","error":null}
```

| Field | Meaning |
| --- | --- |
| `status` | `success` for exit 0, including healthy no-change runs. `failed` and `skipped` exit 1. `skipped` means another operation held the refresh lock. |
| `stage` | `complete` for success. Otherwise `config`, `lock`, `13d`, `form4`, `13f`, `extract`, `build`, or `status`. Master-index discovery for the filing-date window is reported at `13d`. |
| `completedAt` | The attempt completion time as an ISO 8601 UTC timestamp. |
| `releaseId` | The current published release on the data volume, or `null` if no valid pointer was available. A completed no-change run reports the same ID as the previous run. |
| `error` | `null` on success. Failed and skipped attempts include a fixed summary suitable for logs and status consumers. |
| `warnings` | Optional array of non-fatal warning strings (omitted when empty), such as a deferred Form 13F archive failure while Schedule 13D and Form 4 still published. Also persisted to `activist_radar.refresh_status.warnings_json` and surfaced by `refresh-operations.ts check`. |

`<dataDir>/releases/refresh-status.json` holds the same object for the latest completed success or failure. Refresh replaces it with a same-directory atomic rename. Lock skips appear only on stdout and preserve the stored result. Invalid command syntax also reports to stdout without opening a volume. A forced termination or volume error can prevent a status write. When publication succeeds but the status write fails, stdout reports `failed` at `status` with the published release ID. Monitor the age of `completedAt` as well as `status` so an interrupted or stopped schedule can be detected. The status file records attempts. Use `current.json` to determine the release serving data after an independent rollback.
