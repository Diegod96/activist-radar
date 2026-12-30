# Database permissions

The live database has [two logins](#the-sites-two-logins), one that reads and one that writes. The rest of this page is the narrower split that should replace them: each job connects with its own role that can do only that job. It lists the roles, what a test proves about them, and what is still open.

## The site's two logins

[`20261224000000_site_access.sql`](../supabase/migrations/20261224000000_site_access.sql) has their rules. The live database already had them, so the file changes nothing there. In an empty or local database it creates both roles without a login or password. The owner of the tables must run it.

| Role | Before a baseline is admitted | After |
|---|---|---|
| `activist_radar_reader` serves the site | Reads every filing table and the two release views | Gets the current and previous release from `guest_releases`, with the configured restore ID. Sees no committed pointer, intent, denial reason or journal text |
| `activist_radar_writer` refreshes and publishes | Writes every table that existed before protected publication, and asks which release guests can read | Can still write refresh status, poison counts and unretained releases. Can change no pointer, retained release, used release ID or publication table |

Default privileges give both roles grants on every table and view that the owner adds later. They are worth nothing until the table has a policy. So a new table that the site reads needs a policy for the reader, and a new function needs a grant.

Neither role is as narrow as `ar_guest` and the others below. The reader's policies cover whole tables, so someone with that login can also read the filing rows of a release that is not confirmed yet or was withdrawn. The site itself never asks for them.

After a baseline is admitted, the writer cannot refresh or publish until it gets more. No migration grants this.

### Let the refresh prepare a release

A refresh then only reads the control state and stores the new release in R2. The owner of the tables publishes it with [`pnpm publication`](publication.md). So the writer needs to read five tables, and nothing else. The owner runs this once:

```sql
CREATE POLICY refresh_prepares ON activist_radar.publication_control FOR SELECT TO activist_radar_writer USING (TRUE);
CREATE POLICY refresh_prepares ON activist_radar.publication_slot FOR SELECT TO activist_radar_writer USING (TRUE);
CREATE POLICY refresh_prepares ON activist_radar.committed_pointer FOR SELECT TO activist_radar_writer USING (TRUE);
CREATE POLICY refresh_prepares ON activist_radar.served_pointer FOR SELECT TO activist_radar_writer USING (TRUE);
CREATE POLICY refresh_prepares ON activist_radar.release_denials FOR SELECT TO activist_radar_writer USING (TRUE);
```

They also show this login the reasons of withdrawals and which release is being published. `pnpm publication show-state` names what is still missing.

### Publish without the owner

This is not built. Whoever publishes with a login other than the owner needs:

- To check that work may start, and to propose: what `ar_refresh` has below. That is reading `publication_control`, `publication_slot`, `committed_pointer`, `served_pointer` and `release_denials`, and calling `publication_base`, `policy_revision` and `publication_propose`.
- To build or roll back under a reservation: what `ar_publisher` has. That is reading `publication_reservations` and the release IDs in `release_allows`, moving `committed_pointer`, and calling `release_ref`, `release_intact` and `sha256_text`.
- To reserve, confirm, reject, abandon and deny: what `ar_writer` has. To open reads: what `ar_restorer` has.

Give these to the separate roles rather than to this one login.

## Narrower roles

**No live database has these roles.** They exist only in [`tests/restore/postgres-roles.sql`](../tests/restore/postgres-roles.sql), which the test below applies to a throwaway database. Nothing in `src/` or `supabase/` runs that file. Apart from the site's two logins, the migrations only close access: every table has row security, `PUBLIC`, `anon` and `authenticated` lose the grants the schema owner gave them, and the two release views follow the row security of whoever reads them. See [Limits](#limits).

| Role | Can | Cannot |
|---|---|---|
| `ar_guest` | Read filing data of the releases that guests may see now, and `guest_releases` | Read a pending, denied or older release, a manifest, control state, or the cache key and AI model of an extraction |
| `ar_refresh` | Read committed state and poison counts, propose a publication | Reserve, publish, prune, deny, freeze, read filing data, or write run status, poison counts, recheck progress or the weekly meter |
| `ar_publisher` | Insert the rows of the one reserved candidate, and move the committed pointer as reserved. Read the reservations, approvals and served pair, to check its own reservation and to report a damaged rollback target | Write any other release, delete anything, confirm, deny or freeze. A damaged target that guests can read still needs the writer to withdraw it |
| `ar_writer` | Run the journaled steps through the protocol functions: baseline, reserve, confirm, reject, abandon, deny, freeze | Write any table directly, or open protected reads |
| `ar_restorer` | The same as the writer, and open protected reads after a restore | Write any table directly |
| `ar_cleanup` | Nothing yet | Everything, including pruning |
| `ar_monitor` | Read the refresh status, committed pointer and release metadata, see that the reader's columns exist, and ask which releases guests can read | Read filing rows or the pending slot, or change anything |
| `ar_dispatcher` | Nothing yet | Everything |

Some work has no safe database function yet: refresh run status, poison counts, recheck progress, the weekly meter, pruning, and claiming or acknowledging a notice. Until each has a narrow function that checks its own scope, the roles are refused. [A test](#scoped-operations-as-a-test-only) proposes such functions for all but the notices. Do not grant them table writes instead. The current refresh code writes status and poison counts directly, so it still has to connect as the owner.

Before a baseline is admitted, only the schema owner and `activist_radar_writer` can build, prune or roll back, and that flow is unchanged. The publisher cannot move `release_pointer` there, because no publication is reserved.

`ar_guest` needs the restore ID twice: the server passes `ACTIVIST_RESTORE_ID`, and the role has the same value in its `activist_radar.restore_id` setting. If the role setting is missing or different, every request for filings fails with an error. It never returns a release without filings. Release metadata does not depend on the role setting: `/api/health`, `/api/releases/current` and `/api/releases/by-id` check only the server's ID and still answer 200 for a release that guests may see. So a healthy `/api/health` does not prove that filings can be read.

Column grants keep the cache key, AI profile, provider and model of an extraction from guests. A grant on the whole table would override them, so the role setup first takes back every earlier grant. If someone widens access later, all guest reads of filings fail until that grant is removed. Metadata still answers, and pending and denied releases stay hidden.

## Run the proof

```sh
pnpm test:postgres
```

It needs Docker and the local image `postgres:17-alpine`, and takes up to a minute. The normal `pnpm test` skips it. If you ask for it and Docker or the image is missing, it fails.

It only runs on a local Docker daemon. If `DOCKER_HOST` or the Docker context is anything but a Unix socket, it stops before contacting it. A Unix socket that someone forwards to another machine looks local and is not detected.

The test starts its own container with a unique name, no network and no published port, and talks to it through `docker exec`. It cannot reach another database. The container is removed at the end, or after 15 minutes if the test was killed.

It uses a real session and a separate random password for each role, and covers:

- The migrations on their own, before any role is set up: on a new database, on the version before the permissions migration, and again after someone opens it to `PUBLIC`.
- The full list of grants. A new grant, or the right to pass one on, fails the test.
- A proposal for another environment, and a login that is disabled while it is in use.
- Direct reads and writes that each role must be refused.
- A publication and a rollback with a different role for each step, checked over HTTP on every guest route.
- A wrong or missing restore ID, denied releases, and a denial during a confirmation.
- A guest session that changes its own settings to reach a pending or denied release.
- Private columns, with wider grants made before and after the role setup.
- Tables, views and functions that the owner adds later.
- Competing lock holders, lock sessions that die before and after the commit is fenced, simultaneous proposals, and guests reading during a confirmation.
- The flow without a baseline.
- The site's two logins, from a copy of the live rules: every page and a whole refresh after each migration, with this version of the app and the one before protected publication. Then, with a baseline, what the reader may see and every way the writer might get past the protocol. It takes the older version from this repository's history, so it needs commit `dc275f1`.

## Rehearse the publication command

```sh
pnpm test:postgres:publication
```

It has the same needs and isolation as the proof above, takes about a minute, and the normal `pnpm test` skips it. It opens one port on this machine for the database and one for a stand-in for the two buckets, both on the loopback address only. It runs `pnpm publication` as its own process, from the site's database as it was on December 29, 2026: the three migrations with both logins checked after each, turning protection on, publishing, going back, withdrawing, a process that is killed halfway, the loss of the database, and two people at once. The refresh login gets exactly the rights [listed above](#let-the-refresh-prepare-a-release).

## Dispatching notices, in a test only

`ar_dispatcher` can do nothing yet. [`tests/restore/postgres-dispatch.sql`](../tests/restore/postgres-dispatch.sql) shows how it could claim and acknowledge a notice without reading or writing any table. It is a proposal: only the test below applies it, and nothing in `src/` calls it.

```sh
pnpm test:postgres:dispatch
```

This uses the same kind of throwaway container as `pnpm test:postgres`, with the same needs. Neither `pnpm test` nor `pnpm test:postgres` runs it.

| Routine | Does |
|---|---|
| `notice_claim(environment, restore_id, token)` | Hands out the notice of the release that guests read now, with a new token, for 30 seconds of database time. Passing the open token claims it again for another try. Otherwise it returns `off`, `busy`, `idle`, or `held` with a reason |
| `notice_acknowledge(token, receipt)` | Settles that notice if the claim is still open and the receipt matches it. Repeating the same call returns false and changes nothing |

- Both check again that guests can read this release now: the environment and restore ID, the approval of this confirmation, no denial, no freeze, and a last confirmed notice that names this release and the one before it. Each of them needs an approval with matching digests. After a rollback there must be none before it.
- Dispatch is off until the owner stores a cutover sequence. Nothing up to it is ever announced or recorded. If the owner moves it past an open claim, that claim can no longer be settled.
- A claim or receipt needs the delivery row of exactly that notice, still pending. If the row names another release, both fail.
- Older notices are never sent. The next claim records them as `superseded`, or as `withheld` if their release was denied.
- The routines belong to a role that cannot log in. It can read only the columns it needs and only confirmed notices, and it can write only the delivery state.

What it does not solve:

- The database cannot tell a real receipt from one that the dispatcher makes up. Signing, sending and the receiver are not part of it.
- A late receipt is refused, so that notice is sent again. The receiver must answer `duplicate`, as it does today. The accepted dispatcher in `src/notices/` still settles a late receipt.
- A claim holds up denials and confirmations until its transaction ends, so commit before sending. A denial after that commit cannot recall a notice that is being sent, only refuse its receipt.
- The first claim after a pause records every notice since the last one, and publication waits for it. That takes longer the more there are.
- The routines count attempts but do not limit them. A dispatcher that gives up blocks the next one until the claim ends.
- All dispatcher sessions share one login. Only the token tells them apart.
- The owner chooses the cutover sequence, and nothing checks it.
- A restored copy still has the old restore ID, so close its reads before a dispatcher can connect.
- Take `TEMPORARY` on the database from `PUBLIC` first, as the test does. The protocol functions that these routines call do not put temporary names last.

## Scoped operations, as a test only

**These routines are a proposal. No migration contains them and no role has them.** They exist only in [`tests/restore/postgres-operations.sql`](../tests/restore/postgres-operations.sql), in a schema of their own, `ar_operations`. The test applies that file to a copy of the closed database above, and checks that every login otherwise keeps exactly the rights listed there. Run it with:

```sh
pnpm test:postgres:operations
```

It has the same Docker requirements and isolation as the proof above, and the normal `pnpm test` skips it.

| Login | Routine | What it does |
|---|---|---|
| `ar_refresh` | `run_begin(job)` | Starts the one known job and returns its generation. An attempt that an earlier run left open becomes uncertain. |
| `ar_refresh` | `attempt_start(generation, target)` | Charges one attempt for a target in the approved inventory and returns a random receipt. |
| `ar_refresh` | `attempt_finish(receipt, sha256, permanent)` | Returns `completed` only for the approved bytes within 30 seconds, otherwise `failed` or `uncertain`. Updates the recheck progress. Only `permanent`, which is optional and allowed without bytes only, adds to the poison count. |
| `ar_refresh` | `run_succeed(generation)` | Reports a healthy run, if the database saw every target checked in this run (skipped filings become warnings), reads are open, the served release is the committed one and has been since the run began, and nothing is pending, frozen or denied. |
| `ar_refresh` | `run_fail(generation, stage, error)` | Reports a failed run. |
| `ar_cleanup` | `release_prune(release)` | Removes one listed release. Returns false if it was already removed. |

- **Ownership.** The routines belong to two roles without a login, which can touch only the tables their own routines need. Neither can change the notices, the pointers or any other control state. One helper belongs to the owner of the tables: it only locks the content of a release for cleanup, which has no right to change that content itself.
- **Name lookup.** Every routine looks up names in the system catalog first and in temporary objects last. No login except the owner may create temporary objects in the test database.
- **Locks.** The calling session must itself hold the refresh and the build lock. A run belongs to one session and one generation, so a job that lost its locks cannot continue after another one started. The generation comes from a sequence, whose current value only the session that drew it has, so a later session with the same process ID cannot take its place. A generation or receipt that was rolled back is never given out again.
- **Budget.** Each UTC week has two separate pools: 180 attempts and 540,000 ms for documents, and 20 attempts and 60,000 ms for indexes and retries. No charge borrows from the other pool. An attempt costs 30,000 ms before it starts and never less afterwards, also when its result is uncertain. Time past 30 seconds is added to its own pool, and to the other one once that is spent, so the week never exceeds 600,000 ms on record.
- **Pending publication.** From the proposal until it is settled, no run and no attempt starts, and an open attempt ends as uncertain. A run can still report that it failed. The other refresh routines wait for a proposal, confirmation, denial or freeze that is being committed, and check only then. If the wait was for a change of the committed or served pair, the protocol's own check may still see the old pair and refuse with a conflict. Nothing is recorded then, and the call can be repeated.
- **Served publication.** A run counts only for the publication that guests saw when it began. After a confirmation or rollback, also one that returns to the same release, its checks prove nothing, an open attempt ends as uncertain, and a new run has to start. A restore under a new ID does the same. A denial of the current release blocks success. A denial of another release, or a reopening under the same ID, changes neither the current publication nor the approved bytes, so the checks still count.
- **Poison.** A filing is skipped after refresh declared it a permanent failure in three runs. An outage or other bytes never count, but each try is charged, and the run is not healthy without the filing.
- **Time.** Only the database clock counts. No routine accepts a time, a cost or a refund. An attempt starts and ends at the time after its wait for the publication lock, so a result that waits past its 30 seconds is uncertain.
- **Restore.** After a restore under a new ID, the rest of that week counts as spent. Cleanup waits for the next confirmation or rejection.
- **Cleanup.** An operator lists a release with its exact content, and can put it on hold, for example until its backup is verified or an original document is resolved. The routine then refuses it while anything is pending, frozen or closed, if it is current, previous or denied, if the last run refers to it, or if it was never confirmed or rejected. It locks the publication control row, then the listing, then the manifest and the checkpoint, and only then compares the content, so a change that is being committed stops the removal. Its used ID, approval, reservations, notices and journal stay.

Before any of this could be used:

- At 30 seconds each, the time runs out after 18 documents and 2 other attempts a week. So an index and one retry use up the second pool. The recheck model, which is only on the branch in [corrections.md](corrections.md#the-engine-that-exists), lowers a charge to the time that was measured. This proof never does, so the limits of 180 and 20 are tested only with prepared rows.
- The database cannot stop a client that sends a request without asking, or that rolls its charge back. It only refuses to record a result for such an attempt. The refresh code must commit first and stop each request after 30 seconds.
- An attempt that runs over can still take more real time than the week had left. The record stops at the limit. If the session died, or its next `run_begin` was rolled back, nobody knows when its request ended, so only the 30 seconds count.
- `run_succeed` does not check that a guest login or server is set up to read the release.
- The database cannot check that a failure is permanent. Refresh decides that, and three wrong decisions skip a valid filing until an operator clears it.
- Cleanup does not know whether a backup or an original document is missing. Only an operator's hold protects such a release.
- Every routine except `run_fail` can lock the publication control row until it commits. An emergency denial waits that long, so commit at once.
- That lock also checks the whole reservation and notice history. Its cost grows with the history, so measure it on real data before using it for every attempt.
- If the control state contradicts itself, an attempt cannot be finished. It ends as uncertain with `run_fail`.
- Whoever has the approved bytes, or their digest, can complete a check without fetching them again.
- The locks in `src/db/lock.ts` sit in sessions of their own. The code would have to call these routines in the session that holds the locks. A session can check that it holds both, but not the order in which it took them.
- The protocol functions in the migrations use an empty `search_path`, which does not put temporary names last. Review that separately, and take the `TEMPORARY` right on the database from `PUBLIC`, before any login of this page goes live. The proof above does not cover it.
- The routines notice a restore by its new ID. A copy that still has the old ID looks current until its reads are closed.
- Redirects, waiting times between retries, pauses that SEC asks for, changed documents, and choosing what to check next stay in the recheck model.
- Cleanup removes database rows only, not stored objects or local files.

## Limits

- The test does not cover hosted Supabase: its own roles, its connection pooler, TLS, or bucket permissions.
- The writer and restorer are trusted. The database checks that a journal marker follows its own state, but only the application checks the signature.
- The publisher is trusted with the candidate's rows. At the commit, the database compares the manifest and checkpoint with the reservation, not every filing row, and keeps a digest of all rows as they are then. The confirmation approves only those rows, and every later restore, publication and rollback compares all of them with that approval. A denied release is not compared, so a new one can replace it even when it is damaged.
- The database roles do not cover the journal, the stored objects or the journal receipt. Keep the receipt where neither the database nor the journal can change it. It is what shows that a journal lost its last entries.
- The refresh, publisher, writer, restorer and monitor roles can see the metadata of a committed release before guests can.
- The last two migrations have not been applied to a live database, and the access migration has not been run there either.
- `20261229000000_schema_permissions.sql` closes what the others leave. Without it, a schema or table grant that someone made to `PUBLIC` stays. With both, any login could empty tables with `TRUNCATE`, which row security does not limit, and could read pending release IDs through `protected_releases`.
- That migration takes back only what the schema owner granted, and only from objects that exist when it runs. Default privileges stay as they are. A later migration that adds tables or functions, or replaces the views, must close them itself.
- Disabling a login does not end its open sessions. End them as well.
- Later objects stay closed only if the same owner creates them. Another owner needs the same default privileges.
- Running only the protocol migration again resets `protected_releases` to its owner's rights. Run the permissions migration after it.
- The view setting needs PostgreSQL 15 or later. With it, a role other than the owner that reads these views also needs access to the tables behind them.
- A guest login cannot store another restore ID for its role, but it can turn off its own reads with `row_security`.
- A guest session can present any restore ID. Someone with that login and an old ID could read an old copy of the database before its gate is closed, so close reads on a restored copy before anyone can connect.
- Any role that can connect can take the advisory locks. That can delay a refresh or publication, but cannot change data.
- If refresh finds that the current release was changed, it proposes nothing, but it may not deny or freeze. It then reports `permission denied` instead of the real cause, and guests keep reading that release until a writer step checks it. `src/db/publication.ts` must report the original error before this role goes live.
