import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIRM_DELAY_MS } from '../src/components/ConfirmDialog'
import { OVERLAY_TTL_MS } from '../src/lib/ownerChanges'
import type { TripData } from '../src/types'
import { expect, test } from './harness'
import { NO_EVENT, readCall, type ApiCall } from './produce'

/**
 * Owner mode against a mocked API. `?api=/mock-api` keeps the requests on the
 * preview server's origin, where `page.route` answers them, and `?token=` signs
 * in the way the iPhone app's Blog tab does.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const archived = JSON.parse(readFileSync(join(fixturesDir, 'sf-archived', 'data.json'), 'utf8')) as TripData

const OWNER_URL = '/?trip=fixtures/sf-archived&api=/mock-api&token=owner-secret'

/** The delete of the page's trip, as the mocked API gets it. */
const TRIP_DELETE_CALL = {
  method: 'POST',
  path: '/mock-api/v1/produce',
  authorization: 'Bearer owner-secret',
  event: expect.objectContaining({ type: 'trip_delete', tripId: archived.trip.id }),
}

/**
 * Answers every API request with 202, or with the API's 400 when a
 * `POST /v1/produce` carries no event, and returns the list of calls.
 */
async function mockApi(page: Page): Promise<ApiCall[]> {
  const calls: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const call = await readCall(route.request())
    calls.push(call)
    const answer =
      call.event === null
        ? { status: 400, body: NO_EVENT }
        : { status: 202, body: { tripId: archived.trip.id, status: 'hidden' } }
    await route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
  })
  return calls
}

/** Opens the gear panel and returns its Unpublish button. */
async function openGearPanel(page: Page) {
  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  return page.locator('.owner-panel').getByRole('button', { name: 'Unpublish' })
}

