import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // Node by default; UI tests opt in with `// @vitest-environment jsdom`.
      environment: 'node',
      include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
      globalSetup: ['tests/global-setup.ts'],
      setupFiles: ['tests/setup.ts', 'tests/web/setup.ts'],
      testTimeout: 30_000,
      unstubGlobals: true,
      restoreMocks: true,
    },
  }),
);
