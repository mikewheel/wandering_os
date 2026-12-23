import type { Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TripData } from '../src/types'
import { expect, test } from './harness'
import { readCall, type ApiCall } from './produce'

/**
 * Dialogs of owner mode that are closed while their request runs, as on a
 * weak connection. The request goes on, the page behind can be used, and says
 * what is running and how it went. The API at `/mock-api` answers a request
 * that changes something once the test says how.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const archived = JSON.parse(readFileSync(join(fixturesDir, 'sf-archived', 'data.json'), 'utf8')) as TripData
const TRIP = { id: archived.trip.id, name: archived.trip.name }
const TRIP_URL = '/?trip=fixtures/sf-archived&api=/mock-api&token=owner-secret'
const HIDDEN = {
  tripId: TRIP.id,
  name: TRIP.name,
  startedAt: archived.trip.startedAt,
  endedAt: archived.trip.endedAt,
  status: 'archived',
  withheld: 'hidden',
  holdReleasedAt: null,
}

const DELETE_FAILED = 'Delete failed: HTTP 503 from the server. Trying again is safe.'

/** Mocks the API: `reads` are the bodies of its GET answers by path. The rest waits for `answer`. */
async function heldApi(page: Page, reads: Record<string, object> = {}) {
  const calls: ApiCall[] = []
  const waiting: ((answer: { status: number; json: object } | null) => void)[] = []
  await page.route('**/mock-api/**', async (route) => {
    const call = await readCall(route.request())
    if (call.method === 'GET') {
      const body = reads[call.path.replace('/mock-api', '')]
      return route.fulfill({ status: body ? 200 : 404, json: body ?? { error: 'not found' } })
    }
    calls.push(call)
    const answer = await new Promise<{ status: number; json: object } | null>((resolve) => waiting.push(resolve))
    return answer ? route.fulfill(answer) : route.abort()
  })
  return {
    /** The requests that change something, in the order they arrived. */
    calls,
    /** Answers the oldest request that waits. */
    answer: async (status: number, json: object = {}) => {
      await expect.poll(() => waiting.length).toBeGreaterThan(0)
      waiting.shift()!({ status, json })
    },
  }
}

const scrollY = (page: Page) => page.evaluate(() => window.scrollY)
/** Turns the wheel over the page until it has scrolled. */
const scrollsAgain = async (page: Page) => {
  await page.mouse.move(20, 300)
  const before = await scrollY(page)
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 400)
      return scrollY(page)
    })
    .toBeGreaterThan(before)
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  // The site answers 404 for a missing file, where `vite preview` serves index.html.
  await page.route(/\/(atlas\/data\.json|trips\/)/, (route) =>
    route.request().url().includes('/fixtures/')
      ? route.fallback()
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
})

