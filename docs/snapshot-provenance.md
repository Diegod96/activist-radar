# Snapshot provenance and filing coverage

Every new release records `sourceMode`, `builtAt`, and `filingCoverage` in `manifest.json`. The API returns these fields from `/api/health`, `/api/releases/current`, and `/api/releases/by-id/:releaseId`. Health still returns HTTP 200 when no release is published, with null snapshot fields. With `?shown=<releaseId>`, health also returns in `shown` what the lookup by ID says about that release, or null if it may not be read. The application uses the retained release's metadata when a workspace is pinned.

| Source mode | Meaning |
| --- | --- |
| `sample_fixtures` | The bootstrapped demo includes simulated filings and thesis summaries. |
| `edgar_release` | The publisher explicitly declared that the live roots contain imported EDGAR data. |
| `unknown` | The publisher did not declare the source, or the snapshot predates provenance metadata. |

`builtAt` is the snapshot build time. `filingCoverage` gives the earliest and latest filing dates in the deduplicated Schedule 13D, Form 4, and Form 13F inputs. Coverage can include filings withheld from analytics, and a date range gives no guarantee that all intervening filings were imported. The overlap view separately shows the 13F report quarter. Empty pillars have null ranges. Snapshots built before filing coverage was recorded show that filing dates are unavailable.

## Bootstrap, replay, and export

- `ACTIVIST_BOOTSTRAP_SAMPLE=true` can seed a sample when the target database has no releases and the data directory has no release directories, legacy `current.json`, or live input files. The sample uses `sample-inputs/` within the data directory, separate from `raw/`, `cache/`, and `config/`. Bootstrap holds the build lock and rechecks eligibility while holding the lock that serializes live ingest file commits. If live ingest commits during sample staging, startup leaves publication to the live build.
- After confirming the live roots contain only imported SEC inputs and their derived files, declare the source with `pnpm build --data-dir <dir> --source edgar_release`. Plain `pnpm build` uses `unknown`.
- `pnpm build --data-dir <dir> --from-manifest <manifest>` preserves the original source and verifies its frozen inputs. Input paths are relative to `<dir>/sample-inputs` for tagged sample manifests and relative to `<dir>` for other manifests. Preserve the sample directory if you need to replay a sample release.
- `pnpm build:demo-data` builds a sample in a temporary directory. `pnpm build:demo-data --data-dir <dir>` exports the current release and uses the manifest's source. The static app can open releases with some or all tour stops missing. Demo files use format version 2. The app refuses version 1 files, which can contain private build metadata, so regenerate them with `pnpm build:demo-data`.

## Data directories seeded by an older bootstrap

Older versions wrote fixtures under the live `raw/` and `cache/extractions/` roots. Treat any untagged release from those directories as unknown. To switch to EDGAR data, use a clean data directory and import again, or back up the existing directory and move the old sample files outside all build input roots. Preserve confirmed EDGAR imports.

The legacy sample bundles are `raw/13d/phase1-campaigns.json`, `raw/form4/phase3-form4.json`, and `raw/13f/phase4-13f.json`. The builder also recognizes renamed copies and known simulated Form 4 accession numbers, including those copied into an otherwise genuine bundle. To quarantine a rejected file, move it outside the input roots named above before resuming ingest or build.

The extraction cache reader also refuses marked or recognized legacy demo sidecars. Move the identified cache file outside `cache/extractions/` and rerun `pnpm extract` on confirmed EDGAR inputs. Use the legacy sample manifest's inventory and hashes to confirm which files came from the old seed. Existing cache results from a genuine extraction remain reusable.

If an interrupted bootstrap reports that `sample-inputs/` differs from the fixture seed, back up and move that folder before restarting a sample-only instance.

## Saved overview entries

The first versions also read overview entries from files: `overview-items*.json`, and files under `cache/extractions/` whose name is not a 64-digit cache key. The overview comes from the filings now. A build stops at such a file and names it, also when it rebuilds an older release from its manifest, because the result would silently miss those entries. An older release that is already built can still be read and verified. To build from such a folder, move the file outside `raw/`, `cache/` and `config/` first.

This finds the releases in a database that were built from such a file. A manifest lists every file that its release was built from, and this only reads:

```sql
SELECT r.release_id, i ->> 'path' AS path
FROM activist_radar.releases r, jsonb_array_elements(r.manifest_json -> 'inputs') i
WHERE i ->> 'path' ~ '(^|/)overview-items[^/]*\.json$'
   OR (i ->> 'kind' = 'extraction' AND i ->> 'path' !~ '^cache/extractions/[0-9a-f]{64}\.json$');
```
