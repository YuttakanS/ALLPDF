import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: {
    // Dev/test instrumentation flag (src/shared/build-flags.d.ts)
    __ALLPDF_METRICS__: 'true',
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.{test,spec}.ts'],
  },
});
