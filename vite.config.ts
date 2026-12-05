import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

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
      },
    }),
  ],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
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
