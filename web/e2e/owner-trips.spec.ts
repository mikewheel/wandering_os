import type { Page } from '@playwright/test'
import { formatTripDates } from '../src/lib/format'
import { expect, test } from './harness'

/**
 * The homepage in owner mode (PRD §9.7). With the owner token stored, the
 * atlas lists the trips friends do not see, from `GET /v1/trips` on the API
 * mocked at `/mock-api`, and each offers Re-publish. A visitor's homepage
 * sends the API nothing.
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

interface ApiCall {
  method: string
  path: string
  authorization: string | undefined
}

/**
 * Answers `GET /v1/trips` with the three trips, and a publish or a
 * `POST /v1/produce` with 202, and returns the list of calls.
 */
async function mockApi(page: Page): Promise<ApiCall[]> {
  const calls: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    calls.push({ method: request.method(), path, authorization: request.headers()['authorization'] })
    const body =
      request.method() === 'GET' && path === '/mock-api/v1/trips'
        ? { trips: [HELD, PUBLIC, HIDDEN] }
        : path === '/mock-api/v1/produce'
          ? { duplicate: false }
          : { tripId: HIDDEN.tripId, status: 'publishing' }
    await route.fulfill({
      status: request.method() === 'GET' ? 200 : 202,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })
  })
  return calls
}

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
  await expect(hidden.getByRole('status')).toHaveText('Re-publish accepted. The trip is being published.')
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([
    { method: 'POST', path: `/mock-api/v1/trips/${HIDDEN.tripId}/publish`, authorization: 'Bearer owner-secret' },
  ])
})

test('Re-publish of a held trip asks first, and Cancel sends nothing', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?api=/mock-api&token=owner-secret')
  const held = page.getByRole('region', { name: 'Hidden and held trips' }).getByRole('listitem').filter({
    hasText: HELD.name,
  })
  await expect(held.getByRole('button')).toHaveText(['Re-publish'])

  await held.getByRole('button', { name: 'Re-publish' }).click()
  const dialog = page.getByRole('alertdialog', { name: `Publish ${HELD.name} now?` })
  await expect(dialog).toContainText('It will show on the site while it is live.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([])

  await held.getByRole('button', { name: 'Re-publish' }).click()
  await dialog.getByRole('button', { name: 'Publish now' }).click()
  await expect(held.getByRole('status')).toHaveText('Re-publish accepted. The trip is being published.')
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([
    { method: 'POST', path: `/mock-api/v1/trips/${HELD.tripId}/publish`, authorization: 'Bearer owner-secret' },
  ])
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
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([
    { method: 'POST', path: '/mock-api/v1/produce', authorization: 'Bearer owner-secret' },
  ])
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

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
