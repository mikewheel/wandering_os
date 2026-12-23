import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 480_000, // container image pull on cold environments
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: {
        lines: 80,
        // PRD §15: every branch of the code that links the chains and labels the nodes
        'src/chains.ts': { branches: 100 },
        'src/runs.ts': { branches: 100 },
        'src/labels.ts': { branches: 100 },
      },
    },
  },
})
