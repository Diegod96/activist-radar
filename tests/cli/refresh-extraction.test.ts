import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { readCurrentPointer } from '../../src/db/builder.ts';
import { buildFilingDocumentUrl, buildFilingIndexUrl } from '../../src/sec/edgar-index.ts';
import { INDEX_Q4, SEED, index, initial13dRow, schedule13dXml, fixture, manifestOf } from './helpers/refresh.ts';

describe('incremental refresh', () => {
  it('advances bounded catch-up dates and defers optional extraction until enabled', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const runtime = { ...f.runtime, modelInvoker };
    const bounded = await runRefresh([...f.args, '--max-days', '2'], runtime);
    expect(bounded.status).toBe('success');
    expect(await f.checkpoint(bounded.releaseId!)).toMatchObject({ throughDate: '2026-11-11' });
    expect(modelInvoker).not.toHaveBeenCalled();
    const limited = await runRefresh([...f.args, '--extract', '--max-campaigns', '0'], runtime);
    expect(limited).toMatchObject({ status: 'failed', stage: 'extract', releaseId: bounded.releaseId, error: expect.stringContaining('budget') });
    const extracted = await runRefresh([...f.args, '--extract'], runtime);
    expect(extracted.status).toBe('success');
    expect(modelInvoker).toHaveBeenCalledOnce();
    expect(await readdir(join(f.dir, 'cache/extractions'))).toContainEqual(expect.stringMatching(/\.json$/));
  });

  it('republishes once per AI profile switch and then settles', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const run = (profile: string) => runRefresh([...f.args, '--extract', '--ai-profile', profile], { ...f.runtime, modelInvoker });
    const releases = new Set<string>();
    for (const profile of ['anthropic:claude-sonnet-5-5', 'openai:gpt-5.4-2026-03-05', 'anthropic:claude-sonnet-5-5']) {
      const switched = await run(profile);
      expect(switched).toMatchObject({ status: 'success', error: null });
      releases.add(switched.releaseId!);
      const { activeAiProfile, inputs } = await manifestOf(f.releases, switched.releaseId!);
      expect(activeAiProfile).toBe(profile);
      expect(inputs.filter(({ kind }) => kind === 'extraction')).toHaveLength(1);
      expect(await run(profile)).toEqual(switched);
      expect(await run(profile)).toEqual(switched);
    }
    expect(releases.size).toBe(3);
    expect(modelInvoker).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('reuses validated extraction progress when a retry has the same cap', async () => {
    const f = await fixture();
    const accession = '0001517137-26-000004';
    const second = `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${accession}.txt`;
    f.routes.set(INDEX_Q4, index(initial13dRow, second));
    f.routes.set(buildFilingIndexUrl(SEED, accession), 'Accepted</div><div class="info">2026-11-13 16:31:00');
    f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const runtime = { ...f.runtime, modelInvoker };
    const args = [...f.args, '--extract', '--max-campaigns', '1'];
    expect(await runRefresh(args, runtime)).toMatchObject({ status: 'failed', stage: 'extract', releaseId: null });
    expect(modelInvoker).toHaveBeenCalledOnce();
    expect(await readCurrentPointer(f.releases)).toBeNull();
    expect(await runRefresh(args, runtime)).toMatchObject({ status: 'success' });
    expect(modelInvoker).toHaveBeenCalledTimes(2);
    expect(modelInvoker.mock.calls[0]![0].user).not.toBe(modelInvoker.mock.calls[1]![0].user);
    expect(await readdir(join(f.dir, 'cache/extractions'))).toHaveLength(2);
  });
});
