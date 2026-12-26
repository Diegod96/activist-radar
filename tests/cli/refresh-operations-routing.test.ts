import { afterEach, expect, it, vi } from 'vitest';

const { checkRefresh, rollbackSnapshot } = vi.hoisted(() => ({
  checkRefresh: vi.fn(async () => ({ status: 'healthy' })),
  rollbackSnapshot: vi.fn(async () => ({ status: 'rolled_back' })),
}));

vi.mock('../../src/db/refresh-operations.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/refresh-operations.ts')>(),
  checkRefresh,
  rollbackSnapshot,
}));

const rollback = ['rollback', '--expected-current', 'current', '--to', 'prior'];
const session = 'postgresql://session.example.invalid:5432/db';
const monitor = 'postgresql://example.supabase.co:6543/db';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

async function run(args: string[], env: NodeJS.ProcessEnv) {
  vi.resetModules();
  for (const key of ['DIRECT_URL', 'DATABASE_URL', 'PGPORT']) vi.stubEnv(key, env[key]);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const { argv, exitCode } = process;
  try {
    process.argv = ['node', 'refresh-operations.ts', ...args];
    await import('../../src/cli/refresh-operations.ts');
    expect(log).toHaveBeenCalledTimes(1);
    const output = log.mock.calls[0]![0];
    expect(output).not.toMatch(/postgresql:|sentinel|example\.invalid/);
    return { code: process.exitCode, ...JSON.parse(output) };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
}

it.each([
  { DIRECT_URL: 'postgresql://user:sentinel@example.invalid:6543/db' },
  { DIRECT_URL: 'postgresql://example.invalid/db', PGPORT: '6543' },
  { DIRECT_URL: session + '?host=sentinel' },
  { DIRECT_URL: session + '?port=6543' },
  { DIRECT_URL: session + '?pgbouncer=true' },
  { DIRECT_URL: 'sentinel' },
  { DATABASE_URL: 'postgresql://example.supabase.co:5432/db' },
])('rejects unsafe rollback configuration before invoking operations (%#)', async (env) => {
  expect(await run(rollback, env)).toMatchObject({ code: 1, status: 'invalid', stage: 'configuration' });
  expect(rollbackSnapshot).not.toHaveBeenCalled();
  expect(checkRefresh).not.toHaveBeenCalled();
});

it.each([
  { env: { DIRECT_URL: ` ${session} `, DATABASE_URL: monitor }, expected: session },
  { env: { DIRECT_URL: ' ', DATABASE_URL: session }, expected: session },
  { env: {}, expected: undefined },
])('routes rollback to the resolved session or local store (%#)', async ({ env, expected }) => {
  expect(await run(rollback, env)).toMatchObject({ code: 0, status: 'rolled_back' });
  expect(rollbackSnapshot).toHaveBeenCalledWith(expect.objectContaining({ databaseUrl: expected }));
});

it.each([undefined, ' ', session])('keeps check compatible with monitor connections (%#)', async (direct) => {
  expect(await run(['check'], { DIRECT_URL: direct, DATABASE_URL: ` ${monitor} ` })).toMatchObject({ code: 0 });
  expect(checkRefresh).toHaveBeenCalledWith(expect.objectContaining({ databaseUrl: direct?.trim() || monitor }));
  expect(rollbackSnapshot).not.toHaveBeenCalled();
});

it.each([
  { args: ['rollback', '--unknown'] },
  { args: ['rollback', '--to', 'prior'] },
  { args: ['rollback', '--expected-current', 'current', '--to', 'current'] },
  { args: ['rollback', '--expected-current', 'current', '--to', '../invalid'] },
])('reports invalid flags before validating the connection (%#)', async ({ args }) => {
  expect(await run(args, { DIRECT_URL: monitor })).toMatchObject({ code: 2, stage: 'arguments' });
  expect(rollbackSnapshot).not.toHaveBeenCalled();
});
