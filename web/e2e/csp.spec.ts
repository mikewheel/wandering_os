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
 * Its first line fetches from another host, before anything outside the
 * worker can listen in it, and it answers once the fetch has failed.
 */
const WORKER = '/csp-test-worker.js'
const serveWorker = (route: Route) =>
  route.fulfill({
    contentType: 'text/javascript',
    headers: SECURITY_HEADERS,
    body: `fetch('${ELSEWHERE}/').then(() => postMessage('sent'), () => postMessage('failed'))`,
  })

/** Adds an inline script to the page, which the policy refuses to run. */
const injectScript = (page: Page) =>
  page.evaluate(() => {
    const script = document.createElement('script')
    script.textContent = 'document.title = "injected"'
    document.body.append(script)
  })

/** Starts the test worker and waits for its answer. */
const runWorker = (page: Page) =>
  page.evaluate(
    (url) =>
      new Promise<void>((resolve) => {
        const worker = new Worker(url)
        ;(window as unknown as { cspTestWorker: Worker }).cspTestWorker = worker
        worker.onmessage = () => resolve()
      }),
    WORKER,
  )

test('no worker starts from a blob: URL', async ({ browser, baseURL }) => {
  // A context of its own, since the harness fails a test whose own context
  // breaks the policy.
  const context = await browser.newContext({ baseURL })
  try {
    const page = await context.newPage()
    await page.goto(PAGE)
    const answer = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const url = URL.createObjectURL(new Blob(["postMessage('up')"], { type: 'text/javascript' }))
          try {
            const worker = new Worker(url)
            ;(window as unknown as { cspTestWorker: Worker }).cspTestWorker = worker
            worker.onmessage = (event) => resolve(event.data)
            worker.onerror = () => resolve('refused')
          } catch {
            resolve('refused')
          }
        }),
    )
    expect(answer).toBe('refused')
  } finally {
    await context.close()
  }
})

test('expected failure: an inline script the policy blocks fails the test', async ({ page }) => {
  // Only the harness can fail this test: the body asserts nothing, and the
  // harness checks for violations after it. Reporters mark the test as
  // failed and count it as passed.
  test.fail()
  await page.goto(PAGE)
  await injectScript(page)
})

test('expected failure: a fetch the policy blocks at the start of a worker fails the test', async ({ page }) => {
  test.fail()
  await page.route(`**${WORKER}`, serveWorker)
  await page.goto(PAGE)
  await runWorker(page)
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
    await runWorker(page)

    await expect
      .poll(() => violations)
      .toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^script-src(-elem)? inline on /),
          expect.stringMatching(/^img-src https:\/\/csp-test\.invalid\b/),
          // the worker's fetch, from Chromium's log of the page or WebKit's console
          expect.stringMatching(/^(?:worker|console): (?=.*\bconnect-src\b)(?=.*https:\/\/csp-test\.invalid\b)/),
        ]),
      )
  } finally {
    await context.close()
  }
})
