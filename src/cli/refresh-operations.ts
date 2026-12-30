import { parseArgs } from 'node:util';
import { isValidReleaseId } from '../db/builder.ts';
import { RefreshDatabaseConfigError, resolveRefreshDatabaseUrl } from '../db/pg-client.ts';
import { checkRefresh, operationsError, rollbackSnapshot, type OperationsResult } from '../db/refresh-operations.ts';

const USAGE = 'Use check [--data-dir PATH] [--max-age-hours HOURS] or rollback [--data-dir PATH] --expected-current ID --to PRIOR_ID.';

async function run(args: string[]): Promise<OperationsResult> {
  const [command, ...flags] = args;
  if (command !== 'check' && command !== 'rollback') return operationsError('invalid', 'arguments', USAGE);

  const dataDirOption = { 'data-dir': { type: 'string' } } as const;
  const defaultDataDir = process.env.ACTIVIST_DATA_DIR || 'data';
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
        databaseUrl: process.env.DIRECT_URL?.trim() || process.env.DATABASE_URL?.trim() || undefined,
        maxAgeHours: maxAge === undefined ? undefined : Number(maxAge),
        restoreId: process.env.ACTIVIST_RESTORE_ID?.trim() || undefined,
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
    if (!isValidReleaseId(expectedCurrent) || !isValidReleaseId(targetReleaseId) || expectedCurrent === targetReleaseId) {
      return operationsError('invalid', 'arguments', 'Supply distinct release IDs for --expected-current and --to.');
    }
    return rollbackSnapshot({
      dataDir: values['data-dir'] ?? defaultDataDir,
      databaseUrl: resolveRefreshDatabaseUrl(process.env),
      expectedCurrent,
      targetReleaseId,
    });
  } catch (error) {
    if (error instanceof RefreshDatabaseConfigError) {
      return operationsError('invalid', 'configuration', error.message);
    }
    return operationsError('invalid', 'arguments', USAGE);
  }
}

const result = await run(process.argv.slice(2)).catch(() =>
  operationsError('failed', 'operations', 'Snapshot operations failed. Check the data directory and inspect current.json before retrying.'),
);
console.log(JSON.stringify(result));
process.exitCode = result.status === 'healthy' || result.status === 'rolled_back' ? 0 : result.stage === 'arguments' ? 2 : 1;
