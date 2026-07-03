import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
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
