# Release verification and rollback

`develop` is the integration branch. Run the local checks on the integrated release candidate before promoting it to `main`. Record the candidate commit SHA and retain the command output. Check Pages and Railway separately after each approved deployment.

## Local preflight

Use Node 22.14 or newer and the repository-pinned pnpm version. Run the following commands from the candidate checkout.

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
node scripts/verify-deployment.mjs
```

The verifier runs `pnpm build:web`, `pnpm start`, and `pnpm build:demo` in a temporary directory. HTTP checks use loopback, and builds and runtime checks use the committed sample fixtures. The verifier uses separate directories for the two bootstrap modes and removes its temporary files after the run.

- The server shell and assets load, including direct requests to `/campaigns`, `/clusters`, and `/overlap`.
- Bootstrap disabled leaves the release store empty. Liveness returns HTTP 200 and release readiness returns 503.
- Bootstrap enabled publishes a readable sample snapshot. Health, current release, ranked lists, and drill-downs agree on the release identity. Unknown API routes, invalid queries, and evicted release IDs return JSON errors with 404, 400, and 409 respectively.
- Restart on the same data directory preserves the release ID, build time, and pointer contents and modification time.
- The Pages artifact serves under `/activist-radar/`. The shell, relative assets, and sample JSON load, and the JSON includes targets for all three demo tour steps. The existing `tests/web/demo-mode.test.tsx` and `tests/demo/static-reader-parity.test.ts` cover client and in-browser API behavior offline.

Use a local Docker daemon to build and test the same image configuration used by Railway. The build can pull base images and dependencies. The smoke check uses the existing local image and fixture data.

```sh
docker build --platform linux/amd64 -t activist-radar:release-check .
node scripts/verify-deployment.mjs --image activist-radar:release-check
```

The image check uses a loopback-published runtime `PORT` and a fresh Docker volume mounted at `/data`. It checks the server and API, then starts a second container on the same volume and verifies the release and pointer survived. It removes the containers and volume and keeps the image available for inspection. Record any skipped image check explicitly.

## GitHub Pages

1. Before promotion, check that the repository's Pages publishing source is **GitHub Actions** and that the `github-pages` environment allows the intended release branch. The production workflow runs on `main` pushes and manual dispatch and uploads `dist/web` from `pnpm build:demo`. Confirm the expected URL and visibility before any settings change. [GitHub Pages publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
2. After the approved promotion, confirm the Pages workflow built and deployed the intended SHA. Open the URL returned by the deploy job. For the project site, check `/activist-radar/`, then directly open and reload `#/campaigns`, `#/clusters`, and `#/overlap` under that same path. The hash is part of the browser URL. The server only receives the project path.
3. Confirm the demo identifies its data as sample fixtures. Check the campaign, cluster, and overlap tour steps and a drill-down. In the browser network panel, verify that hashed assets and `demo-snapshot.json` return successfully from the project path and that API interactions work without a remote API service.
4. Record the workflow run URL, source SHA, deployment URL, and browser smoke results. A locally verified artifact is preflight evidence. Use the deploy job and browser smoke as hosted evidence.

## Railway

1. Verify the target project, environment, linked repository and branch, config file, and deployment trigger. `railway.json` uses the repository Dockerfile and `/api/health` with a 60-second startup timeout. Confirm the service listens on `0.0.0.0` using the platform's `PORT` and that any public domain targets that port. [Railway healthchecks](https://docs.railway.com/deployments/healthchecks)
2. Confirm the existing persistent volume and its mount and `ACTIVIST_DATA_DIR` both point to `/data`. Back up the volume before deploying to an environment with existing data. Record its identity and current release ID, `builtAt`, and provenance where available. Volume-backed services may have downtime on redeploy. [Railway volumes](https://docs.railway.com/volumes), [Railway healthchecks](https://docs.railway.com/deployments/healthchecks)
3. For a new sample service, the image default `ACTIVIST_BOOTSTRAP_SAMPLE=true` seeds a fresh volume on startup. For a service with real inputs or a published EDGAR snapshot, explicitly set `ACTIVIST_BOOTSTRAP_SAMPLE=false`. On a missing or unreadable pointer in an established environment, investigate and recover the existing release before proceeding. Keep live EDGAR inputs separate from sample fixtures and record the intended source mode.
4. After the approved deployment, confirm the deployment SHA and startup logs. On the authorized service URL, verify `/api/health` and `/api/releases/current` both return HTTP 200 with the expected nonempty release ID and `builtAt`. `ok: true` alone only confirms liveness. Confirm source mode and per-pillar coverage against the intended release once the provenance feature is present. For a sample service, expect `sample_fixtures`. Require explicit EDGAR provenance for an EDGAR release.
5. Load the home page and directly open and reload `/campaigns`, `/clusters`, and `/overlap`. Verify a direct `/api/overview` response pins to the expected release and a nonexistent `/api/` route returns JSON 404. For a newly bootstrapped staging service, verify a second deployment or restart against the same volume retains its release. For an existing volume, compare against the release identity collected before deployment and account for any independently approved refresh.
6. Record the Railway deployment ID, source SHA, service URL, volume mount, release ID, `builtAt`, provenance, and smoke results. Exclude environment-variable values that contain credentials or SEC contact information.

## Rollback

- **Pages.** Identify the last verified Pages source SHA from Actions. Prepare a revert of the offending changes through the release branch workflow and confirm that the resulting `main` SHA rebuilds and deploys successfully. Repeat the project-path, reload, and demo tour checks on the deployed URL. Preserve the previous and replacement workflow run URLs in the release record.
- **Railway application.** Pause any related refresh jobs and capture the current volume and release identity. Roll back to the last verified deployment if the image is still retained, or deploy the last verified source SHA through the approved release workflow. Railway's deployment rollback restores the prior image and custom variables. Check those settings against the intended volume and bootstrap mode before applying the rollback. Keep the volume attached and verify that the earlier code can read its current snapshot. [Railway deployment actions](https://docs.railway.com/deployments/deployment-actions)
- **Railway data.** Recover data separately if the volume or current pointer is bad. Stop writers and back up the current state before restoring the last known-good volume backup. Scope the restore to the correct project and environment, and account for data published after the backup. Keep the previous volume available for recovery. Verify the recovered release identity, provenance, and API responses before resuming writers. [Railway volume backups](https://docs.railway.com/volumes/backups)
