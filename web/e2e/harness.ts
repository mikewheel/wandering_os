import { expect, test as base } from '@playwright/test'

/**
 * The `test` every spec imports. It fails a test whose page opened a native
 * alert, confirm or prompt box.
 *
 * The iPhone app's Blog tab shows the site in a web view that answers those
 * boxes without showing them (a confirm returns Cancel), so anything the site
 * asks has to be drawn in the page. The listener answers the same way and
 * records the box; the check runs after the test body.
 */
export const test = base.extend<{ failOnNativeDialog: void }>({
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
})

export { expect }
