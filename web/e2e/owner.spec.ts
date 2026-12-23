import type { Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TripData } from '../src/types'
import { expect, test } from './harness'

/**
 * Owner mode against a mocked API. `?api=/mock-api` keeps the requests on the
 * preview server's origin, where `page.route` answers them, and `?token=` signs
 * in the way the iPhone app's Blog tab does.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const archived = JSON.parse(readFileSync(join(fixturesDir, 'sf-archived', 'data.json'), 'utf8')) as TripData

const OWNER_URL = '/?trip=fixtures/sf-archived&api=/mock-api&token=owner-secret'

interface ApiCall {
  method: string
  path: string
  authorization: string | undefined
}

/** Answers every API request with 202 and returns the list the calls are recorded in. */
async function mockApi(page: Page): Promise<ApiCall[]> {
  const calls: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const request = route.request()
    calls.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      authorization: request.headers()['authorization'],
    })
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ tripId: archived.trip.id, status: 'hidden' }),
    })
  })
  return calls
}

/** Opens the gear panel and returns its Unpublish button. */
async function openGearPanel(page: Page) {
  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  return page.locator('.owner-panel').getByRole('button', { name: 'Unpublish' })
}

test('owner mode: Unpublish asks in the page; Cancel sends nothing, Confirm sends one DELETE', async ({
  page,
}) => {
  const calls = await mockApi(page)
  await page.goto(OWNER_URL)
  const unpublish = await openGearPanel(page)

  await unpublish.click()
  const dialog = page.getByRole('alertdialog', { name: 'Unpublish this trip?' })
  await expect(dialog).toContainText(
    'Hides the trip from the website and MCP. Re-publish brings it back.',
  )
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()

  // Cancel: the dialog goes, focus returns to the button, nothing was sent.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(unpublish).toBeFocused()
  expect(calls).toEqual([])

  // Confirm: one DELETE with the owner token, then the status note.
  await unpublish.click()
  await dialog.getByRole('button', { name: 'Unpublish' }).click()
  await expect(page.locator('.owner-panel').getByRole('status')).toHaveText(
    'Unpublished — hidden from the web and MCP. Re-publish brings it back.',
  )
  await expect(dialog).toHaveCount(0)
  await expect(unpublish).toBeFocused()
  expect(calls).toEqual([
    {
      method: 'DELETE',
      path: `/mock-api/v1/trips/${archived.trip.id}`,
      authorization: 'Bearer owner-secret',
    },
  ])
})

test('owner mode: the Unpublish dialog keeps the keyboard, and fits a phone', async ({ page }) => {
  const calls = await mockApi(page)
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto(OWNER_URL)
  const counter = page.getByTestId('event-counter')
  const firstCard = `Event 1 / ${archived.events.length}`
  await expect(counter).toHaveText(firstCard)

  const unpublish = await openGearPanel(page)
  await unpublish.click()
  const dialog = page.getByRole('alertdialog', { name: 'Unpublish this trip?' })
  const confirmButton = dialog.getByRole('button', { name: 'Unpublish' })
  const cancelButton = dialog.getByRole('button', { name: 'Cancel' })
  await expect(cancelButton).toBeFocused()

  // Card navigation keys stay in the dialog: the card behind it does not move.
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('End')
  await expect(counter).toHaveText(firstCard)

  // Tab and Shift+Tab cycle through the dialog's two buttons.
  await page.keyboard.press('Tab')
  await expect(confirmButton).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(cancelButton).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(confirmButton).toBeFocused()
  // Option+Tab, which Safari uses to reach buttons and links, wraps the same way.
  await page.keyboard.press('Alt+Shift+Tab')
  await expect(cancelButton).toBeFocused()
  await page.keyboard.press('Alt+Tab')
  await expect(confirmButton).toBeFocused()

  // Touch targets at the phone breakpoint, inside the viewport.
  for (const button of [confirmButton, cancelButton]) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  const fits = (await dialog.boundingBox())!
  expect(fits.x).toBeGreaterThanOrEqual(0)
  expect(fits.x + fits.width).toBeLessThanOrEqual(375)

  // In a viewport shorter than its content the dialog scrolls inside itself.
  await page.setViewportSize({ width: 375, height: 150 })
  const squeezed = (await dialog.boundingBox())!
  expect(squeezed.y).toBeGreaterThanOrEqual(0)
  expect(squeezed.y + squeezed.height).toBeLessThanOrEqual(150)
  expect(await dialog.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  await dialog.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  const reached = (await cancelButton.boundingBox())!
  expect(reached.y).toBeGreaterThanOrEqual(squeezed.y)
  expect(reached.y + reached.height).toBeLessThanOrEqual(squeezed.y + squeezed.height)
  await page.setViewportSize({ width: 375, height: 667 })

  // Escape closes it without sending anything, and focus returns to the button.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(unpublish).toBeFocused()
  await expect(counter).toHaveText(firstCard)
  expect(calls).toEqual([])
})

test.describe('on a touch screen as wide as an iPad in landscape', () => {
  test.use({ hasTouch: true, viewport: { width: 1180, height: 820 } })

  test('owner mode: the Unpublish dialog has 44 px buttons', async ({ page }) => {
    await mockApi(page)
    await page.goto(OWNER_URL)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)

    const unpublish = await openGearPanel(page)
    await unpublish.tap()
    const dialog = page.getByRole('alertdialog', { name: 'Unpublish this trip?' })
    for (const name of ['Unpublish', 'Cancel']) {
      const box = (await dialog.getByRole('button', { name }).boundingBox())!
      expect(box.height, name).toBeGreaterThanOrEqual(44)
    }
  })
})

