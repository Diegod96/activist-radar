/**
 * GitHub Pages demo bootstrap: loads `demo-snapshot.json` and serves the real Hono API routes
 * in the browser over a `StaticSnapshotReader`. Browser-safe: no Node imports.
 */
import { createApp } from '../../server/app.ts';
import { DemoSnapshotPayloadSchema, type DemoSnapshotPayload, type DemoTourTargets } from '../../shared/demo-contract.ts';
import { setApiFetch } from '../api/client.ts';
import { StaticSnapshotReader } from './static-reader.ts';

export interface DemoModeInfo {
  sourceMode: DemoSnapshotPayload['sourceMode'];
  releaseId: string;
  builtAt: string;
  tour: DemoTourTargets;
}

/** Placeholder origin: only the path and query reach the in-browser app. */
const DEMO_ORIGIN = 'http://demo.local';

export function createDemoFetch(payload: DemoSnapshotPayload): typeof fetch {
  const app = createApp(new StaticSnapshotReader(payload));
  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));
  return async (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);
    const parsed = new URL(raw, DEMO_ORIGIN);
    const url = `${DEMO_ORIGIN}${parsed.pathname}${parsed.search}`;
    return app.request(input instanceof Request ? new Request(url, input) : url, init);
  };
}

export async function initDemoMode(options: { snapshotUrl?: string; fetchFn?: typeof fetch } = {}): Promise<DemoModeInfo> {
  const snapshotUrl = options.snapshotUrl ?? `${import.meta.env.BASE_URL}demo-snapshot.json`;
  const res = await (options.fetchFn ?? globalThis.fetch)(snapshotUrl);
  if (!res.ok) throw new Error(`Could not load ${snapshotUrl} (HTTP ${res.status}).`);
  const payload = DemoSnapshotPayloadSchema.parse(await res.json());
  setApiFetch(createDemoFetch(payload));
  return { sourceMode: payload.sourceMode, releaseId: payload.releaseId, builtAt: payload.builtAt, tour: payload.tour };
}
