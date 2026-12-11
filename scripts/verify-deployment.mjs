import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';

const repo = fileURLToPath(new URL('..', import.meta.url));
const host = '127.0.0.1';
const pagesPath = '/activist-radar/';
const signal = new AbortController();
const run = promisify(execFile);
const localEnv = Object.fromEntries(
  ['PATH', 'HOME', 'TMPDIR', 'PNPM_HOME', 'COREPACK_HOME']
    .filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]),
);

async function request(url, status, contentType) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal.signal, AbortSignal.timeout(5_000)]),
  });
  assert.equal(response.status, status, `${url} must return HTTP ${status}`);
  assert.match(response.headers.get('content-type') ?? '', contentType, `${url} content type`);
  return response;
}

async function json(base, path, status = 200) {
  return (await request(new URL(path, base), status, /^application\/json\b/i)).json();
}

async function checkShell(url) {
  const html = await (await request(url, 200, /^text\/html\b/i)).text();
  assert.match(html, /<title>ActivistRadar<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);
  return html;
}

async function checkAssets(html, base) {
  const js = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((match) => match[1]);
  js.push(...[...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((match) => match[1]));
  const css = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((match) => match[1]);
  for (const [assets, type] of [[js, /javascript/i], [css, /^text\/css\b/i]]) {
    assert(assets.length, `No ${type} assets in ${base}`);
    for (const asset of assets) {
      const url = new URL(asset, base);
      assert.equal(url.origin, base.origin, `Asset must be hosted on the same origin: ${asset}`);
      assert(url.pathname.startsWith(`${base.pathname}assets/`), `Asset escapes site path: ${asset}`);
      const response = await request(url, 200, type);
      assert((await response.arrayBuffer()).byteLength > 0, `Empty asset: ${asset}`);
    }
  }
}

export async function waitForHealth(base, isRunning = async () => true) {
  const { deploy: { healthcheckTimeout } } = JSON.parse(readFileSync(join(repo, 'railway.json'), 'utf8'));
  const deadline = Date.now() + healthcheckTimeout * 1_000;
  while (Date.now() < deadline && await isRunning()) {
    const response = await fetch(new URL('/api/health', base), {
      redirect: 'manual',
      signal: AbortSignal.any([signal.signal, AbortSignal.timeout(1_000)]),
    }).catch((error) => {
      if (signal.signal.aborted) throw error;
    });
    if (response) {
      await response.body?.cancel();
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`/api/health returned HTTP ${response.status}; expected a direct response at ${base}`);
      }
      if (response.ok && response.headers.get('content-type')?.startsWith('application/json')) return;
    }
    await delay(200, undefined, { signal: signal.signal });
  }
  throw new Error(`Server exited or /api/health did not respond within ${healthcheckTimeout}s at ${base}`);
}

async function checkServer(base) {
  const html = await checkShell(base);
  await checkAssets(html, base);
  for (const path of ['/campaigns', '/clusters?window=14d', '/overlap']) {
    assert.equal(await checkShell(new URL(path, base)), html, `${path} must serve the SPA shell`);
  }
  assert.equal((await json(base, '/api/__deployment_check_missing', 404)).error, 'not_found');
  assert.equal((await json(base, '/api/overview?pillar=unknown', 400)).error, 'invalid_query');

  const health = await json(base, '/api/health');
  const current = await json(base, '/api/releases/current');
  assert.equal(health.ok, true);
  assert(current.releaseId, 'Snapshot must be ready as well as healthy');
  assert(Number.isFinite(Date.parse(current.builtAt)), 'Invalid release builtAt');
  const identity = { releaseId: current.releaseId, builtAt: current.builtAt };
  assert.deepEqual({ releaseId: health.releaseId, builtAt: health.builtAt }, identity);
  assert.equal(current.manifest.releaseId, identity.releaseId);
  if ('sourceMode' in current.manifest) assert.equal(current.manifest.sourceMode, 'sample_fixtures');

  const pinned = async (path) => {
    const endpoint = `/api/${path}?releaseId=${encodeURIComponent(identity.releaseId)}`;
    const { releaseId, builtAt, data } = await json(base, endpoint);
    assert.deepEqual({ releaseId, builtAt }, identity, `${endpoint} release identity`);
    return data;
  };
  assert((await pinned('overview')).items.length > 0, 'Overview must contain fixture data');
  for (const [path, list, detailPath, detail, key] of [
    ['campaigns', 'campaigns', 'campaigns', 'campaign', 'campaignKey'],
    ['clusters', 'clusters', 'clusters', 'cluster', 'clusterId'],
    ['overlap', 'edges', 'overlap/edges', 'edge', 'edgeId'],
  ]) {
    const id = (await pinned(path))[list][0]?.[key];
    assert(id, `/api/${path} must contain fixture data`);
    const body = await pinned(`${detailPath}/${encodeURIComponent(id)}`);
    assert.equal(body[detail][key], id, `${path} drill-down identity`);
  }
  assert.equal((await json(base, '/api/overview?releaseId=deployment-check-missing', 409)).error, 'release_evicted');
  return identity;
}

