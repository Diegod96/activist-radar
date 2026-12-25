/** Each read must stay one SQL statement: production pays a full network round trip for every extra one. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { releasesDirFor } from '../../src/db/builder.ts';
import type { SqlExecutor } from '../../src/db/pg-client.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';

const statements = vi.hoisted(() => [] as string[]);

vi.mock('../../src/db/pg-client.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../src/db/pg-client.ts')>();
  const counted = (conn: SqlExecutor): SqlExecutor => ({
    query: (sql, params) => (statements.push(sql), conn.query(sql, params)),
    exec: (sql) => (statements.push(sql), conn.exec(sql)),
  });
  return {
    ...actual,
    openDatabase: async (options: Parameters<typeof actual.openDatabase>[0]) => {
      const db = await actual.openDatabase(options);
      return {
        ...db,
        withConnection: <T>(run: (conn: SqlExecutor) => Promise<T>) => db.withConnection((conn) => run(counted(conn))),
        withReadTransaction: <T>(run: (conn: SqlExecutor) => Promise<T>) => {
          statements.push('BEGIN', 'COMMIT');
          return db.withReadTransaction((conn) => run(counted(conn)));
        },
      };
    },
  };
});

let dataDir: string;
let manager: SnapshotManager;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ar-snapshot-reads-'));
  await buildSampleDemoRelease(dataDir);
  manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir) });
  await manager.start();
}, 120_000);

afterAll(async () => {
  await manager?.close();
  await rm(dataDir, { recursive: true, force: true });
});

it('answers every read with one statement', async () => {
  const once = async <T>(read: () => Promise<T>): Promise<NonNullable<T>> => {
    statements.length = 0;
    const result = await read();
    expect(statements).toHaveLength(1);
    expect(result).not.toBeNull();
    return result!;
  };

  /** The manifest can be hundreds of kilobytes, so only the release and health routes may fetch it. */
  const dataRead = async <T>(read: () => Promise<T>): Promise<NonNullable<T>> => {
    const result = await once(read);
    expect(statements[0]).not.toContain('manifest_json');
    return result;
  };

  const { releaseId } = await once(() => manager.getCurrentInfo());
  await once(() => manager.getReleaseInfo(releaseId));
  await dataRead(async () => (await manager.refresh(), true));
  await dataRead(() => manager.getOverview({ q: 'a', pillar: '13d', status: 'verified' }));
  const campaign = (await dataRead(() => manager.getCampaigns({ releaseId }))).data.campaigns[0]!;
  await dataRead(() => manager.getCampaignDetail(campaign.campaignKey));
  const cluster = (await dataRead(() => manager.getClusters())).data.clusters[0]!;
  await dataRead(() => manager.getClusterDetail(cluster.clusterId));
  const edge = (await dataRead(() => manager.getOverlap())).data.edges[0]!;
  const issuer = edge.sharedHoldings[0]!.issuerCik!;
  expect((await dataRead(() => manager.getOverlap({ q: edge.managerAName, issuer }))).data.edges.length).toBeGreaterThan(0);
  await dataRead(() => manager.getOverlapEdgeDetail(edge.edgeId));
  await dataRead(() => manager.getManagerHoldings(edge.managerACik));
  await dataRead(() => manager.getTickerPivot(issuer));
});
