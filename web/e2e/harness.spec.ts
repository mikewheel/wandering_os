import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEST_FILES } from '../playwright.config'
import { DEFAULT_API_BASE } from '../src/config'
import { expect, PRODUCTION_SITE, test, UNRESOLVED_PRODUCTION, unresolvedHosts } from './harness'

const specsDir = dirname(fileURLToPath(import.meta.url))

test('expected failure: a native dialog box fails the test that opened it', async ({ page }) => {
  // Only the harness can fail this test: the body asserts nothing, and the
  // harness checks for native boxes after it. Reporters mark the test as
  // failed and count it as passed.
  test.fail()
  await page.goto('/?trip=fixtures/sf-archived')
  await page.evaluate(() => confirm('Hide this trip?'))
})

for (const [name, address] of [
  ['API', `${DEFAULT_API_BASE}/v1/produce`],
  ['site', `${PRODUCTION_SITE}/trips/index.json`],
] as const) {
  test(`expected failure: a request to the production ${name} fails the test that sent it`, async ({ page }) => {
    // Only the harness can fail this test, as with the dialog box. The test's
    // own route aborts every request of the page without reading its address,
    // so the request never leaves the browser, whatever the harness does.
    test.fail()
    await page.route('**', (route) => route.abort())
    await page.evaluate((url) => fetch(url).then(() => undefined, () => undefined), address)
  })
}

test('the browser resolves no production host, so a request that a spec route passes on fails', async ({
  baseURL,
  playwright,
}, testInfo) => {
  expect(testInfo.project.use.launchOptions?.args).toContain(UNRESOLVED_PRODUCTION)
  // The same rules written for localhost, tried on the preview server's port:
  // a rule that fails to match sends the request only to this machine.
  const port = new URL(baseURL!).port
  const addresses = ['localhost', 'api.localhost', 'localhost.', 'api.localhost.'].map(
    (host) => `http://${host}:${port}/`,
  )
  const browser = await playwright.chromium.launch({ args: [unresolvedHosts('localhost')] })
  try {
    const page = await browser.newPage()
    const failed: string[] = []
    page.on('requestfailed', (request) => failed.push(`${request.url()} ${request.failure()?.errorText}`))
    await page.route('**', (route) => route.continue())
    await page.evaluate(
      (urls) => Promise.all(urls.map((url) => fetch(url, { mode: 'no-cors' }).catch(() => undefined))),
      addresses,
    )
    await expect
      .poll(() => failed.toSorted())
      .toEqual(addresses.map((url) => `${url} net::ERR_NAME_NOT_RESOLVED`).toSorted())
  } finally {
    await browser.close()
  }
})

test('every test file takes its test from the harness', () => {
  // Every file Playwright runs, in subfolders too, paths relative to e2e/.
  const files = readdirSync(specsDir, { recursive: true, encoding: 'utf8' })
    .map((name) => name.split('\\').join('/'))
    .filter((name) => TEST_FILES.test(name))
  expect(files).toContain('harness.spec.ts')
  expect(files.length).toBeGreaterThan(1)
  for (const name of files) {
    const source = readFileSync(join(specsDir, name), 'utf8')
    const toHarness = relative(dirname(name), 'harness').split('\\').join('/')
    const specifier = toHarness.startsWith('.') ? toHarness : `./${toHarness}`
    const fromHarness = new RegExp(
      `import \\{[^}]*\\btest\\b[^}]*\\} from '${specifier.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'`,
    )
    expect(source, name).toMatch(fromHarness)
    expect(source, name).not.toMatch(/import \{[^}]*\btest\b[^}]*\} from '@playwright\/test'/)
  }
})
