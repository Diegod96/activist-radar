import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// Demo mode builds a static GitHub Pages bundle from exported JSON in dist/demo-public.
const isDemoMode = process.env.VITE_DEMO_MODE === 'true';

/** Copies docs/assets/og-image.png to the bundle root so social previews resolve at /og-image.png. */
function copyOgImage(): Plugin {
  let root = process.cwd();
  let outDir = 'dist/web';
  return {
    name: 'copy-og-image',
    apply: 'build',
    configResolved(config) {
      root = config.root;
      outDir = config.build.outDir;
    },
    closeBundle() {
      const source = resolve(root, 'docs/assets/og-image.png');
      if (!existsSync(source)) return;
      const targetDir = resolve(root, outDir);
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(source, resolve(targetDir, 'og-image.png'));
    },
  };
}

export default defineConfig({
  plugins: [react(), copyOgImage()],
  base: process.env.VITE_BASE_PATH || (isDemoMode ? './' : '/'),
  publicDir: isDemoMode ? 'dist/demo-public' : false,
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:3001',
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  build: {
    outDir: 'dist/web',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        // Stable vendor chunks keep every bundle under the 500 kB warning; Cytoscape stays out of the
        // initial load because only the lazy overlap graph imports it.
        codeSplitting: {
          groups: [
            { name: 'cytoscape', test: /[\\/]node_modules[\\/].*cytoscape/ },
            { name: 'react-vendor', test: /[\\/]node_modules[\\/].*(?:react|react-dom|scheduler)[\\/]/ },
            { name: 'tanstack', test: /[\\/]node_modules[\\/].*@tanstack[\\/]/ },
          ],
        },
      },
    },
  },
});
