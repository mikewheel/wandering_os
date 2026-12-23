import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000, // the tests against a container, on a busy machine
    hookTimeout: 480_000, // container image pull on cold environments
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: {
        lines: 80,
        // PRD §15: 100% branch coverage on the pure-logic modules where bugs
        // are silent and costly.
        'src/envelope.ts': { branches: 100 },
      },
    },
  },
})
