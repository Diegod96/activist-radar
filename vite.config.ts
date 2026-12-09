import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Demo mode builds a static GitHub Pages bundle from exported JSON in dist/demo-public.
const isDemoMode = process.env.VITE_DEMO_MODE === 'true';

export default defineConfig({
  plugins: [react()],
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
