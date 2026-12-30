# Release verification and rollback

`develop` is the integration branch. Run the local checks on the integrated release candidate before promoting it to `main`. Record the candidate commit SHA and retain the command output. Verify the live Vercel deployment after each approved promotion.

## Local preflight

Use Node 22 (22.14 or newer) and the repository-pinned pnpm version. Run the following commands from the candidate checkout.

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
pnpm build:web && pnpm build:demo
```

These commands, plus the live checks in the next section, cover the following.

- **Page shell and assets.** `pnpm build:web` proves the bundle builds. Live step 4 loads the pages.
- **Sample bootstrap.** `tests/server/bootstrap.test.ts` covers it switched off and on. `tests/server/app.test.ts` covers health returning 200 and the current release returning 503 when nothing is published.
- **API error codes.** `tests/server/app.test.ts` covers invalid queries (400) and evicted releases (409). Live step 4 covers unknown routes (404).
- **Restart.** `tests/server/bootstrap.test.ts` checks that a second bootstrap leaves the release and its pointer unchanged. `tests/db/publication.e2e.test.ts` checks that a new reader finds the same releases.
- **Static demo.** `tests/demo/static-reader-parity.test.ts` compares its API responses with the database reader, and `tests/web/demo-mode.test.tsx` opens all three tour stops. To check the built demo, run `pnpm preview:demo` and open `http://127.0.0.1:4173/`.

No automated test starts the server with `pnpm start` or loads the built pages.

## Vercel and Supabase

1. Confirm `vercel.json` builds `dist/web` (`pnpm build:web`), routes `/api/*` to `api/index.ts`, rewrites SPA paths to `/index.html`, and schedules the daily `/api/health` keep-alive cron (`0 13 * * *`). Confirm the Vercel project uses Node `22.x` and sets `DATABASE_URL` to the least-privilege read-only Supabase Supavisor connection (`:6543`).
2. After promoting `develop` to `main`, confirm the Git-backed Vercel production deployment reaches `READY` for the intended SHA.
3. On the live URL, verify `/api/health` and `/api/releases/current` both return HTTP 200 with the expected nonempty `releaseId`, `builtAt`, `sourceMode`, and per-pillar coverage. `ok: true` alone only confirms liveness. Once protection is on, only `/api/releases/current` fails when `ACTIVIST_RESTORE_ID` is wrong.
4. Load the home page and directly open and reload `/campaigns`, `/clusters`, and `/overlap`. Verify a direct `/api/overview` response pins to the expected release, a nonexistent `/api/` route returns JSON 404, and `/og-image.png` returns `image/png`.
5. Record the Vercel deployment ID, source SHA, live URL, `releaseId`, `builtAt`, provenance, and smoke results. Exclude environment-variable values that contain credentials or SEC contact information.

### Database migrations

Apply these three in order, as the owner of the tables (`postgres` on Supabase), one at a time. [permissions.md](permissions.md#the-sites-two-logins) explains the two roles.

1. `20261224000000_site_access.sql`. It changes nothing in the live database. If it stops and names another login, that login reads the site today: move it to `activist_radar_reader` first.
2. `20261228000000_publication_protocol.sql`
3. `20261229000000_schema_permissions.sql`

The last two stop before changing anything if one of the roles is missing. After each file, check it as the real logins, with nothing granted by hand:

- As `activist_radar_reader`, the login in the site's `DATABASE_URL`: `/api/releases/current`, `/api/overview` and each page still answer with the same `releaseId`.
- As `activist_radar_writer`, the login in the refresh job's `DIRECT_URL`: `pnpm exec tsx src/cli/refresh-operations.ts check` still reports `healthy`, and the next refresh succeeds.

The app version that is live now keeps working after each file, so the files can go first and the new version after them. That ends when [protection is turned on](publication.md#turn-on-protection): from then on only the new version can read or publish.

**A new column must stay empty for existing releases**, if it is on `releases` or on a table that is deleted with it: nullable, without a default, and not filled in later. An approval covers every filled column, so anything else withdraws the live release for good at the next publication, although guests still read the right data. Run `pnpm publication show-state` after every migration, and do not publish while it says `release-damaged`.

## Rollback

- **Vercel deployment.** Promote the last verified production deployment in the Vercel dashboard (or revert the offending PR on `develop` and promote to `main`), then re-verify `/api/health` and direct SPA routes.
- **Supabase / Postgres data.** Apply schema changes via `supabase/migrations/`. For local/offline runs, PGlite stores state under `<data-dir>/releases/pglite` with no external service required. For hosted Supabase deployments, set `DATABASE_URL` (Supavisor transaction pooler `:6543`) for reads and `DIRECT_URL` (direct connection or session pooler `:5432`) for builds, refreshes, and rollback. To go back to the release before, withdraw one, or restore the database once protection is on, follow [publication.md](publication.md). While it is off, follow [the rollback steps](operations.md#restore-the-retained-prior-snapshot).