test('owner mode: the page behind the Unpublish dialog does not scroll', async ({ page }) => {
  await mockApi(page)
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto(OWNER_URL)
  const scrollY = () => page.evaluate(() => window.scrollY)

  const unpublish = await openGearPanel(page)
  await unpublish.click()
  const dialog = page.getByRole('alertdialog', { name: 'Unpublish this trip?' })
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()

  // Keys on a dialog button and the wheel over the backdrop leave the page in place.
  await page.keyboard.press('End')
  await page.keyboard.press('PageDown')
  await page.mouse.move(20, 20)
  await page.mouse.wheel(0, 800)
  await page.waitForTimeout(500)
  expect(await scrollY()).toBe(0)

  // With the dialog closed, the same wheel scrolls the page. The dialog
  // unlocks the page in an effect, a moment after it leaves the DOM, so the
  // wheel turns until the page moves.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 800)
      return scrollY()
    })
    .toBeGreaterThan(0)
})

test('owner mode: over the place map, the wheel and one finger scroll the edit dialog', async ({ page }) => {
  // The second card's photo, without a place of its own.
  const events = archived.events.map((event, i) => (i === 1 ? { ...event, coords: null } : event))
  await page.route('**/fixtures/sf-archived/data.json', (route) => route.fulfill({ json: { ...archived, events } }))
  await mockApi(page)
  await page.setViewportSize({ width: 1180, height: 720 })
  await page.goto(OWNER_URL)
  await page.locator('.card-nav').getByRole('button', { name: 'Next event' }).click()
  await page.getByRole('button', { name: 'Edit caption' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit caption' })
  const map = dialog.getByRole('region', { name: 'Map. Pan so the pin marks the place.' })

  // Playwright has no swipe in WebKit. What the browser may do with a finger is in the canvas's style.
  expect(await map.evaluate((canvas) => getComputedStyle(canvas).touchAction)).toBe('pan-x pan-y')

  await map.hover()
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 100)
      return dialog.evaluate((node) => node.scrollTop)
    })
    .toBeGreaterThan(100)
  await expect(dialog.getByRole('textbox', { name: 'Latitude' })).toHaveValue('')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('owner mode: the gear and its panel have 44 px controls on a phone', async ({ page }) => {
  await mockApi(page)
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto(OWNER_URL)

  const gear = page.getByRole('button', { name: 'Owner mode (on)' })
  await gear.click()
  const panel = page.locator('.owner-panel')
  const gearBox = (await gear.boundingBox())!
  expect((await panel.boundingBox())!.y).toBeGreaterThanOrEqual(gearBox.y + gearBox.height)
  for (const control of [
    gear,
    panel.getByLabel('Owner token'),
    panel.getByRole('button', { name: 'Save' }),
    panel.getByRole('button', { name: 'Sign out' }),
    panel.getByRole('button', { name: 'Re-publish' }),
    panel.getByRole('button', { name: 'Unpublish' }),
  ]) {
    const box = (await control.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
  }
})

test('owner mode: a whole minute is a new time in the desktop engines, whose pickers set seconds', async ({ page }) => {
  // The note was taken at 11:03:41. On the iPhone this value keeps the note's
  // seconds: `pickerSetsSeconds` (src/lib/tripTime.ts) asks for a CSS property
  // that Chromium and desktop WebKit do not know.
  const note = archived.events[8]!
  await mockApi(page)
  await page.goto(`${OWNER_URL}#e=${note.id}`)
  await page.getByRole('button', { name: 'Edit note' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit note' })
  const time = dialog.getByLabel('Time', { exact: true })
  await expect(time).toHaveValue('2026-06-26T11:03:41')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await time.fill('2026-06-26T11:03')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
})
