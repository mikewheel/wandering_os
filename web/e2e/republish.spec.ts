import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPUBLISH_LOOK_TIMES_MS } from '../src/lib/republish'
import type { TripData } from '../src/types'
import { expect, test } from './harness'

/**
 * The page of a trip that was unpublished. Its files have left the site, so
 * the page shows its load error, which offers the owner Re-publish. The API
 * is mocked at `/mock-api`, and the trip's files are served from the folder
 * the publisher writes them to once the test says the trip is published.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const archived = JSON.parse(readFileSync(join(fixturesDir, 'sf-archived', 'data.json'), 'utf8')) as TripData
const TRIP_ID = archived.trip.id
const TRIP_PAGE = `/?trip=trips/${TRIP_ID}`
const OWNER_PAGE = `${TRIP_PAGE}&api=/mock-api&token=owner-secret`
const PUBLISH_CALL = {
  method: 'POST',
  path: `/mock-api/v1/trips/${TRIP_ID}/publish`,
  authorization: 'Bearer owner-secret',
}
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  'The trip has not come back after 2 minutes. A trip with many photos can take longer to publish.'

/**
 * Serves the trip's files under /trips/<id>/ once `published` is set, and
 * answers 404 before that, as the site does for a hidden trip. Counts the
 * requests for data.json.
 */
async function hiddenTrip(page: Page) {
  const trip = { published: false, dataRequests: 0 }
  const folder = `/trips/${TRIP_ID}/`
  await page.route(
    (url) => url.pathname.startsWith(folder),
    (route) => {
      const file = new URL(route.request().url()).pathname.slice(folder.length)
      if (file === 'data.json') trip.dataRequests += 1
      return trip.published
        ? route.fulfill({ path: join(fixturesDir, 'sf-archived', file) })
        : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' })
    },
  )
  return trip
}

interface ApiCall {
  method: string
  path: string
  authorization: string | undefined
}

/** Answers every API request with `status` and `body`, and returns the list of calls. */
async function mockApi(
  page: Page,
  status = 202,
  body: object = { tripId: TRIP_ID, status: 'publishing' },
): Promise<ApiCall[]> {
  const calls: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const request = route.request()
    calls.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      authorization: request.headers()['authorization'],
    })
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  })
  return calls
}

/** Presses Tab until `target` has focus, as a keyboard user would. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 10; presses += 1) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((el) => el === document.activeElement)) return
  }
  throw new Error('Tab did not reach the control')
}

/** The question of Re-publish, on a page that does not know whether its trip is held. */
const question = (page: Page) => page.getByRole('alertdialog', { name: 'Publish this trip now?' })
/** Presses Re-publish and answers its question with Publish now. */
async function publishNow(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Re-publish' }).click()
  await question(page).getByRole('button', { name: 'Publish now' }).click()
}

const tripHeading = (page: Page) => page.getByRole('heading', { level: 1, name: archived.trip.name })

