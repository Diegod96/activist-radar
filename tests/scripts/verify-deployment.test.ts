import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error The deployment verifier is a directly runnable JavaScript CLI.
import { checkDemoOverlapTour, checkImage, waitForHealth } from '../../scripts/verify-deployment.mjs';

it('runs CLI validation even when invoked through a symlink', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ar-verifier-link-'));
  try {
    const entry = join(dir, 'verify.mjs');
    await symlink(fileURLToPath(new URL('../../scripts/verify-deployment.mjs', import.meta.url)), entry);
    const result = spawnSync(process.execPath, [entry, '--unknown-option'], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[verify-deployment]');
    expect(result.stderr).toContain('--unknown-option');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

describe('deployment health probe', () => {
  it('rejects a redirect without sending a request to the target origin', async () => {
    const servers: Server[] = [];
    const listen = async (handler: RequestListener) => {
      const server = createServer(handler).listen(0, '127.0.0.1');
      servers.push(server);
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address');
      return new URL(`http://127.0.0.1:${address.port}/`);
    };

    try {
      let targetRequests = 0;
      const target = await listen((_req, res) => {
        targetRequests++;
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
      let healthRequests = 0;
      const origin = await listen((req, res) => {
        if (req.url === '/api/health') {
          healthRequests++;
          res.writeHead(302, { location: target.href }).end();
        } else {
          res.writeHead(404).end();
        }
      });

      await expect(waitForHealth(origin)).rejects.toThrow('/api/health returned HTTP 302');
      expect(healthRequests).toBe(1);
      expect(targetRequests).toBe(0);
    } finally {
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  });
});

describe('Pages overlap tour verification', () => {
  const quarter = '2026Q3';
  const edgeId = `${quarter}:0000000001:0000000002`;
  const edge = { edgeId, quarterLabel: quarter };
  const defaultKey = `${quarter}|0`;
  const detailKey = `${edgeId}|0`;

  function snapshot() {
    return {
      tour: { overlap: { quarter, edgeId } },
      overlapByVariant: { [defaultKey]: { quarter, commonStockOnly: false, edges: [edge] } },
      overlapEdgeDetails: { [detailKey]: { edge } },
    };
  }

  it('accepts the default variant and the matching detail', () => {
    expect(() => checkDemoOverlapTour(snapshot())).not.toThrow();
  });

  it.each(['2026Q2|0', '2026Q3|1'])('rejects an edge only present in variant %s', (key) => {
    const payload = snapshot();
    const overlapByVariant = { [key]: payload.overlapByVariant[defaultKey] };
    expect(() => checkDemoOverlapTour({ ...payload, overlapByVariant })).toThrow('is missing from the default 2026Q3 variant');
  });

  it('rejects a missing default detail even if the common-stock detail exists', () => {
    const payload = snapshot();
    const overlapEdgeDetails = { [`${edgeId}|1`]: payload.overlapEdgeDetails[detailKey] };
    expect(() => checkDemoOverlapTour({ ...payload, overlapEdgeDetails })).toThrow('is missing or mismatched for 2026Q3');
  });

  it('rejects a detail with the right key but the wrong quarter', () => {
    const payload = snapshot();
    payload.overlapEdgeDetails[detailKey] = { edge: { ...edge, quarterLabel: '2026Q2' } };
    expect(() => checkDemoOverlapTour(payload)).toThrow('is missing or mismatched for 2026Q3');
  });
});

describe('Docker verification cleanup', () => {
  const ownerContainerId = 'owned-container';
  const foreignContainerId = 'foreign-container';
  const foreignLabel = 'unrelated';

  afterEach(() => vi.unstubAllEnvs());

  function fakeDocker({ failOn, partial = false, foreign = false, failCleanup = false }: {
    failOn: 'volume' | 'container';
    partial?: boolean;
    foreign?: boolean;
    failCleanup?: boolean;
  }) {
    vi.stubEnv('DOCKER_CONTEXT', 'verification-test');
    const timeout = Object.assign(new Error('Mock Docker CLI timed out'), { code: 'ETIMEDOUT' });
    const volumes = new Map<string, string>([['unrelated-volume', foreignLabel]]);
    const containers = new Map<string, string>([[foreignContainerId, foreignLabel]]);
    const removals: string[] = [];
    const result = (stdout = '') => ({ stdout, stderr: '' });
    const valueAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;

    const execute = vi.fn(async (args: string[]) => {
      const [resource, action] = args;
      if (resource === 'context' && action === 'inspect') return result('unix:///mock/docker.sock');
      if (resource === 'image' && action === 'inspect') return result();
      if (resource === 'volume' && action === 'create') {
        const name = args.at(-1)!;
        if (failOn === 'container' || partial || foreign) {
          volumes.set(name, foreign && failOn === 'volume' ? foreignLabel : valueAfter(args, '--label'));
        }
        if (failOn === 'volume' && !foreign) throw timeout;
        return result(name);
      }
      if (resource === 'create') {
        if (partial) containers.set(ownerContainerId, valueAfter(args, '--label'));
        throw timeout;
      }
      if (action === 'ls' && (resource === 'volume' || resource === 'container')) {
        const resources = resource === 'volume' ? volumes : containers;
        const label = valueAfter(args, '--filter');
        return result([...resources].filter(([, ownedBy]) => label === `label=${ownedBy}`).map(([id]) => id).join('\n'));
      }
      if (action === 'rm' && (resource === 'volume' || resource === 'container')) {
        removals.push(resource);
        if (failCleanup) throw new Error(`${resource} remove unavailable`);
        const resources = resource === 'volume' ? volumes : containers;
        for (const id of args.slice(resource === 'volume' ? 2 : 3)) resources.delete(id);
        return result();
      }
      throw new Error(`Unexpected Docker invocation: ${args.join(' ')}`);
    });
    return { execute, timeout, removals, volumes, containers };
  }

  it.each([
    { failOn: 'volume' as const, expected: ['volume'] },
    { failOn: 'container' as const, expected: ['container', 'volume'] },
  ])('cleans up after the daemon creates a $failOn and the CLI times out', async ({ failOn, expected }) => {
    const { execute, timeout, removals, volumes, containers } = fakeDocker({ failOn, partial: true });
    await expect(checkImage('test-image', execute)).rejects.toBe(timeout);
    expect(removals).toEqual(expected);
    expect([...containers.keys()]).toEqual([foreignContainerId]);
    expect([...volumes.keys()]).toEqual(['unrelated-volume']);
  });

  it('safely skips a missing container and removes the volume', async () => {
    const { execute, timeout, removals, volumes } = fakeDocker({ failOn: 'container' });
    await expect(checkImage('test-image', execute)).rejects.toBe(timeout);
    expect(removals).toEqual(['volume']);
    expect([...volumes.keys()]).toEqual(['unrelated-volume']);
  });

  it('safely skips a missing volume', async () => {
    const { execute, timeout, removals } = fakeDocker({ failOn: 'volume' });
    await expect(checkImage('test-image', execute)).rejects.toBe(timeout);
    expect(removals).toEqual([]);
  });

  it('treats a volume that disappears during cleanup as already removed', async () => {
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { execute, timeout, volumes } = fakeDocker({ failOn: 'volume', partial: true });
    const invoke = execute.getMockImplementation()!;
    execute.mockImplementation(async (args) => {
      if (args[0] === 'volume' && args[1] === 'rm') {
        volumes.delete(args[2]!);
        throw Object.assign(new Error('Volume gone'), { stderr: `Error response from daemon: get ${args[2]}: no such volume\n` });
      }
      return invoke(args);
    });
    await expect(checkImage('test-image', execute)).rejects.toBe(timeout);
    expect([...volumes.keys()]).toEqual(['unrelated-volume']);
    expect(diagnostics).not.toHaveBeenCalled();
  });

  it('avoids mounting or deleting a foreign volume with the generated name', async () => {
    const { execute, removals, volumes } = fakeDocker({ failOn: 'volume', foreign: true });
    await expect(checkImage('test-image', execute)).rejects.toThrow('is not owned by this check');
    expect(execute.mock.calls.some(([args]) => args[0] === 'create')).toBe(false);
    expect(removals).toEqual([]);
    expect([...volumes.values()]).toEqual([foreignLabel, foreignLabel]);
  });

  it('attempts both cleanups and reports failures without masking the timeout', async () => {
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { execute, timeout, removals } = fakeDocker({ failOn: 'container', partial: true, failCleanup: true });
    await expect(checkImage('test-image', execute)).rejects.toBe(timeout);
    expect(removals).toEqual(['container', 'volume']);
    expect(diagnostics).toHaveBeenCalledWith(expect.stringContaining('Docker container cleanup failed: container remove unavailable'));
    expect(diagnostics).toHaveBeenCalledWith(expect.stringContaining('Docker volume cleanup failed: volume remove unavailable'));
  });
});