test("a trip's page: Unpublish goes on after its question is closed, and the page says how it went", async ({ page }) => {
  const api = await heldApi(page)
  await page.goto(TRIP_URL)
  const gear = page.getByRole('button', { name: 'Owner mode (on)' })
  const panel = page.locator('.owner-panel')
  const question = page.getByRole('alertdialog', { name: 'Unpublish this trip?' })
  const card = page.locator('.card-pane')
  const status = card.getByRole('status')

  await gear.click()
  await panel.getByRole('button', { name: 'Unpublish' }).click()
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await question.getByRole('button', { name: 'Unpublish' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await expect(question).toHaveCount(0)

  // The button says that the request runs, and no button sends another.
  const hiding = panel.getByRole('button', { name: 'Hiding…' })
  await expect(hiding).toBeFocused()
  await expect(panel.locator('.owner-trip-admin button')).toHaveText(['Re-publish', 'Hiding…', 'Delete trip…'])
  for (const button of await panel.locator('.owner-trip-admin button').all()) await button.click({ force: true })
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(api.calls).toHaveLength(1)

  // With the panel closed, the page can be read, and its status line speaks for the request.
  await gear.click()
  await expect(status).toHaveText('Hiding the trip…')
  await scrollsAgain(page)
  await card.getByRole('button', { name: 'Next event' }).click()
  await expect(page.getByTestId('event-counter')).toHaveText(/^Event 2 /)
  await api.answer(503)
  await expect(status).toHaveText('Unpublish failed: HTTP 503')

  // The panel says it too, until the next request.
  await gear.click()
  await expect(status).toHaveText('')
  await expect(panel.getByRole('status')).toHaveText('Unpublish failed: HTTP 503')
  await panel.getByRole('button', { name: 'Unpublish' }).click()
  await question.getByRole('button', { name: 'Unpublish' }).click()
  await expect(question.getByRole('button', { name: 'Hiding…' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(question).toHaveCount(0)
  await api.answer(202, { tripId: TRIP.id, status: 'hidden' })
  await expect(panel.getByRole('status')).toHaveText(
    'Unpublished — hidden from the web and MCP. Re-publish brings it back.',
  )
  const hide = { method: 'DELETE', path: `/mock-api/v1/trips/${TRIP.id}`, authorization: 'Bearer owner-secret' }
  expect(api.calls).toEqual([hide, hide])
})

test('the list of hidden trips: a delete goes on after its question is closed, and the row says how it went', async ({
  page,
}) => {
  const api = await heldApi(page, { '/v1/trips': { trips: [HIDDEN] } })
  await page.goto('/?api=/mock-api&token=owner-secret')
  const list = page.getByRole('region', { name: 'Hidden and held trips' })
  const row = list.getByRole('listitem')
  const question = page.getByRole('alertdialog', { name: `Delete ${TRIP.name}?` })

  await row.getByRole('button', { name: 'Delete…' }).click()
  await question.getByRole('button', { name: 'Delete trip' }).click()
  await expect(question.getByRole('button', { name: 'Close' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(question).toHaveCount(0)
  await expect(row.getByRole('button')).toHaveText(['Re-publish', 'Deleting…'])
  for (const button of await row.getByRole('button').all()) await button.click({ force: true })
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await scrollsAgain(page)
  await api.answer(503)
  await expect(row.getByRole('status')).toHaveText(DELETE_FAILED)

  // The retry sends the same event, so an API that has it reads a duplicate.
  await row.getByRole('button', { name: 'Delete…' }).click()
  await question.getByRole('button', { name: 'Delete trip' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await api.answer(202, { duplicate: false })
  await expect(row).toHaveCount(0)
  await expect(list.getByRole('status')).toContainText(`${TRIP.name} (`)
  await expect(list.getByRole('status')).toContainText('is deleted. Its page goes within a minute.')
  expect(api.calls).toHaveLength(2)
  expect(api.calls[0]!.event).toMatchObject({ type: 'trip_delete', tripId: TRIP.id })
  expect(api.calls[1]).toEqual(api.calls[0])
})

test("a hidden trip's page: a delete goes on after its question is closed, and the page says how it went", async ({
  page,
}) => {
  const api = await heldApi(page, { [`/v1/trips/${TRIP.id}`]: HIDDEN })
  await page.goto(`/?trip=trips/${TRIP.id}&api=/mock-api&token=owner-secret`)
  const owner = page.locator('.load-error-owner')
  const question = page.getByRole('alertdialog', { name: `Delete ${TRIP.name}?` })
  const deleteAndLeave = async () => {
    await owner.getByRole('button', { name: 'Delete trip…' }).click()
    await question.getByRole('button', { name: 'Delete trip' }).click()
    await question.getByRole('button', { name: 'Close' }).click()
    await expect(question).toHaveCount(0)
    await expect(owner.getByRole('button', { name: 'Deleting…' })).toBeFocused()
  }

  await deleteAndLeave()
  await api.answer(503)
  await expect(page.getByTestId('republish-status')).toHaveText(DELETE_FAILED)

  await deleteAndLeave()
  await api.answer(202, { duplicate: false })
  await expect(owner.getByRole('status')).toContainText("Deleted. The trip's page and its homepage entry go within a minute.")
  await expect(owner.getByRole('link', { name: 'Go to the homepage' })).toBeFocused()
  expect(api.calls).toHaveLength(2)
  expect(api.calls[1]).toEqual(api.calls[0])
})
