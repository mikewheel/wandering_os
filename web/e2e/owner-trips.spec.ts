import type { Locator, Page } from '@playwright/test'
import { CONFIRM_DELAY_MS } from '../src/components/ConfirmDialog'
import { formatTripDates } from '../src/lib/format'
import { expect, test } from './harness'
import { NO_EVENT, readCall, type ApiCall } from './produce'

/**
 * The homepage in owner mode (PRD §9.7). With the owner token stored, the
 * atlas lists the trips friends do not see, from `GET /v1/trips` on the API
 * mocked at `/mock-api`, and each offers Re-publish, which asks first. A
 * visitor's homepage sends the API nothing.
 */

const HELD = {
  tripId: 'lisbon-jul-2026',
  name: 'Lisbon',
  startedAt: '2026-07-02T09:00:00.000Z',
  endedAt: null,
  status: 'live',
  withheld: 'held',
  holdReleasedAt: null,
}
const PUBLIC = {
  tripId: 'oakland-jun-2026',
  name: 'Oakland afternoon',
  startedAt: '2026-06-14T17:00:00.000Z',
  endedAt: '2026-06-14T23:00:00.000Z',
  status: 'archived',
  withheld: null,
  holdReleasedAt: null,
}
const HIDDEN = {
  tripId: 'porto-may-2026',
  name: 'Porto',
  startedAt: '2026-05-01T08:00:00.000Z',
  endedAt: '2026-05-04T20:00:00.000Z',
  status: 'archived',
  withheld: 'hidden',
  holdReleasedAt: null,
}

/**
 * Answers `GET /v1/trips` with the three trips, a publish with 202, and a
 * `POST /v1/produce` with 202, or with the API's 400 when it carries no
 * event. Returns the list of calls.
 */
async function mockApi(page: Page): Promise<ApiCall[]> {
  const calls: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const call = await readCall(route.request())
    calls.push(call)
    const answer =
      call.method === 'GET'
        ? { status: 200, body: { trips: [HELD, PUBLIC, HIDDEN] } }
        : call.event === null
          ? { status: 400, body: NO_EVENT }
          : call.event
            ? { status: 202, body: { duplicate: false } }
            : { status: 202, body: { tripId: HIDDEN.tripId, status: 'publishing' } }
    await route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
  })
  return calls
}

/** The held trip's row in the list. */
const heldRow = (page: Page): Locator =>
  page.getByRole('region', { name: 'Hidden and held trips' }).getByRole('listitem').filter({ hasText: HELD.name })
const heldQuestion = (page: Page): Locator => page.getByRole('alertdialog', { name: `Publish ${HELD.name} now?` })
const HELD_PUBLISH: ApiCall = {
  method: 'POST',
  path: `/mock-api/v1/trips/${HELD.tripId}/publish`,
  authorization: 'Bearer owner-secret',
}
const sent = (calls: ApiCall[]): ApiCall[] => calls.filter((call) => call.method !== 'GET')

test.beforeEach(async ({ page }) => {
  // The sample live trip has fixed dates; a trip silent for 6 h is not live.
  await page.clock.setFixedTime(new Date('2026-07-02T16:45:41.886Z'))
  // The site answers 404 for a missing atlas/data.json, where `vite preview`
  // serves index.html, so the page falls back to the committed fixture atlas.
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.continue()
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
})

