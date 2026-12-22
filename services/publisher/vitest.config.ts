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
        // PRD §15: 100% branch coverage on the zone/device-metadata scrub
        'src/scrub.ts': { branches: 100 },
        // and on the cleaner that removes metadata from voice notes and videos
        'src/media.ts': { branches: 100 },
      },
    },
  },
})
