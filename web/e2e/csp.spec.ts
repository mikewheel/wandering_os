import type { Page, Route } from '@playwright/test'
import { SECURITY_HEADERS } from '../src/securityHeaders'
import { expect, test, watchContentSecurityPolicy } from './harness'

/**
 * The harness's Content-Security-Policy check. The preview sends the site's
 * policy (vite.config.ts), and the harness fails a test whose page or worker
 * breaks it.
 */

const PAGE = '/?trip=fixtures/sf-archived'

/** A host the policy leaves out. It never resolves, so nothing leaves the machine. */
const ELSEWHERE = 'https://csp-test.invalid'

/**
 * A worker file on the site, served with the site's headers as MapLibre's is.
 * When the page asks, it fetches from another host and answers once the
 * fetch has failed.
 */
const WORKER = '/csp-test-worker.js'
const serveWorker = (route: Route) =>
  route.fulfill({
    contentType: 'text/javascript',
    headers: SECURITY_HEADERS,
    body: `onmessage = () => fetch('${ELSEWHERE}/').then(() => postMessage('sent'), () => postMessage('failed'))`,
  })

/** Adds an inline script to the page, which the policy refuses to run. */
const injectScript = (page: Page) =>
  page.evaluate(() => {
    const script = document.createElement('script')
    script.textContent = 'document.title = "injected"'
    document.body.append(script)
  })

/** Starts the test worker, asks it to fetch and waits for its answer. */
async function fetchInWorker(page: Page): Promise<void> {
  const started = page.waitForEvent('worker', (worker) => new URL(worker.url()).pathname === WORKER)
  await page.evaluate((url) => {
    ;(window as unknown as { cspTestWorker: Worker }).cspTestWorker = new Worker(url)
  }, WORKER)
  // The harness listens in a worker from a moment after it starts. This round
  // trip follows the harness's own, and MapLibre's workers, too, fetch only
  // when the page asks them to.
  await (await started).evaluate(() => undefined)
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const worker = (window as unknown as { cspTestWorker: Worker }).cspTestWorker
        worker.onmessage = resolve
        worker.postMessage('fetch')
      }),
  )
}

test('a worker starts from a blob: URL, as MapLibre 5 starts its workers', async ({ page }) => {
  await page.goto(PAGE)
  const answer = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const url = URL.createObjectURL(new Blob(["postMessage('up')"], { type: 'text/javascript' }))
        const worker = new Worker(url)
        ;(window as unknown as { cspTestWorker: Worker }).cspTestWorker = worker
        worker.onmessage = (event) => resolve(event.data)
        worker.onerror = () => reject(new Error('the blob: worker failed to start'))
      }),
  )
  expect(answer).toBe('up')
})

test('expected failure: an inline script the policy blocks fails the test', async ({ page }) => {
  // Only the harness can fail this test: the body asserts nothing, and the
  // harness checks for violations after it. Reporters mark the test as
  // failed and count it as passed.
  test.fail()
  await page.goto(PAGE)
  await injectScript(page)
})

test('expected failure: a fetch the policy blocks in a worker fails the test', async ({ page }) => {
  test.fail()
  await page.route(`**${WORKER}`, serveWorker)
  await page.goto(PAGE)
  await fetchInWorker(page)
})

test('the harness records each violation of a page and of its workers', async ({ browser, baseURL }) => {
  // A context of its own, since the harness fails a test whose own context
  // breaks the policy.
  const context = await browser.newContext({ baseURL })
  try {
    const violations = await watchContentSecurityPolicy(context)
    const page = await context.newPage()
    await page.route(`**${WORKER}`, serveWorker)
    await page.goto(PAGE)
    await injectScript(page)
    await page.evaluate((src) => {
      const image = document.createElement('img')
      image.src = src
      document.body.append(image)
    }, `${ELSEWHERE}/photo.jpg`)
    await fetchInWorker(page)

    await expect
      .poll(() => violations)
      .toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^script-src(-elem)? inline on /),
          expect.stringMatching(/^img-src https:\/\/csp-test\.invalid\b/),
          expect.stringMatching(/worker.*: connect-src https:\/\/csp-test\.invalid\b/),
        ]),
      )
  } finally {
    await context.close()
  }
})