async function middleOf(button: Locator): Promise<{ x: number; y: number }> {
  const box = (await button.boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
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

test('owner mode: Delete trip… asks first, sends one trip_delete, and links to the homepage', async ({ page }) => {
  const calls = await mockApi(page)
  // The homepage the link leads to shows the committed fixture atlas.
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.continue()
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
  await page.goto(OWNER_URL)
  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  const panel = page.locator('.owner-panel')
  const remove = panel.getByRole('button', { name: 'Delete trip…' })

  await remove.click()
  const dialog = page.getByRole('alertdialog', { name: `Delete ${archived.trip.name}?` })
  await expect(dialog).toContainText('Its page, its homepage entry and its answers in MCP go.')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(remove).toBeFocused()
  expect(calls).toEqual([])

  await remove.click()
  await dialog.getByRole('button', { name: 'Delete trip' }).click()
  const deleted = panel.getByRole('status')
  await expect(deleted).toHaveText(
    "Deleted. The trip's page and its homepage entry go within a minute. Go to the homepage",
  )
  await expect(panel.getByRole('button', { name: 'Re-publish' })).toHaveCount(0)
  expect(calls).toEqual([TRIP_DELETE_CALL])

  await deleted.getByRole('link', { name: 'Go to the homepage' }).click()
  await expect(page).toHaveURL(/\/\?api=%2Fmock-api$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Atlas')
})

const deleteQuestion = (page: Page) => page.getByRole('alertdialog', { name: `Delete ${archived.trip.name}?` })
const deleteConfirm = (page: Page) => deleteQuestion(page).getByRole('button', { name: 'Delete trip' })

test('owner mode: once the trip is deleted its page stays to read, and asks for data.json no more', async ({ page }) => {
  const caption = 'Badge pickup at Moscone, with the lanyard counted twice.'
  await page.clock.install()
  await mockApi(page)
  let loads = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/fixtures/sf-archived/data.json') loads += 1
  })
  await page.goto(`${OWNER_URL}#e=${archived.events[1]!.id}`)
  await page.getByRole('button', { name: 'Edit caption' }).click()
  await page.getByRole('textbox', { name: 'Caption' }).fill(caption)
  await page.getByRole('button', { name: 'Save' }).click()
  const card = page.locator('.card-pane')
  await expect(card).toContainText('updating the public page…')

  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  await page.locator('.owner-panel').getByRole('button', { name: 'Delete trip…' }).click()
  await deleteConfirm(page).click()
  await expect(page.locator('.owner-panel').getByRole('status')).toContainText('Deleted.')
  await expect(card.getByRole('button')).toHaveText(['‹', '›'])
  await expect(card.getByRole('status')).toHaveCount(0)

  // The edit was waiting for a file that no publish will write now.
  const before = loads
  await page.clock.runFor(OVERLAY_TTL_MS)
  await expect(card).not.toContainText('The public page')
  expect(loads).toBe(before)
  await expect(card).toContainText(caption)
  await card.getByRole('button', { name: 'Next event' }).click()
  await expect(card).toContainText(archived.events[2]!.text!)
})

/**
 * Opens the gear panel in a window of the height at which the question of
 * Delete trip… opens with its confirm button over the button that asks, and
 * returns the middle of both. The dialog is centred in the window.
 */
async function askUnderPointer(page: Page): Promise<{ x: number; y: number }> {
  await page.setViewportSize({ width: 393, height: 740 })
  await page.goto(OWNER_URL)
  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  const remove = page.locator('.owner-panel').getByRole('button', { name: 'Delete trip…' })
  await remove.click()
  const below = (await middleOf(deleteConfirm(page))).y - (await middleOf(remove)).y
  await deleteQuestion(page).getByRole('button', { name: 'Cancel' }).click()
  await page.setViewportSize({ width: 393, height: Math.round(740 - 2 * below) })
  return middleOf(remove)
}

test('owner mode: a double-click on Delete trip… leaves the question open and sends nothing', async ({ page }) => {
  const calls = await mockApi(page)
  const { x, y } = await askUnderPointer(page)
  await page.mouse.dblclick(x, y)
  await expect(deleteConfirm(page)).toBeEnabled()
  expect(calls).toEqual([])

  // A press at the same place, once the button takes presses, deletes the trip.
  await page.mouse.click(x, y)
  await expect(deleteQuestion(page)).toHaveCount(0)
  expect(calls).toEqual([TRIP_DELETE_CALL])
})

test('owner mode: a slow double-click on Delete trip…, whose second press ends after the half second, sends nothing', async ({
  page,
}) => {
  await page.clock.install()
  const calls = await mockApi(page)
  const { x, y } = await askUnderPointer(page)

  // The page's clock moves only when the test moves it, whatever the machine's speed.
  await page.clock.pauseAt(new Date(Date.now() + 60_000))
  await page.mouse.click(x, y)
  await expect(deleteQuestion(page)).toBeVisible()
  await page.clock.runFor(CONFIRM_DELAY_MS - 20)
  await page.mouse.down()
  await page.clock.runFor(100)
  await page.mouse.up()
  await page.clock.runFor(CONFIRM_DELAY_MS)
  await expect(deleteConfirm(page)).toBeEnabled()
  expect(calls).toEqual([])
})

for (const key of ['Enter', 'Space']) {
  test(`owner mode: ${key} held down on Delete trip sends nothing, and a new press deletes the trip`, async ({ page }) => {
    await page.clock.install()
    const calls = await mockApi(page)
    await page.goto(OWNER_URL)
    await page.getByRole('button', { name: 'Owner mode (on)' }).click()
    await page.clock.pauseAt(new Date(Date.now() + 60_000))
    await page.locator('.owner-panel').getByRole('button', { name: 'Delete trip…' }).click()
    await deleteConfirm(page).focus()

    // The key goes down within the half second. Each `down` of a key that is down is a repeat.
    await page.keyboard.down(key)
    await page.clock.runFor(CONFIRM_DELAY_MS)
    for (let repeats = 0; repeats < 3; repeats += 1) await page.keyboard.down(key)
    await page.keyboard.up(key)
    await page.clock.runFor(CONFIRM_DELAY_MS)
    await expect(deleteConfirm(page)).toBeEnabled()
    expect(calls).toEqual([])

    await page.keyboard.press(key)
    await expect(deleteQuestion(page)).toHaveCount(0)
    expect(calls).toEqual([TRIP_DELETE_CALL])
  })
}

test.describe('on a page that is busy when the question opens', () => {
  test.use({ hasTouch: true })

  test('owner mode: a quick double press on Delete trip… sends nothing', async ({ page, browserName }) => {
    const calls = await mockApi(page)
    const { x, y } = await askUnderPointer(page)

    // The first press opens the question, and then the page answers nothing for longer than the half second.
    await page.evaluate((ms) => {
      const work = () => {
        const end = performance.now() + ms
        while (performance.now() < end);
      }
      addEventListener('click', work, { once: true })
    }, CONFIRM_DELAY_MS + 200)
    // The second press waits for the page: a tap in Chromium, and a click in WebKit.
    const press = () => (browserName === 'chromium' ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
    const first = press()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await Promise.all([first, press()])

    await expect(deleteConfirm(page)).toBeEnabled()
    expect(calls).toEqual([])
  })
})

test.describe('on a phone held sideways', () => {
  // The question's Cancel can open over the gear panel's Re-publish here.
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true })

  test('owner mode: after an Unpublish, a double-tap on Cancel does not publish the trip again', async ({ page }) => {
    const calls = await mockApi(page)
    await page.goto(OWNER_URL)
    await (await openGearPanel(page)).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Unpublish' }).click()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    const panel = page.locator('.owner-panel')
    const republish = panel.getByRole('button', { name: 'Re-publish' })
    const remove = panel.getByRole('button', { name: 'Delete trip…' })
    const cancel = deleteQuestion(page).getByRole('button', { name: 'Cancel' })

    // Scroll until the question's Cancel opens over Re-publish.
    await remove.click()
    const over = (await cancel.boundingBox())!
    await cancel.click()
    await expect(deleteQuestion(page)).toHaveCount(0)
    const under = (await republish.boundingBox())!
    await page.evaluate((by) => window.scrollBy(0, by), under.y - over.y)
    await remove.click()
    const left = Math.max(over.x, under.x)
    const right = Math.min(over.x + over.width, under.x + under.width)
    expect(right - left).toBeGreaterThan(10)
    const x = (left + right) / 2
    const y = over.y + over.height / 2
    await page.touchscreen.tap(x, y)
    await expect(deleteQuestion(page)).toHaveCount(0)
    await page.touchscreen.tap(x, y)

    await expect(page.getByRole('alertdialog', { name: `Publish ${archived.trip.name} now?` })).toBeVisible()
    expect(calls.map((call) => call.method)).toEqual(['DELETE'])
  })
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
    panel.getByRole('button', { name: 'Delete trip…' }),
  ]) {
    const box = (await control.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
  }

  // The link that takes the place of the trip's buttons after a delete.
  await panel.getByRole('button', { name: 'Delete trip…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete trip' }).click()
  const home = panel.getByRole('link', { name: 'Go to the homepage' })
  await expect(home).toBeFocused()
  expect((await home.boundingBox())!.height).toBeGreaterThanOrEqual(44)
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
