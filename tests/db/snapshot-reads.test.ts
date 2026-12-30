/** Each read must stay one SQL statement: production pays a full network round trip for every extra one. */
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SqlExecutor } from '../../src/db/pg-client.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createWorld, RESTORE_ID, WORLD_TIMEOUT_MS } from '../restore/world.ts';

const statements = vi.hoisted(() => [] as { sql: string; params?: unknown[] }[]);

vi.mock('../../src/db/pg-client.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../src/db/pg-client.ts')>();
  const counted = (conn: SqlExecutor): SqlExecutor => ({
    query: (sql, params) => (statements.push({ sql, params }), conn.query(sql, params)),
    exec: (sql) => (statements.push({ sql }), conn.exec(sql)),
  });
  return {
    ...actual,
    openDatabase: async (options: Parameters<typeof actual.openDatabase>[0]) => {
      const db = await actual.openDatabase(options);
      return {
        ...db,
        withConnection: <T>(run: (conn: SqlExecutor) => Promise<T>) => db.withConnection((conn) => run(counted(conn))),
        withReadTransaction: <T>(run: (conn: SqlExecutor) => Promise<T>) => {
          statements.push({ sql: 'BEGIN' }, { sql: 'COMMIT' });
          return db.withReadTransaction((conn) => run(counted(conn)));
        },
      };
    },
  };
});

it('refuses an empty or malformed restore ID before it opens a database', () => {
  for (const restoreId of ['', ' ', 'x', RESTORE_ID.slice(1), `${RESTORE_ID}\n`, 'A'.repeat(32)]) {
    expect(() => new SnapshotManager({ restoreId }), JSON.stringify(restoreId)).toThrow();
  }
});

it.each([
  { path: 'unprotected', restoreId: undefined, source: 'activist_radar.unprotected_legacy_releases' },
  { path: 'protected', restoreId: RESTORE_ID, source: 'activist_radar.guest_releases($2)' },
])('answers every $path read with one statement that also picks the release', async ({ restoreId, source }) => {
  const w = await createWorld();
  if (restoreId) await w.admit();
  const manager = new SnapshotManager({ ...w.target, restoreId });
  onTestFinished(() => manager.close());
  await manager.start();

  const once = async <T>(read: () => Promise<T>): Promise<NonNullable<T>> => {
    statements.length = 0;
    const result = await read();
    expect(statements).toHaveLength(1);
    expect(result).not.toBeNull();
    const { sql, params } = statements[0]!;
    // The manifest is private, and the release comes only from the path chosen at startup, read once.
    expect(sql).not.toMatch(/manifest_json|release_pointer|committed_pointer|served_pointer/);
    expect(sql.match(/activist_radar\.(unprotected_legacy_releases|guest_releases\([^)]*\))/g)).toEqual([source]);
    if (restoreId) {
      expect(params![1]).toBe(restoreId);
      expect(sql).not.toContain(restoreId);
    }
    return result!;
  };

  const { releaseId } = await once(() => manager.getCurrentInfo());
  await once(() => manager.getReleaseInfo(releaseId));
  await once(async () => (await manager.refresh(), true));
  await once(() => manager.getOverview({ q: 'a', pillar: '13d', status: 'verified' }));
  const campaign = (await once(() => manager.getCampaigns({ releaseId }))).data.campaigns[0]!;
  await once(() => manager.getCampaignDetail(campaign.campaignKey));
  const cluster = (await once(() => manager.getClusters())).data.clusters[0]!;
  await once(() => manager.getClusterDetail(cluster.clusterId));
  const edge = (await once(() => manager.getOverlap())).data.edges[0]!;
  const issuer = edge.topHoldings[0]!.issuerCik!;
  expect((await once(() => manager.getOverlap({ q: edge.managerACik, issuer }))).data.edges.length).toBeGreaterThan(0);
  await once(() => manager.getOverlapEdgeDetail(edge.edgeId));
  await once(() => manager.getManagerHoldings(edge.managerACik));
  await once(() => manager.getTickerPivot(issuer));
}, WORLD_TIMEOUT_MS);
