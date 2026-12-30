# Publish, go back, withdraw and restore

For the person who runs the site. With protection on, guests see a release only after its backup is confirmed, a refresh no longer publishes by itself, and a withdrawn release never comes back. `pnpm publication` does all of it:

| Command | What it does |
| --- | --- |
| `show-state` | Changes nothing. Says what guests see, what is wrong and what to do next. Run it before and after everything else |
| `turn-on` | Turns on protection for the live release. Once, and for good |
| `publish` | Shows the release that the last refresh prepared |
| `go-back` | Shows the release before the live one again |
| `withdraw` | Takes a release away from guests for good |
| `restore` | Opens a restored copy of the database, or rebuilds an empty one from the bucket |

With protection on, publishing is daily work: a refresh only prepares a release, and someone has to run `publish`, look at the site and take a copy.

An action without `--release` only says what it would do and prints the full command. **If an action is interrupted, run the same command again.** Of two people who run one at the same time, one wins and the other is told to wait. The command ends with 0 when all is well, 1 when it stopped or something needs attention, and 2 when it only showed a plan.

## Settings

Every name is in [`.env.example`](../.env.example), and `pnpm publication` reads `.env`. Nothing has a default.

- `DIRECT_URL` with the login that owns the tables (`postgres` on Supabase), on port `5432`. Not the refresh login.
- `ACTIVIST_RESTORE_ID`: `openssl rand -hex 16`. The site and the health check need the same value.
- `ACTIVIST_PUBLICATION_ENVIRONMENT`: a name such as `production`. It never changes.
- `ACTIVIST_JOURNAL_PRIVATE_KEY`: `openssl genpkey -algorithm ed25519 -outform DER | base64`, on one line. It signs the journal. Keep a copy outside the bucket and the database: if it is lost, guests keep what they see, but the only way to publish again is to [start over](#start-over).
- The `R2_*` settings of the refresh, and `R2_RECEIPT_BUCKET`. The token here must read and write both buckets. **The token of the refresh job must not be able to write the receipt bucket.**

The bucket holds the journal, which lists every step and withdrawal. The receipt bucket holds one small object that says how long the journal is. If both are the same bucket, one deletion can take both, and a restored database then cannot tell that a withdrawal is missing. Two buckets help against that, but not against a stolen token, which opens both. Never let a rule expire anything but `retry-cache/`.

## Turn on protection

1. Apply and check the migrations as [release.md](release.md#database-migrations) says. Give the refresh login the [rights to prepare a release](permissions.md#let-the-refresh-prepare-a-release), and `activist_monitor`, the login of the health check, [its rights](refresh.md#schedule-on-github-actions). `show-state` lists what a login still lacks. Pause the refresh.
2. Set `ACTIVIST_RESTORE_ID` for production in Vercel, and get a deployment ready without making it live: `vercel deploy --prod --skip-domain`. It prints a URL. Before protection is on, that deployment shows nothing. Merge nothing to `main` until step 4, because that deploys too.
3. Run `show-state`, then `turn-on`. It first proves that every file of the release is in the bucket. If not, the site stays as it is.
4. Make the deployment live at once: `vercel promote URL`. **Until then guests see nothing.**
5. Open `/api/releases/current` on the site. Watch that address, not `/api/health`, which also answers 200 with a wrong ID. Set `ACTIVIST_RESTORE_ID` for the health check too.
6. [Take a copy of the database](#copies) and resume the refresh.

If it says that the journal belongs to another start, a refresh ran between two attempts. If `show-state` says that protection is off and `journal/` holds only `00000001.json`, delete that object and `journal-receipt.json`, then start again. Otherwise another database uses this journal: stop. If this one should replace it, see [Restore](#restore).

## Publish

1. Run a refresh. It stores the new release in the bucket, changes nothing for guests, and prints the ID. A later refresh replaces a prepared release that was not published.
2. Run `publish` from a clean checkout of the commit that the refresh ran, which its run on GitHub names. Mostly `git pull` is enough. With another version, `publish` stops before it changes anything. Guests see the old release until the last step.
3. Take a copy of the database, also after `go-back`.

An ID is used only once: a release that was cancelled, or that you went back from, needs a new refresh.

## A wrong or missing object

If a file of the live release is missing in the bucket, or its content is wrong, every step that needs it stops and names the object. Guests keep what they see. The name ends with the SHA-256 of the right content, so `shasum -a 256 FILE` shows whether a file is the right one. Where to get it:

- An input: from a machine that ran the refresh, or from the source it came from.
- The manifest or the checkpoint of a release: from the database. For a checkpoint, use `checkpoint_json` and `release_checkpoints`.

```sh
printf %s "$(psql "$DIRECT_URL" -qAtc "SELECT activist_radar.canonical_json(manifest_json) FROM activist_radar.releases WHERE release_id = 'ID'")" > FILE
```

Then replace the object, or do it in the Cloudflare dashboard:

```sh
npx wrangler r2 object delete BUCKET/activist-radar/inputs/sha256/SHA256 --remote
npx wrangler r2 object put BUCKET/activist-radar/inputs/sha256/SHA256 --file FILE --remote
```

If nobody has the file any more, withdraw the release that needs it.

## Go back or withdraw

`go-back` shows the release before the live one. There is none before that until the next publication, and the health check reports a mismatch until then.

`withdraw --release ID --reason "why"` works at once, also while someone publishes or while publishing is frozen. If the release is live, guests see nothing until you go back or publish. If it then says that the journal does not have it yet, run it again until it does: only then does a restored database know about it. While protection is off, a withdrawal does not reach the app version from before protection, which goes on showing the release: deploy the new one first.

## Copies

The bucket and the receipt bucket are the backup. They have every input, manifest and checkpoint, and the journal with every step and withdrawal, so `restore` can rebuild the site from them alone. A current copy of the database is faster, and also has what the bucket does not: the logins' rights and the record of the last refresh, without which the health check says `missing` until the next one.

A copy is current until the next step reaches the journal: `publish` and `go-back`, also an attempt that failed or is still running. After that it is too old, and an empty database takes its place. A withdrawal does not make a copy too old. `show-state` says from when on a copy is current.

With the PostgreSQL 17 tools or newer, take a copy and put it back into a database without the schema `activist_radar`:

```sh
pg_dump --format=custom --schema=activist_radar --file=activist-radar.dump "$DIRECT_URL"
pg_restore --exit-on-error --single-transaction --no-owner --dbname="$NEW_DIRECT_URL" activist-radar.dump
```

The logins are not in the copy, but their rights are. So create `activist_radar_reader`, `activist_radar_writer` and, if you use it, `activist_monitor` in the new project first, as [Restore](#restore) shows.

## Restore

1. Stop the refresh. **Start with the site:** set a **new** `ACTIVIST_RESTORE_ID` for it and deploy it. Guests see nothing from then on, whatever database it reads. Otherwise it could show a copy from before a withdrawal.
2. Set `NEW_DIRECT_URL` to the owner's login in the new database with `read -rs NEW_DIRECT_URL`, so that the shell does not keep it. Create the logins that do not exist there yet, with new passwords in place of these words. Type them into `psql --no-readline "$NEW_DIRECT_URL"`, which writes no history. Leave the last one out if the health check has no login of its own.

   ```sql
   CREATE ROLE activist_radar_reader LOGIN PASSWORD 'READER_PASSWORD';
   CREATE ROLE activist_radar_writer LOGIN PASSWORD 'WRITER_PASSWORD';
   CREATE ROLE activist_monitor LOGIN PASSWORD 'MONITOR_PASSWORD';
   ```

   Then put a [current copy](#copies) back. Without one, apply every migration to the empty database. An error undoes all of them:

   ```sh
   cat supabase/migrations/*.sql | psql "$NEW_DIRECT_URL" --set ON_ERROR_STOP=1 --single-transaction
   ```

   After the migrations, give the logins their rights again: those of [the refresh](permissions.md#let-the-refresh-prepare-a-release) and of [the health check](refresh.md#schedule-on-github-actions). Run no refresh there.
3. Set `DIRECT_URL` to the new database, and `ACTIVIST_RESTORE_ID` to the new value.
4. Run `show-state`, which also lists what a login lacks, then `restore`. On a copy, it takes over every withdrawal and proves the release from the bucket. In an empty database it first says which site, how many entries and which releases it found, then rebuilds them. If it stops, repeat it. If it says to take another, empty database, start again with one: a refresh ran in this one, or the lost database finished a step after this one was rebuilt.
5. Point the site, the refresh and the health check at the new database, with the new ID. The lost database can publish nothing any more, should it come back.

A rebuild needs the version of the app that published the live release, or one that builds the same from the same inputs. If it does not, `restore` says so and changes nothing. The journal has the commit of each `publish`, and the plan of `restore` names it: `git switch --detach COMMIT`, then `pnpm install`. It is not there for a release from before protection, or if it says `unknown`. Then `restore` says when the release was prepared, and `git rev-list -1 --before=TIME origin/main` finds the commit. If only the release before the live one cannot be rebuilt, it is withdrawn, and there is nothing to go back to until the next publication. If neither can be rebuilt, `restore` changes nothing, also when the live release was withdrawn. The likely cause is the version of the app. [Start over](#start-over) only if the files are really gone.

If entries of the journal are gone, put those objects back. Without them no database can publish or be restored, but guests keep what they see.

## Start over

Only when the signing key is lost, or the bucket cannot be repaired. The old database keeps showing its last release until you point the site away from it.

1. Take an empty database with every migration and the logins with their rights, as in step 2 of [Restore](#restore).
2. Choose a new `R2_PREFIX`, `ACTIVIST_PUBLICATION_ENVIRONMENT`, `ACTIVIST_JOURNAL_PRIVATE_KEY` and `ACTIVIST_RESTORE_ID`. Delete nothing in the old place.
3. Run a refresh with `--from-date` and `--from-quarter`, as for the first one. Then [turn on protection](#turn-on-protection) and point everything at the new database.

This loses the journal with all its withdrawals, the earlier releases, and every filing from before the new start dates. Withdrawn releases cannot return, because no release does, but the same wrong filing can be in the new ones.

## Lift a freeze

Publishing freezes when the database, the journal and the bucket contradict each other. `show-state` gives the reason. Find the cause first. Then, as the owner of the tables:

```sql
UPDATE activist_radar.publication_control SET frozen_reason = NULL;
```

Run `show-state` again and follow its last line. An interrupted action is still waiting: repeat it, which finishes it or cancels it and starts again, or withdraw its release, which cancels it. If the cause is still there, publishing freezes again.

## A lost receipt

`show-state` prints the object to store in the receipt bucket. Store it only if the journal is complete: on the live database, the number of entries and the number that the database has applied must be the same. If that database is lost too, nothing proves it. Check that the last entry in `journal/` is from the last thing you did.
