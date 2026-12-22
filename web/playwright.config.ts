import { defineConfig } from '@playwright/test'

/**
 * The files Playwright runs as tests, at any depth under `e2e/`: its default
 * pattern. `e2e/harness.spec.ts` reads the same pattern to check that each
 * of them takes `test` from the harness.
 */
export const TEST_FILES = /\.(spec|test)\.[cm]?[jt]sx?$/

/**
 * E2E against `vite preview` + the committed fixtures (PRD §15, web row).
 * Chromium only; `--enable-unsafe-swiftshader` keeps MapLibre's WebGL alive
 * in headless CI.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: TEST_FILES,
  timeout: 45_000,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'line' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    launchOptions: { args: ['--enable-unsafe-swiftshader'] },
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
})
