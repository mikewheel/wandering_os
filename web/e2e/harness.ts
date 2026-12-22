import { type BrowserContext, type CDPSession, expect, type Page, test as base } from '@playwright/test'
import { DEFAULT_API_BASE } from '../src/config'

/**
 * The production site's origin. Infra serves the API at the site's host with
 * `api.` in front (infra/lib/api-stack.ts), and a build's default API base
 * names that host.
 */
export const PRODUCTION_SITE = `https://${new URL(DEFAULT_API_BASE).hostname.replace(/^api\./, '')}`

/** Whether `url` is in production: the site's host, or a host under it such as the API's. */
export function isProduction(url: URL): boolean {
  const site = new URL(PRODUCTION_SITE).hostname
  const host = url.hostname.replace(/\.$/, '')
  return host === site || host.endsWith(`.${site}`)
}

/**
 * Chromium's `--host-resolver-rules` switch that leaves `host` and every host
 * under it unresolved. A rule matches a name only as written, so each name
 * comes with and without the trailing dot.
 */
export function unresolvedHosts(host: string): string {
  const names = [host, `*.${host}`].flatMap((name) => [name, `${name}.`])
  return `--host-resolver-rules=${names.map((name) => `MAP ${name} ~NOTFOUND`).join(', ')}`
}

/**
 * The switch playwright.config.ts launches Chromium with. A request to the
 * production site or its API fails in the browser even when a spec's own
 * page route, which runs before the harness's context route, passes it on
 * with `route.continue()`.
 */
export const UNRESOLVED_PRODUCTION = unresolvedHosts(new URL(PRODUCTION_SITE).hostname)

/**
 * Records each request that a page of `context`, popups included, sends to
 * the production site or its API, and aborts it with a route on the context.
 * A spec's own page route runs first; a request that it answers or passes on
 * is still recorded. Returns the records, as `<method> <url>`.
 */
export async function guardProduction(context: BrowserContext): Promise<string[]> {
  const sent: string[] = []
  context.on('request', (request) => {
    if (isProduction(new URL(request.url()))) sent.push(`${request.method()} ${request.url()}`)
  })
  await context.route(isProduction, (route) => route.abort('blockedbyclient'))
  return sent
}

/** The page function that `watchContentSecurityPolicy` exposes to every page. */
const REPORT_VIOLATION = '__wosReportCspViolation'

/** Matches a console message or a log entry about the Content Security Policy. */
const NAMES_POLICY = /content.security.policy/i

/** The DevTools sessions that read the logs of a Chromium context's pages. */
const pageLogs = new WeakMap<BrowserContext, Promise<CDPSession | undefined>[]>()

/**
 * Records each Content-Security-Policy violation in a page of `context`,
 * popups included, and in the workers those pages start. Returns the records:
 *
 * - `<directive> <blocked address> on <page address>`, from the page's
 *   `securitypolicyviolation` event;
 * - `console: <text>`, for each console message that names the Content
 *   Security Policy. WebKit logs each violation there, a worker's included,
 *   and Chromium those of pages;
 * - `worker: <text>`, in Chromium, for each entry that names the policy and
 *   that a worker writes to its page's DevTools log, which Playwright turns
 *   into no console message.
 */
export async function watchContentSecurityPolicy(context: BrowserContext): Promise<string[]> {
  const violations: string[] = []
  await context.exposeBinding(REPORT_VIOLATION, (_source, record: string) => {
    violations.push(record)
  })
  await context.addInitScript((report) => {
    addEventListener('securitypolicyviolation', (event) => {
      const send = (window as unknown as Record<string, (record: string) => Promise<void>>)[report]
      void send?.(`${event.effectiveDirective} ${event.blockedURI || 'inline'} on ${location.href}`).catch(() => {})
    })
  }, REPORT_VIOLATION)
  context.on('console', (message) => {
    if (NAMES_POLICY.test(message.text())) violations.push(`console: ${message.text()}`)
  })
  if (context.browser()?.browserType().name() === 'chromium') {
    const logs: Promise<CDPSession | undefined>[] = []
    pageLogs.set(context, logs)
    const readLog = (page: Page) => {
      logs.push(readWorkerEntries(page, (text) => violations.push(`worker: ${text}`)))
    }
    context.pages().forEach(readLog)
    context.on('page', readLog)
  }
  return violations
}