// The pointer's mtime exposes a rewrite even when a seed uses the same release ID.
function pointerState(file) {
  return { contents: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs };
}

async function checkRestart(withServer, readPointer) {
  const before = await withServer(async (base) => ({ identity: await checkServer(base), pointer: await readPointer() }));
  const after = await withServer(async (base) => ({ identity: await checkServer(base), pointer: await readPointer() }));
  assert.deepEqual(after, before, 'Restart changed the published snapshot or rewrote the release pointer');
  console.log(`  Bootstrap and restart passed (${after.identity.releaseId}, pointer preserved)`);
}

export function checkDemoOverlapTour(snapshot) {
  const { quarter, edgeId } = snapshot.tour.overlap;
  // The demo contract uses |0 for the default variant without the common-stock filter.
  const variant = snapshot.overlapByVariant[`${quarter}|0`];
  assert(variant?.quarter === quarter && variant.commonStockOnly === false &&
    variant.edges.some((edge) => edge.edgeId === edgeId && edge.quarterLabel === quarter),
    `Demo overlap target ${edgeId} is missing from the default ${quarter} variant`);
  const detail = snapshot.overlapEdgeDetails[`${edgeId}|0`]?.edge;
  assert(detail?.edgeId === edgeId && detail.quarterLabel === quarter,
    `Demo overlap detail for ${edgeId} is missing or mismatched for ${quarter}`);
}

async function checkPages(cwd) {
  await run('pnpm', ['build:demo'], { cwd, env: localEnv, signal: signal.signal });
  const root = join(cwd, 'dist/web');
  const app = new Hono();
  app.use(`${pagesPath}*`, serveStatic({ root, rewriteRequestPath: (path) => path.slice(pagesPath.length) }));
  const server = serve({ fetch: app.fetch, hostname: host, port: 0 });
  try {
    if (!server.listening) await once(server, 'listening');
    const base = new URL(`http://${host}:${server.address().port}${pagesPath}`);
    const html = await checkShell(base);
    await checkAssets(html, base);
    await request(new URL('campaigns', base), 404, /^text\/plain\b/i);

    const snapshot = await json(base, 'demo-snapshot.json');
    assert.equal(snapshot.sourceMode, 'sample_fixtures');
    assert(snapshot.overview.items.length > 0, 'Demo snapshot contains no overview items');
    assert(snapshot.campaignDetails[snapshot.tour.campaign.campaignKey], 'Demo campaign target is missing');
    assert(snapshot.clusterDetails[snapshot.tour.cluster.clusterId], 'Demo cluster target is missing');
    checkDemoOverlapTour(snapshot);
    console.log(`  Pages project-path artifact, assets, and snapshot passed (${snapshot.releaseId})`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function checkLocal(cwd) {
  // Run the package's normal commands in a scratch checkout without .env, local data, or dist/.
  for (const path of ['package.json', 'index.html', 'vite.config.ts', 'tsconfig.json',
    'tsconfig.web.json', 'tsconfig.node.json', 'src', 'config', 'sql', 'tests/fixtures']) {
    await cp(join(repo, path), join(cwd, path), { recursive: true });
  }
  await symlink(join(repo, 'node_modules'), join(cwd, 'node_modules'), 'dir');
  const dataDir = join(cwd, 'volume');
  await mkdir(dataDir);
  await run('pnpm', ['build:web'], { cwd, env: localEnv, signal: signal.signal });
  assert(!(await readdir(join(cwd, 'dist/web'))).includes('demo-snapshot.json'), 'Server build contains the demo data');

  const withServer = async (check, bootstrap = true, targetDir = dataDir) => {
    const socket = createServer().listen(0, host);
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise((resolve) => socket.close(resolve));
    const child = spawn('pnpm', ['start'], {
      cwd,
      env: { ...localEnv, NODE_ENV: 'production', HOST: host, PORT: String(port),
        ACTIVIST_DATA_DIR: targetDir, ACTIVIST_BOOTSTRAP_SAMPLE: String(bootstrap) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => { logs = (logs + chunk).slice(-8_000); });
    }
    const exited = once(child, 'exit');
    // Observe spawn failures even if they happen while waiting for health.
    void exited.catch(() => {});
    try {
      const base = new URL(`http://${host}:${port}/`);
      await Promise.race([waitForHealth(base, async () => child.exitCode === null && child.signalCode === null),
        exited.then(([code, killSignal]) => { throw new Error(`pnpm start exited (${code ?? killSignal})`); })]);
      return await check(base);
    } catch (error) {
      if (logs) console.error(logs);
      throw error;
    } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid, 'SIGTERM');
        const timeout = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
        }, 6_000);
        try { await exited; } finally { clearTimeout(timeout); }
      }
    }
  };

  const optOutDir = join(cwd, 'bootstrap-disabled');
  await mkdir(optOutDir);
  await withServer(async (base) => {
    const { ok, releaseId, builtAt } = await json(base, '/api/health');
    assert.deepEqual({ ok, releaseId, builtAt }, { ok: true, releaseId: null, builtAt: null });
    assert.equal((await json(base, '/api/releases/current', 503)).error, 'no_release_published');
  }, false, optOutDir);
  assert.deepEqual(await readdir(join(optOutDir, 'releases')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }), [], 'Opt-out created a release');
  console.log('  Server liveness and missing-snapshot behavior passed with bootstrap disabled');
  await checkRestart(withServer, () => pointerState(join(dataDir, 'releases/current.json')));
  await checkPages(cwd);
}

