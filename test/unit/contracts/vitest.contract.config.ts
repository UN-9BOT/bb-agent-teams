import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const contractTest = process.env.REPAIR_CONTRACT_TEST ?? 'test/unit/contracts/**/*.test.ts';

export default defineConfig({
  root: process.cwd(),
  cacheDir: resolve(process.cwd(), 'test/unit/contracts/.vitest-cache/vite'),
  test: {
    include: [contractTest],
    environment: 'node',
    setupFiles: [],
    fileParallelism: false,
    maxWorkers: 1,
    coverage: { enabled: false },
  },
});
