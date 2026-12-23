import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 480_000, // container image pull on cold environments
    // the Neo4j files each start a container, and share the graph that WOS_GRAPH_URI names
    fileParallelism: process.env.WOS_GRAPH_URI === undefined,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: {
        lines: 80,
        // PRD §15: 100% branch coverage on the privacy scrub — bugs here are silent leaks
        'src/scrub.ts': { branches: 100 },
      },
    },
  },
})
