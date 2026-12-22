import { type BrowserContext, expect, test as base } from '@playwright/test'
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

/**
 * The `test` every spec imports. It fails a test whose page opened a native
 * alert, confirm or prompt box, or sent a request to production. The checks
 * run after the test body.
 *
 * - The iPhone app's Blog tab shows the site in a web view that answers those
 *   boxes without showing them (a confirm returns Cancel), so anything the
 *   site asks has to be drawn in the page. The listener answers the same way
 *   and records the box.
 * - The preview serves a production build, whose owner mode sends to the
 *   production API unless `?api=` names another base, such as `/mock-api`.
 *   `guardProduction` records and aborts a request to the production site
 *   or its API, and Chromium resolves neither (UNRESOLVED_PRODUCTION).
 */
export const test = base.extend<{ failOnNativeDialog: void; failOnProductionRequest: void }>({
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
})

export { expect }