test('the owner sees the hidden and held trips under the map, and re-publishes one', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?api=/mock-api&token=owner-secret')

  const list = page.getByRole('region', { name: 'Hidden and held trips' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  const held = list.getByRole('listitem').filter({ hasText: HELD.name })
  const hidden = list.getByRole('listitem').filter({ hasText: HIDDEN.name })
  await expect(held).toContainText('Held until it ends')
  await expect(hidden).toContainText('Hidden')
  await expect(list.getByText(PUBLIC.name)).toHaveCount(0)
  await expect(held.getByRole('link', { name: HELD.name })).toHaveAttribute('href', `?trip=trips/${HELD.tripId}`)
  await expect(hidden.getByRole('link', { name: HIDDEN.name })).toHaveAttribute(
    'href',
    `?trip=trips/${HIDDEN.tripId}`,
  )
  await expect(page.getByRole('button', { name: 'Owner mode (on)' })).toBeVisible()
  // The page keeps the token in browser storage and takes it off the address.
  await expect(page).not.toHaveURL(/token=/)
  expect(calls).toEqual([{ method: 'GET', path: '/mock-api/v1/trips', authorization: 'Bearer owner-secret' }])

  await hidden.getByRole('button', { name: 'Re-publish' }).click()
  const question = page.getByRole('alertdialog', { name: `Publish ${HIDDEN.name} now?` })
  await expect(question).toContainText('It will show on the site.')
  await question.getByRole('button', { name: 'Publish now' }).click()
  await expect(hidden.getByRole('status')).toHaveText('Re-publish accepted. The trip is being published.')
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([
    { method: 'POST', path: `/mock-api/v1/trips/${HIDDEN.tripId}/publish`, authorization: 'Bearer owner-secret' },
  ])
})

test('Re-publish of a held trip asks first, and Cancel sends nothing', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?api=/mock-api&token=owner-secret')
  await expect(heldRow(page).getByRole('button')).toHaveText(['Re-publish'])
  const republish = heldRow(page).getByRole('button', { name: 'Re-publish' })
  const dialog = heldQuestion(page)

  await republish.click()
  await expect(dialog).toContainText('the hold cannot be put back')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(republish).toBeFocused()
  expect(sent(calls)).toEqual([])

  await republish.click()
  await dialog.getByRole('button', { name: 'Publish now' }).click()
  await expect(heldRow(page).getByRole('status')).toHaveText('Re-publish accepted. The trip is being published.')
  await expect(dialog).toHaveCount(0)
  expect(sent(calls)).toEqual([HELD_PUBLISH])
})

test('the owner deletes a hidden trip from the list, after a confirmation that names it', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?api=/mock-api&token=owner-secret')
  const list = page.getByRole('region', { name: 'Hidden and held trips' })
  const hidden = list.getByRole('listitem').filter({ hasText: HIDDEN.name })
  await expect(hidden.getByRole('button')).toHaveText(['Re-publish', 'Delete…'])

  await hidden.getByRole('button', { name: 'Delete…' }).click()
  const dialog = page.getByRole('alertdialog', { name: `Delete ${HIDDEN.name}?` })
  const dates = formatTripDates(HIDDEN.startedAt, HIDDEN.endedAt)
  await expect(dialog.getByText(dates, { exact: true })).toBeVisible()
  await expect(dialog).toContainText('This cannot be undone.')
  await dialog.getByRole('button', { name: 'Delete trip' }).click()

  await expect(dialog).toHaveCount(0)
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list.getByRole('listitem')).toContainText(HELD.name)
  await expect(list.getByText(`${HIDDEN.name} (${dates}) is deleted. Its page goes within a minute.`)).toBeVisible()
  await expect(list.getByRole('heading', { name: 'Hidden and held trips' })).toBeFocused()
  expect(sent(calls)).toEqual([
    {
      method: 'POST',
      path: '/mock-api/v1/produce',
      authorization: 'Bearer owner-secret',
      event: expect.objectContaining({ type: 'trip_delete', tripId: HIDDEN.tripId }),
    },
  ])
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  test('a double-tap on Re-publish of a held trip leaves the question open and sends nothing', async ({ page }) => {
    const calls = await mockApi(page)
    await page.goto('/?api=/mock-api&token=owner-secret')
    const republish = heldRow(page).getByRole('button', { name: 'Re-publish' })
    const dialog = heldQuestion(page)
    const publishNow = dialog.getByRole('button', { name: 'Publish now' })

    // Scroll until the question opens with its confirm button over the button that asks.
    await republish.click()
    const over = (await publishNow.boundingBox())!
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    const under = (await republish.boundingBox())!
    await page.evaluate((by) => window.scrollBy(0, by), under.y - over.y)
    const shared = over.x + over.width - under.x
    expect(shared).toBeGreaterThan(2)
    const x = under.x + shared / 2
    const y = over.y + over.height / 2

    // The page's clock stands still, so the second tap comes in time on a slow machine too.
    await page.clock.pauseAt(new Date('2026-07-02T16:50:00.000Z'))
    await page.mouse.click(x, y)
    await expect(dialog).toBeVisible()
    await page.mouse.click(x, y)
    await page.clock.runFor(CONFIRM_DELAY_MS)
    await expect(publishNow).toBeEnabled()
    expect(sent(calls)).toEqual([])

    // A tap at the same place, once the button takes presses, publishes the trip.
    await page.mouse.click(x, y)
    await expect(dialog).toHaveCount(0)
    expect(sent(calls)).toEqual([HELD_PUBLISH])
  })

  test('the list sits between the map and the published trips, and its links and buttons are 44 px high', async ({
    page,
  }) => {
    await mockApi(page)
    await page.goto('/?api=/mock-api&token=owner-secret')

    const list = page.getByRole('region', { name: 'Hidden and held trips' })
    await expect(list.getByRole('listitem')).toHaveCount(2)
    const map = (await page.getByRole('region', { name: 'World map' }).boundingBox())!
    const listBox = (await list.boundingBox())!
    const panel = (await page.getByRole('complementary').boundingBox())!
    // Boxes can end on a fraction of a pixel.
    expect(listBox.y).toBeGreaterThanOrEqual(map.y + map.height - 1)
    expect(panel.y).toBeGreaterThanOrEqual(listBox.y + listBox.height - 1)

    for (const control of [
      list.getByRole('link', { name: HELD.name }),
      list.getByRole('link', { name: HIDDEN.name }),
      ...(await list.getByRole('button', { name: 'Re-publish' }).all()),
      list.getByRole('button', { name: 'Delete…' }),
    ]) {
      const box = (await control.boundingBox())!
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(375)
    }
  })

  test('the buttons of a trip go under its name when they would leave it too little room', async ({ page }) => {
    await mockApi(page)
    await page.goto('/?api=/mock-api&token=owner-secret')
    const list = page.getByRole('region', { name: 'Hidden and held trips' })
    await expect(list.getByRole('listitem')).toHaveCount(2)

    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 667 })
      for (const row of await list.getByRole('listitem').all()) {
        const name = (await row.locator('.atlas-row-main').boundingBox())!
        expect(name.width, `the name at ${width} px`).toBeGreaterThanOrEqual(140)
        for (const button of await row.getByRole('button').all()) {
          const box = (await button.boundingBox())!
          expect(box.x + box.width).toBeLessThanOrEqual(width)
          const beside = box.x >= name.x + name.width
          expect(beside || box.y >= name.y + name.height, `a button beside or under the name at ${width} px`).toBe(true)
        }
      }
    }
  })
})

