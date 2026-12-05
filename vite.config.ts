import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { readFileSync } from 'node:fs';
import { WASM_CACHE_NAME } from './src/shared/cache-names';
import { parseHeadersFile } from './src/shared/headers-file';

export default defineConfig(({ command, mode }) => ({
  define: {
    // Dev/test instrumentation flag (src/shared/build-flags.d.ts).
    // On only for the dev server and `vite build --mode metrics`; every other
    // build (production, staging, ...) gets `false`, so the counters are removed.
    __ALLPDF_METRICS__: JSON.stringify(command === 'serve' || mode === 'metrics'),
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Thai-first PDF Web Toolkit',
        short_name: 'ALLPDF',
        description: 'Client-only, Thai-first PDF web toolkit running entirely in WebAssembly',
        theme_color: '#ffffff',
        background_color: '#ffffff',
        display: 'standalone',
        icons: [
          {
            src: '/pwa-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/pwa-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      },
      workbox: {
        // Precache app shell assets only; do not precache large models, fonts or WASM binaries
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        globIgnores: ['**/fonts/**', '**/models/**', '**/*.wasm'],
        // H5: the engine's WASM (10.4 MB) is not fetched at install. It is cached at
        // first use (src/workers/wasm-cache.ts fills the same cache) and answered
        // from the cache from then on, so the app opens PDFs offline.
        runtimeCaching: [
          {
            urlPattern: /\.wasm$/,
            handler: 'CacheFirst',
            options: { cacheName: WASM_CACHE_NAME, cacheableResponse: { statuses: [200] } },
          },
        ],
      },
    }),
  ],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  // H5: the built app is served with the headers of public/_headers, the ones the
  // host sends (Content-Security-Policy among them), so e2e tests run under them.
  // The dev server keeps the two isolation headers only: hot reload needs inline script.
  preview: {
    headers: parseHeadersFile(readFileSync(new URL('./public/_headers', import.meta.url), 'utf8')),
  },
  build: {
    target: 'es2022',
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['mupdf'],
  },
  assetsInclude: ['**/*.wasm'],
}));
