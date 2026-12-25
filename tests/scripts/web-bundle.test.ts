import { build, type Rolldown } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('keeps zod and the API schemas out of the browser bundle', async () => {
  // The demo build does use zod, so a demo flag left in the shell would fail this.
  vi.stubEnv('VITE_DEMO_MODE', '');
  const result = (await build({ logLevel: 'silent', build: { write: false } })) as Rolldown.RolldownOutput;
  const modules = result.output.flatMap((file) => (file.type === 'chunk' ? file.moduleIds : []));
  expect(modules.some((id) => id.endsWith('/src/web/app.tsx'))).toBe(true);
  expect(modules.filter((id) => /\/node_modules\/zod\/|\/src\/shared\/contracts\.ts$/.test(id))).toEqual([]);
});
