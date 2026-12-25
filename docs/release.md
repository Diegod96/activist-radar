# Release verification and rollback

`develop` is the integration branch. Run the local checks on the integrated release candidate before promoting it to `main`. Record the candidate commit SHA and retain the command output. Verify the live Vercel deployment after each approved promotion.

## Local preflight

Use Node 22 (22.14 or newer) and the repository-pinned pnpm version. Run the following commands from the candidate checkout.

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
pnpm build:web && pnpm build:demo
```

Do not rely on `node scripts/verify-deployment.mjs` yet. It stops at its first step because it still copies the removed `sql/` directory, and its restart check reads the retired `releases/current.json`. Until the script is repaired, none of the checks below run, so use the commands above and the live checks in the next section.

When repaired, the verifier runs `pnpm build:web`, `pnpm start`, and `pnpm build:demo` in a temporary directory. HTTP checks use loopback, and builds and runtime checks use the committed sample fixtures. The verifier uses separate directories for the two bootstrap modes and removes its temporary files after the run.

- The server shell and assets load, including direct requests to `/campaigns`, `/clusters`, and `/overlap`.
- Bootstrap disabled leaves the release store empty. Liveness returns HTTP 200 and release readiness returns 503.
- Bootstrap enabled publishes a readable sample snapshot. Health, current release, ranked lists, and drill-downs agree on the release identity. Unknown API routes, invalid queries, and evicted release IDs return JSON errors with 404, 400, and 409 respectively.
- Restart on the same data directory preserves the release ID, build time, and pointer contents and modification time.
- The offline static demo artifact serves its shell, relative assets, and sample JSON, and the JSON includes targets for all three demo tour steps. The existing `tests/web/demo-mode.test.tsx` and `tests/demo/static-reader-parity.test.ts` cover client and in-browser API behavior offline.

## Vercel and Supabase

1. Confirm `vercel.json` builds `dist/web` (`pnpm build:web`), routes `/api/*` to `api/index.ts`, rewrites SPA paths to `/index.html`, and schedules the daily `/api/health` keep-alive cron (`0 13 * * *`). Confirm the Vercel project uses Node `22.x` and sets `DATABASE_URL` to the least-privilege read-only Supabase Supavisor connection (`:6543`).
2. After promoting `develop` to `main`, confirm the Git-backed Vercel production deployment reaches `READY` for the intended SHA.
3. On the live URL, verify `/api/health` and `/api/releases/current` both return HTTP 200 with the expected nonempty `releaseId`, `builtAt`, `sourceMode`, and per-pillar coverage. `ok: true` alone only confirms liveness.
4. Load the home page and directly open and reload `/campaigns`, `/clusters`, and `/overlap`. Verify a direct `/api/overview` response pins to the expected release, a nonexistent `/api/` route returns JSON 404, and `/og-image.png` returns `image/png`.
5. Record the Vercel deployment ID, source SHA, live URL, `releaseId`, `builtAt`, provenance, and smoke results. Exclude environment-variable values that contain credentials or SEC contact information.

## Rollback

- **Vercel deployment.** Promote the last verified production deployment in the Vercel dashboard (or revert the offending PR on `develop` and promote to `main`), then re-verify `/api/health` and direct SPA routes.
- **Supabase / Postgres data.** Apply schema changes via `supabase/migrations/`. For local/offline runs, PGlite stores state under `<data-dir>/releases/pglite` with no external service required. For hosted Supabase deployments, set `DATABASE_URL` (Supavisor transaction pooler `:6543`) for reads and `DIRECT_URL` (direct connection or session pooler `:5432`) for builds, refreshes, and rollback. To restore the prior snapshot, follow [the rollback steps](operations.md#restore-the-retained-prior-snapshot).
