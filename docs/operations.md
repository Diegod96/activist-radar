# Snapshot refresh operations

Run the operations CLI from the application checkout against the database that the refresh job publishes to. It connects to `DIRECT_URL`, or to `DATABASE_URL` if `DIRECT_URL` is unset, and does not load `.env`. Export the variable, or add `--env-file-if-exists=.env` after `tsx`. With neither set, it uses local PGlite under `<data-dir>/releases/pglite`. `--data-dir` takes precedence over `ACTIVIST_DATA_DIR`, which defaults to `data`.

## Monitor a scheduled refresh

```sh
pnpm exec tsx src/cli/refresh-operations.ts check --max-age-hours 26
```

Run `check` independently of the refresh job so it can detect a job that never started or stopped reporting. Schedule it after the expected refresh window and allow time for the job to finish. The default threshold is 26 hours. Adjust it to the refresh interval plus the normal execution window. On Postgres, a read-only role is enough if it has the grants and policies listed in [refresh.md](refresh.md#schedule-on-github-actions).

The refresh command stores its latest completed attempt in `activist_radar.refresh_status` and also writes `<data-dir>/releases/refresh-status.json` atomically. The record contains `status`, `stage`, `completedAt`, `releaseId`, and `error`. A successful no-change refresh advances `completedAt` while retaining the existing release ID and build time. A refresh skipped because another process holds the lock reports a nonzero exit to the job runner and leaves the record with the lock owner.

The monitor prints one JSON line with `status`, `stage`, `completedAt`, `releaseId`, and `errorSummary`. Completion time and release ID describe the recorded refresh when available. The monitor uses fixed diagnostic text, with validated release IDs when it finds a mismatch. It excludes the source error text from alerts.

| Result | Exit | Operator action |
| --- | --- | --- |
| `healthy` | `0` | The last refresh is recent and its release matches the `activist_radar.release_pointer` row and the active Postgres/PGlite `activist_radar.releases` metadata row (and database size is within limits). Guests can read a current release. |
| `missing` | `1` | Confirm that the scheduler ran and that the job and monitor use the same database. The monitor needs `DIRECT_URL` or `DATABASE_URL` in its environment, otherwise it reads local PGlite. Check `activist_radar.refresh_status` / `refresh-status.json` or `activist_radar.release_pointer` as indicated by `stage`. |
| `missing` at `guests` | `1` | Guests cannot read any release, however recent the refresh is. `pnpm publication show-state` says why and what to do: see [publication.md](publication.md). Once protection is on, the monitor also needs `ACTIVIST_RESTORE_ID` with the value the site uses, and reports this result without it. |
| `failed` | `1` | Inspect the refresh job exit and logs for the reported stage. Resolve the cause before retrying. |
| `stale` | `1` | Check the job schedule and the last completion time. Then run a refresh. |
| `invalid` | `1` | Check the status record, clock, pointer, release metadata, database size or missing right named by the diagnostic. A release mismatch can follow a rollback, manual build, unfinished refresh, or failure to write the new status. Check the refresh job result as well as the record. |
| `invalid` at `arguments` | `2` | Correct the monitor command or its freshness threshold. |

Configure the job runner to alert on nonzero exits from both the refresh command and `check`. The refresh exit catches a status write failure immediately. The monitor can catch a mismatch after publication or a status record that becomes stale. The monitor measures refresh completion age, while the snapshot's build time and filing coverage describe the published data.

## Restore the retained prior snapshot

Only while protection is off. Once it is on, use [`pnpm publication go-back`](publication.md#go-back-or-withdraw), because these steps are refused then. `pnpm publication show-state` says which it is.

1. Pause scheduled refreshes and let any active run finish. Inspect the current pointer in the database.

   ```sql
   SELECT current_release_id, previous_release_id FROM activist_radar.release_pointer;
   ```

2. Use `current_release_id` for `--expected-current` and `previous_release_id` for `--to`. Set `DIRECT_URL` to the session-pooler URL (port `5432`) and role that refresh uses, because rollback holds session advisory locks. Then, if `release-b` is active and `release-a` is the retained prior snapshot, run the following command.

   ```sh
   pnpm exec tsx src/cli/refresh-operations.ts rollback \
     --expected-current release-b --to release-a
   ```

   Rollback takes the refresh lock first (`activist_radar:refresh` advisory lock or `.refresh/.build.lock`) and then the publication lock (`activist_radar:build` advisory lock or `.build.lock`). It rereads `activist_radar.release_pointer` under both locks and checks that the two IDs still match. It validates the prior release inside Postgres/PGlite (`activist_radar.releases`, overview counts, and required `activist_radar.*` tables and columns for the overview, lists, and detail pages). It then atomically updates `activist_radar.release_pointer` inside a write transaction and returns `rolled_back` with exit `0`. Failure returns a structured diagnostic with exit `1` or exit `2` for invalid arguments. If a lock is held, wait for its process to finish and recheck the IDs before retrying. Local lock files are removed on release. The next attempt can reclaim one left by a crash if it names a process that is no longer running. It holds `.build.lock.reclaim` while it does so.

3. Check `/api/releases/current` on the service and confirm it reports the restored ID. The running reader reads `activist_radar.release_pointer` directly and picks up the change immediately. Confirm that `/api/overview` returns the same ID. Rollback clears `previous_release_id` on `activist_radar.release_pointer` and leaves both releases in `activist_radar.releases`. A subsequent normal publish can prune old unreferenced releases.

4. Inspect the failed release and refresh logs, then resume normal refresh when the underlying issue is resolved. Rollback preserves the latest refresh record and checkpoint. A successful refresh record that still names the displaced release continues to produce a mismatch until a subsequent successful refresh records the active ID.

If `activist_radar.release_pointer` is unreadable, the prior ID is absent, or the prior release fails verification, recover from a known-good backup or rebuild through the normal publisher. Use the API's current release endpoint to confirm the result before resuming the schedule.