async function withDockerCleanup(resource, work, cleanup) {
  let workFailed = false;
  try {
    return await work();
  } catch (error) {
    workFailed = true;
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      const message = `Docker ${resource} cleanup failed: ${error.message}`;
      if (!workFailed) throw new Error(message, { cause: error });
      console.error(`[verify-deployment] ${message}`);
    }
  }
}

export async function checkImage(image, executeDocker = (args, timeout = 30_000) =>
  run('docker', args, { cwd: repo, timeout })) {
  const docker = async (...args) => (await executeDocker(args)).stdout.trim();
  const configuredHost = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST;
  const endpoint = configuredHost || await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
  assert(endpoint.startsWith('unix://'), 'Use a local Docker context for the image check');
  await docker('image', 'inspect', '--', image);
  const owner = randomUUID();
  const name = `activist-radar-verify-${owner}`;
  const label = `com.activist-radar.release-verification=${owner}`;
  const ownsVolume = async () => (await docker('volume', 'ls', '--filter', `label=${label}`, '--format', '{{.Name}}'))
    .split('\n').includes(name);
  const port = '3002'; // Exercise the PORT override Railway supplies at runtime.
  // A Docker CLI error can arrive after the daemon has created a resource. Discover
  // it by the run's ownership label during cleanup, even without a returned ID.
  await withDockerCleanup('volume', async () => {
    await docker('volume', 'create', '--label', label, name);
    assert(await ownsVolume(), `Docker volume ${name} is not owned by this check`);
    const withServer = (check) => withDockerCleanup('container', async () => {
      signal.signal.throwIfAborted();
      await docker('create', '--pull=never', '--name', name, '--publish', `${host}::${port}`,
        '--label', label, '--env', `PORT=${port}`, '--mount', `type=volume,source=${name},target=/data,volume-nocopy`, '--', image);
      try {
        await docker('start', name);
        const address = await docker('port', name, `${port}/tcp`);
        const base = new URL(`http://${address}/`);
        await waitForHealth(base, async () => (await docker('inspect', '--format', '{{.State.Running}}', name)) === 'true');
        return await check(base);
      } catch (error) {
        const logs = await executeDocker(['logs', '--tail', '100', name], 5_000)
          .catch(() => ({ stdout: '', stderr: 'Unable to read container logs' }));
        console.error(`${logs.stdout}${logs.stderr}`);
        throw error;
      }
    }, async () => {
      const ids = (await docker('container', 'ls', '--all', '--no-trunc', '--filter', `label=${label}`, '--format', '{{.ID}}'))
        .split('\n').filter(Boolean);
      if (ids.length > 0) await docker('container', 'rm', '--force', ...ids);
    });
    await checkRestart(withServer, async () => JSON.parse(await docker('exec', name, 'node', '--input-type=module', '-e',
      `import {readFileSync,statSync} from 'node:fs'; console.log(JSON.stringify((${pointerState})('/data/releases/current.json')));`)));
  }, async () => {
    if (!(await ownsVolume())) return;
    await docker('volume', 'rm', name).catch((error) => {
      if (!(error.stderr ?? '').trim().endsWith(': no such volume')) throw error;
    });
  });
  console.log(`  Docker image ${image} passed on a fresh volume and a replacement container`);
}

async function main() {
  const { values } = parseArgs({ options: { image: { type: 'string' } } });
  if (values.image !== undefined) return checkImage(values.image);
  const cwd = await mkdtemp(join(tmpdir(), 'ar-deploy-verify-'));
  try { await checkLocal(cwd); } finally { await rm(cwd, { recursive: true, force: true }); }
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.once('SIGINT', () => signal.abort());
  process.once('SIGTERM', () => signal.abort());
  try {
    await main();
  } catch (error) {
    console.error('[verify-deployment]', error.message);
    process.exitCode = 1;
  }
}