/**
 * Opens a DevTools session on a Chromium `page` and passes `record` the text
 * of each entry that a worker of the page writes to its log and that names
 * the policy. Turning the log on sends the entries written before, so a
 * violation at a worker's first line is recorded however late the session
 * opens. Resolves to the session, or to nothing if the page closed first.
 */
async function readWorkerEntries(page: Page, record: (text: string) => void): Promise<CDPSession | undefined> {
  try {
    const session = await page.context().newCDPSession(page)
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.source === 'worker' && NAMES_POLICY.test(entry.text)) record(entry.text)
    })
    await session.send('Log.enable')
    return session
  } catch {
    return undefined
  }
}

/**
 * Waits until each worker and then each page of `context` has run the tasks
 * it had queued, such as reporting a violation, and each page log has sent
 * the entries written before, or for a second at most.
 */
async function settle(context: BrowserContext): Promise<void> {
  const nextTask = () => new Promise((resolve) => setTimeout(resolve))
  const settled = (async () => {
    const pages = context.pages()
    await Promise.all(
      pages.flatMap((page) => page.workers().map((worker) => worker.evaluate(nextTask).catch(() => undefined))),
    )
    await Promise.all([
      ...pages.map((page) => page.evaluate(nextTask).catch(() => undefined)),
      // A session answers a command after the entries it sent before it.
      ...(pageLogs.get(context) ?? []).map(async (log) =>
        (await log)?.send('Runtime.evaluate', { expression: '0' }).catch(() => undefined),
      ),
    ])
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(resolve, 1_000)))])
  clearTimeout(timer)
}

/**
 * The `test` every spec imports. It fails a test whose page opened a native
 * alert, confirm or prompt box, sent a request to production or broke the
 * site's Content-Security-Policy. The checks run after the test body.
 *
 * - The iPhone app's Blog tab shows the site in a web view that answers those
 *   boxes without showing them (a confirm returns Cancel), so anything the
 *   site asks has to be drawn in the page. The listener answers the same way
 *   and records the box.
 * - The preview serves a production build, whose owner mode sends to the
 *   production API unless `?api=` names another base, such as `/mock-api`.
 *   `guardProduction` records and aborts a request to the production site
 *   or its API, and Chromium resolves neither (UNRESOLVED_PRODUCTION).
 * - The preview sends the headers that CloudFront sends (vite.config.ts), so
 *   a script, image, fetch or worker that production would block is blocked
 *   here too, and `watchContentSecurityPolicy` records it.
 */
export const test = base.extend<{
  failOnNativeDialog: void
  failOnProductionRequest: void
  failOnPolicyViolation: void
}>({
  failOnNativeDialog: [
    async ({ page }, use) => {
      const opened: string[] = []
      page.on('dialog', (dialog) => {
        opened.push(`${dialog.type()}: ${dialog.message()}`)
        void dialog.dismiss().catch(() => {})
      })
      await use()
      expect(opened, 'native dialog boxes opened by the page').toEqual([])
    },
    { auto: true },
  ],
  failOnProductionRequest: [
    async ({ context }, use) => {
      const sent = await guardProduction(context)
      await use()
      expect(sent, 'requests to the production site or API').toEqual([])
    },
    { auto: true },
  ],
  failOnPolicyViolation: [
    async ({ context }, use) => {
      const violations = await watchContentSecurityPolicy(context)
      await use()
      await settle(context)
      expect(violations, 'Content-Security-Policy violations').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }
