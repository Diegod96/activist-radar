import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { copyPgliteTemplate } from '../../src/db/pg-client.ts';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ar-pg-client-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('writes the root PG_VERSION only once every other template file is copied', async () => {
  const template = join(root, 'template');
  const target = join(root, 'target');
  await mkdir(join(template, 'base', '1'), { recursive: true });
  await mkdir(join(template, 'pg_notify'));
  await writeFile(join(template, 'PG_VERSION'), '17\n');
  await writeFile(join(template, 'postgresql.conf'), 'conf');
  await writeFile(join(template, 'base', '1', 'PG_VERSION'), '17\n');

  // A directory where the template has a file makes the first copy fail partway.
  await mkdir(join(target, 'postgresql.conf'), { recursive: true });
  await expect(copyPgliteTemplate(template, target)).rejects.toThrow();
  expect(existsSync(join(target, 'base', '1', 'PG_VERSION'))).toBe(true);
  expect(existsSync(join(target, 'PG_VERSION'))).toBe(false);

  await rm(join(target, 'postgresql.conf'), { recursive: true });
  await copyPgliteTemplate(template, target);
  expect((await readdir(target, { recursive: true })).sort()).toEqual(
    (await readdir(template, { recursive: true })).sort(),
  );
  expect(await readFile(join(target, 'PG_VERSION'), 'utf8')).toBe('17\n');
});
