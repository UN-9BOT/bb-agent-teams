import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const unusedCronParser = fileURLToPath(new URL('./test/unit/composition/cron-parser-fake.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^cron-parser$/, replacement: unusedCronParser },
      { find: /^hono$/, replacement: fileURLToPath(new URL('./test/unit/composition/hono-fake.ts', import.meta.url)) },
    ],
  },
  test: {
    include: ['test/unit/**/*.test.{ts,tsx}'],
    environment: 'node',
    server: { deps: { inline: ['@get-bb/plugin-sdk'] } },
    globals: false,
    setupFiles: ['test/setup.ts'],
    coverage: { provider: 'v8', reportsDirectory: '.idea/coverage', reporter: ['text','lcov','json-summary'], include: ['src/**/*.{ts,tsx}'] },
  },
});