test.describe('on a tablet', () => {
  // A row's Re-publish can lie under a question's Cancel here. On a phone the two are side by side.
  test.use({ viewport: { width: 820, height: 1106 }, hasTouch: true })

  test('a double-tap on Cancel does not publish the trip whose Re-publish lies under it', async ({ page }) => {
    const calls = await mockApi(page)
    await page.goto('/?api=/mock-api&token=owner-secret')
    const list = page.getByRole('region', { name: 'Hidden and held trips' })
    const other = list.getByRole('listitem').filter({ hasText: HIDDEN.name }).getByRole('button', { name: 'Re-publish' })
    const republish = heldRow(page).getByRole('button', { name: 'Re-publish' })
    const cancel = heldQuestion(page).getByRole('button', { name: 'Cancel' })

    // Scroll until the question's Cancel opens over the other trip's button.
    await republish.click()
    const over = (await cancel.boundingBox())!
    await cancel.click()
    await expect(heldQuestion(page)).toHaveCount(0)
    const under = (await other.boundingBox())!
    await page.evaluate((by) => window.scrollBy(0, by), under.y - over.y)
    await republish.click()
    const x = Math.max(over.x, under.x) + 10
    expect(x).toBeLessThan(Math.min(over.x + over.width, under.x + under.width))
    const y = over.y + over.height / 2
    await page.touchscreen.tap(x, y)
    await expect(heldQuestion(page)).toHaveCount(0)
    await page.touchscreen.tap(x, y)

    await expect(page.getByRole('alertdialog', { name: `Publish ${HIDDEN.name} now?` })).toBeVisible()
    expect(sent(calls)).toEqual([])
  })
})

test('a visitor sees the owner gear, and the homepage sends the API nothing', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?api=/mock-api')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Atlas')
  await expect(page.locator('section[aria-label="Trips"]').getByRole('link').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Owner mode' })).toBeVisible()
  // The list would ask as soon as the atlas shows; give a request time to arrive.
  await page.waitForTimeout(1_000)
  await expect(page.getByRole('region', { name: 'Hidden and held trips' })).toHaveCount(0)
  expect(calls).toEqual([])
})
