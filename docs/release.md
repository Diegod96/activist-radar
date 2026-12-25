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
3. On the live URL, verify `/api/health` and `/api/releases/current` both return HTTP 200 with the expected nonempty `releaseId`, `builtAt`, `sourceMode`, and per-pillar coverage. `ok: true` alone only confirms liveness.
4. Load the home page and directly open and reload `/campaigns`, `/clusters`, and `/overlap`. Verify a direct `/api/overview` response pins to the expected release, a nonexistent `/api/` route returns JSON 404, and `/og-image.png` returns `image/png`.
5. Record the Vercel deployment ID, source SHA, live URL, `releaseId`, `builtAt`, provenance, and smoke results. Exclude environment-variable values that contain credentials or SEC contact information.

## Rollback

- **Vercel deployment.** Promote the last verified production deployment in the Vercel dashboard (or revert the offending PR on `develop` and promote to `main`), then re-verify `/api/health` and direct SPA routes.
- **Supabase / Postgres data.** Apply schema changes via `supabase/migrations/`. For local/offline runs, PGlite stores state under `<data-dir>/releases/pglite` with no external service required. For hosted Supabase deployments, set `DATABASE_URL` (Supavisor transaction pooler `:6543`) for reads and `DIRECT_URL` (direct connection or session pooler `:5432`) for builds, refreshes, and rollback. To restore the prior snapshot, follow [the rollback steps](operations.md#restore-the-retained-prior-snapshot).
