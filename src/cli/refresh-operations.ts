import { parseArgs } from 'node:util';
import { checkRefresh, operationsError, rollbackSnapshot, type OperationsResult } from '../db/refresh-operations.ts';

const USAGE = 'Use check [--data-dir PATH] [--max-age-hours HOURS] or rollback [--data-dir PATH] --expected-current ID --to PRIOR_ID.';

async function run(args: string[]): Promise<OperationsResult> {
  const [command, ...flags] = args;
  if (command !== 'check' && command !== 'rollback') return operationsError('invalid', 'arguments', USAGE);

  const dataDirOption = { 'data-dir': { type: 'string' } } as const;
  const defaultDataDir = process.env.ACTIVIST_DATA_DIR || 'data';
  const databaseUrl = process.env.DIRECT_URL || process.env.DATABASE_URL || undefined;
  try {
    if (command === 'check') {
      const { values } = parseArgs({
        args: flags,
        options: { ...dataDirOption, 'max-age-hours': { type: 'string' } },
      });
      const maxAge = values['max-age-hours'];
      if (values['data-dir'] === '' || (maxAge !== undefined && !/^\d+(?:\.\d+)?$/.test(maxAge))) {
        return operationsError('invalid', 'arguments', USAGE);
      }
      return checkRefresh({
        dataDir: values['data-dir'] ?? defaultDataDir,
        databaseUrl,
        maxAgeHours: maxAge === undefined ? undefined : Number(maxAge),
      });
    }

    const { values } = parseArgs({
      args: flags,
      options: { ...dataDirOption, 'expected-current': { type: 'string' }, to: { type: 'string' } },
    });
    const expectedCurrent = values['expected-current'];
    const targetReleaseId = values.to;
    if (values['data-dir'] === '' || !expectedCurrent || !targetReleaseId) {
      return operationsError('invalid', 'arguments', USAGE);
    }
    return rollbackSnapshot({
      dataDir: values['data-dir'] ?? defaultDataDir,
      databaseUrl,
      expectedCurrent,
      targetReleaseId,
    });
  } catch {
    return operationsError('invalid', 'arguments', USAGE);
  }
}

const result = await run(process.argv.slice(2)).catch(() =>
  operationsError('failed', 'operations', 'Snapshot operations failed. Check the data directory and inspect current.json before retrying.'),
);
console.log(JSON.stringify(result));
process.exitCode = result.status === 'healthy' || result.status === 'rolled_back' ? 0 : result.stage === 'arguments' ? 2 : 1;
