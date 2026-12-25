import { build, type Rolldown } from 'vite';
import { expect, it } from 'vitest';

it('keeps zod and the API schemas out of the browser bundle', async () => {
  const result = (await build({ logLevel: 'silent', build: { write: false } })) as Rolldown.RolldownOutput;
  const modules = result.output.flatMap((file) => (file.type === 'chunk' ? file.moduleIds : []));
  expect(modules.some((id) => id.endsWith('/src/web/app.tsx'))).toBe(true);
  expect(modules.filter((id) => /\/node_modules\/zod\/|\/src\/shared\/contracts\.ts$/.test(id))).toEqual([]);
});
