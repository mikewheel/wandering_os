import { defineConfig } from '@playwright/test'
import { UNRESOLVED_PRODUCTION } from './e2e/harness'

/**
 * The files Playwright runs as tests, at any depth under `e2e/`: its default
 * pattern. `e2e/harness.spec.ts` reads the same pattern to check that each
 * of them takes `test` from the harness.
 */
export const TEST_FILES = /\.(spec|test)\.[cm]?[jt]sx?$/

/**
 * Preview port. Playwright reuses a server already listening on it, so a
 * second checkout on the same machine sets WOS_E2E_PORT to test its own build.
 */
const port = Number(process.env.WOS_E2E_PORT || 4173)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`WOS_E2E_PORT must be a port number, got "${process.env.WOS_E2E_PORT}"`)
}
const origin = `http://127.0.0.1:${port}`

/**
 * What draws MapLibre's WebGL in headless Chromium. CI's Linux runners have no
 * GPU, so SwiftShader draws there, on the processor. On a Mac the GPU draws
 * through Metal, because SwiftShader blocks a page for seconds while its map
 * starts, long enough for an assertion to time out on a busy computer.
 */
const WEBGL = process.platform === 'darwin' ? '--use-angle=metal' : '--enable-unsafe-swiftshader'

/**
 * E2E against `vite preview` + the committed fixtures (PRD §15, web row), in
 * Chromium and WebKit, the engine of Safari and of the iPhone app's Blog tab.
 * In Chromium, UNRESOLVED_PRODUCTION leaves the production site and its API
 * unresolved.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: TEST_FILES,
  timeout: 45_000,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'line' : 'list',
  use: { baseURL: origin },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: { args: [WEBGL, UNRESOLVED_PRODUCTION] },
      },
    },
    {
      name: 'webkit',
      use: { browserName: 'webkit' },
      testIgnore: [
        // tests of Chromium's own switches and error texts
        '**/harness.spec.ts',
      ],
    },
  ],
  webServer: {
    command: `npm run build && npm run preview -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: origin,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
})