test('a hidden trip: the owner re-publishes it from its page, and it shows without a reload', async ({
  page,
}) => {
  const trip = await hiddenTrip(page)
  const calls = await mockApi(page)
  await page.goto(OWNER_PAGE)

  await expect(page.getByRole('alert')).toContainText(
    `Couldn't load “trips/${TRIP_ID}” — HTTP 404 for /trips/${TRIP_ID}/data.json`,
  )
  await expect(page.getByText('If you unpublished this trip, Re-publish brings it back.')).toBeVisible()
  const republish = page.getByRole('button', { name: 'Re-publish' })
  await expect(republish).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unpublish' })).toHaveCount(0)

  // A mark on this document, which a reload would lose.
  await page.evaluate(() => Object.assign(window, { beforeRepublish: true }))
  // The live region that announces the trip is on the page before the trip comes back.
  const announcer = page.getByTestId('trip-announcer')
  await expect(announcer).toHaveText('')
  await announcer.evaluate((el) => el.setAttribute('data-before-republish', ''))

  // The trip may still be live, so Re-publish asks; Cancel sends nothing.
  await republish.click()
  await expect(question(page)).toContainText('It will show on the site at once, even if it is still live.')
  await question(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(question(page)).toHaveCount(0)
  expect(calls).toEqual([])

  await publishNow(page)
  await expect(page.getByTestId('republish-status')).toHaveText(WAITING)
  await expect(question(page)).toHaveCount(0)
  expect(calls).toEqual([PUBLISH_CALL])

  // The page looks again on its own; the trip is published after the first look.
  await expect.poll(() => trip.dataRequests, { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  trip.published = true
  await expect(tripHeading(page)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('event-counter')).toHaveText(`Event 1 / ${archived.events.length}`)
  await expect(page).toHaveTitle(`${archived.trip.name} — Wandering OS`)
  await expect(announcer).toHaveText(`${archived.trip.name} is published again.`)
  await expect(announcer).toHaveAttribute('role', 'status')
  await expect(announcer).toHaveAttribute('data-before-republish', '')
  expect(await page.evaluate(() => 'beforeRepublish' in window)).toBe(true)
  expect(calls).toEqual([PUBLISH_CALL])
})

test('a hidden trip: a visitor sees the failure and the gear, and no Re-publish', async ({ page }) => {
  await hiddenTrip(page)
  const calls = await mockApi(page)
  await page.goto(`${TRIP_PAGE}&api=/mock-api`)

  const alert = page.getByRole('alert')
  await expect(alert).toContainText(`Couldn't load “trips/${TRIP_ID}”`)
  await expect(alert).toContainText('Reload the page to try again, or see all trips.')
  await expect(alert.getByRole('link')).toHaveAttribute('href', '/')
  await expect(page.getByRole('button', { name: 'Owner mode' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Re-publish' })).toHaveCount(0)
  await expect(page.getByText(/Re-publish|unpublished/)).toHaveCount(0)
  expect(calls).toEqual([])
})

test('a hidden trip: an owner pastes the token in the gear and re-publishes, all by keyboard', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', "WebKit's Tab key skips buttons, as Safari's does by default")
  await hiddenTrip(page)
  const calls = await mockApi(page)
  await page.goto(`${TRIP_PAGE}&api=/mock-api`)

  const gear = page.getByRole('button', { name: 'Owner mode' })
  await tabTo(page, gear)
  await page.keyboard.press('Enter')
  const field = page.getByLabel('Owner token')
  await tabTo(page, field)
  // Escape closes the panel, and focus goes back to the gear.
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(gear).toBeFocused()
  await page.keyboard.press('Enter')
  await tabTo(page, field)
  await page.keyboard.type('owner-secret')
  await page.keyboard.press('Enter')
  await expect(field).toHaveCount(0)
  await expect(gear).toBeFocused()

  const republish = page.getByRole('button', { name: 'Re-publish' })
  await tabTo(page, republish)
  await page.keyboard.press('Enter')
  await expect(question(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
  const confirmButton = question(page).getByRole('button', { name: 'Publish now' })
  await page.keyboard.press('Shift+Tab')
  await expect(confirmButton).toBeFocused()
  await expect(confirmButton).toBeEnabled()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('republish-status')).toHaveText(WAITING)
  await expect(republish).toBeFocused()
  expect(calls).toEqual([PUBLISH_CALL])
})

test("a hidden trip: a refused Re-publish shows the API's error until the next press", async ({
  page,
}) => {
  await page.clock.install()
  await hiddenTrip(page)
  const calls = await mockApi(page, 404, { error: `no trip ${TRIP_ID}` })
  await page.goto(OWNER_PAGE)

  await publishNow(page)
  await expect(question(page).getByRole('alert')).toHaveText(`Publish failed: no trip ${TRIP_ID}`)
  await question(page).getByRole('button', { name: 'Cancel' }).click()
  const status = page.getByTestId('republish-status')
  await expect(status).toHaveText(`Publish failed: no trip ${TRIP_ID}`)
  await expect(page.locator('.load-error-owner').getByRole('status')).toHaveCount(1)
  await page.clock.fastForward(60_000)
  await expect(status).toHaveText(`Publish failed: no trip ${TRIP_ID}`)
  expect(calls).toEqual([PUBLISH_CALL])
})

test('a hidden trip: after two minutes the page says so, and Try again looks again without another publish', async ({
  page,
}) => {
  // The page's own timers run on this clock, so the test moves it on.
  await page.clock.install()
  const trip = await hiddenTrip(page)
  const calls = await mockApi(page)
  await page.goto(OWNER_PAGE)
  await publishNow(page)
  const status = page.getByTestId('republish-status')
  await expect(status).toHaveText(WAITING)

  // Every look finds no trip.
  const tryAgain = page.getByRole('button', { name: 'Try again' })
  await expect(async () => {
    await page.clock.fastForward(20_000)
    await expect(tryAgain).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 60_000 })
  await expect(status).toHaveText(GAVE_UP)
  await expect(page.getByRole('button', { name: 'Re-publish' })).toBeVisible()
  await expect.poll(() => trip.dataRequests).toBe(1 + REPUBLISH_LOOK_TIMES_MS.length)

  // The publisher finishes after the page has stopped looking.
  trip.published = true
  await tryAgain.click()
  await expect(status).toHaveText(WAITING)
  await expect(tryAgain).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Re-publish' })).toBeFocused()
  await expect(async () => {
    await page.clock.fastForward(5_000)
    await expect(tripHeading(page)).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 30_000 })
  expect(calls).toEqual([PUBLISH_CALL])
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  test('a hidden trip: the gear, its panel and Re-publish are 44 px high and on screen', async ({
    page,
  }) => {
    await hiddenTrip(page)
    await mockApi(page)
    await page.goto(OWNER_PAGE)

    const gear = page.getByRole('button', { name: 'Owner mode (on)' })
    const republish = page.getByRole('button', { name: 'Re-publish' })
    await expect(republish).toBeVisible()
    await gear.click()
    const panel = page.locator('.owner-panel')
    const gearBox = (await gear.boundingBox())!
    expect((await panel.boundingBox())!.y).toBeGreaterThanOrEqual(gearBox.y + gearBox.height)
    for (const control of [
      gear,
      republish,
      panel.getByLabel('Owner token'),
      panel.getByRole('button', { name: 'Save' }),
      panel.getByRole('button', { name: 'Sign out' }),
    ]) {
      const box = (await control.boundingBox())!
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(375)
    }
  })
})

test('a fixture that fails to load keeps the plain error, without owner mode', async ({ page }) => {
  await page.route('**/fixtures/no-such-trip/**', (route) => route.fulfill({ status: 404 }))
  await page.goto('/?trip=fixtures/no-such-trip&api=/mock-api&token=owner-secret')

  await expect(page.getByRole('alert')).toContainText("Couldn't load “fixtures/no-such-trip”")
  await expect(page.getByRole('button')).toHaveCount(0)
})
