import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pixelsApart } from '../src/lib/place'
import { eventName } from '../src/lib/ownerRules'
import type { EvType, TripData } from '../src/types'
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
const live = JSON.parse(readFileSync(join(fixturesDir, 'sf-live', 'data.json'), 'utf8')) as TripData
/** Just after the last event of sf-live, which counts as live for 6 hours after it. */
const LIVE_NOW = Date.parse('2026-07-02T16:45:41.886Z')
const HIDDEN = {
  tripId: TRIP.id,
  name: TRIP.name,
  startedAt: archived.trip.startedAt,
  endedAt: archived.trip.endedAt,
  status: 'archived',
  withheld: 'hidden',
  holdReleasedAt: null,
}

/** The sample atlas, which the homepage shows. */
const atlas = JSON.parse(readFileSync(join(fixturesDir, 'atlas', 'data.json'), 'utf8')) as {
  strays: { eventId: string; type: EvType; t: string; text: string }[]
}
const { strays } = atlas
const HOME_URL = '/?api=/mock-api&token=owner-secret'

/** What owner mode makes of a 503 from `POST /v1/produce`. */
const BROKEN = 'HTTP 503 from the server. Trying again is safe.'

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

/** The place at the pin of the edit dialog's map. */
const pinnedPlace = (page: Page): Promise<[number, number]> =>
  page.evaluate(() => {
    const { map } = (window as unknown as { __wosPicker: { map: import('maplibre-gl').Map } }).__wosPicker
    return map.getCenter().toArray()
  })

/** The center of the trip's map, and whether the map is on its way to another place. */
const tripMap = (page: Page) =>
  page.evaluate(() => {
    const { map } = (window as unknown as { __wos: { map: import('maplibre-gl').Map } }).__wos
    return { center: map.getCenter().toArray(), moving: map.isMoving() }
  })

const scrollY = (page: Page) => page.evaluate(() => window.scrollY)
/** Turns the wheel over the page, or over `part` of it, until the page has scrolled. Over a map it zooms the map. */
const scrollsAgain = async (page: Page, part?: Locator) => {
  if (part) await part.hover()
  else await page.mouse.move(20, 300)
  const before = await scrollY(page)
  const turn = before > 0 ? -400 : 400
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, turn)
      return scrollY(page)
    })
    .not.toBe(before)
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
  const mark = gear.locator('.gear-dot')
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
  // The line is off the screen, so the gear has a mark.
  await gear.click()
  await expect(status).toHaveText('Hiding the trip…')
  await expect(status).not.toBeInViewport()
  await expect(gear).toHaveAccessibleDescription('Hiding the trip…')
  await expect(mark).toHaveClass(/is-running/)
  await scrollsAgain(page)
  await card.getByRole('button', { name: 'Next event' }).click()
  await expect(page.getByTestId('event-counter')).toHaveText(/^Event 2 /)
  await api.answer(503)
  await expect(status).toHaveText('Unpublish failed: HTTP 503')
  await expect(gear).toHaveAccessibleDescription('Unpublish failed: HTTP 503')
  await expect(mark).toHaveClass(/is-alert/)

  // The panel says it too, until the next request.
  await gear.click()
  await expect(status).toHaveText('')
  await expect(mark).toHaveClass('gear-dot')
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
  await page.goto(HOME_URL)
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
  await expect(row.getByRole('status')).toHaveText(`Delete failed: ${BROKEN}`)

  // The retry sends the same event, so an API that has it reads a duplicate.
  await row.getByRole('button', { name: 'Delete…' }).click()
  await question.getByRole('button', { name: 'Delete trip' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await expect(row.getByRole('button', { name: 'Deleting…' })).toBeFocused()

  // The row takes the focus along when it goes, and the page stays where the owner has scrolled to.
  const heading = list.getByRole('heading', { name: 'Hidden and held trips' })
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await expect(heading).not.toBeInViewport()
  await api.answer(202, { duplicate: false })
  await expect(row).toHaveCount(0)
  await expect(heading).toBeFocused()
  await expect(heading).not.toBeInViewport()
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
  await expect(page.getByTestId('republish-status')).toHaveText(`Delete failed: ${BROKEN}`)

  await deleteAndLeave()
  await api.answer(202, { duplicate: false })
  await expect(owner.getByRole('status')).toContainText("Deleted. The trip's page and its homepage entry go within a minute.")
  await expect(owner.getByRole('link', { name: 'Go to the homepage' })).toBeFocused()
  expect(api.calls).toHaveLength(2)
  expect(api.calls[1]).toEqual(api.calls[0])
})

test("a trip's page: an edit goes on after its dialog is closed, and a failed one comes back as it was left", async ({
  page,
}) => {
  const photo = archived.events[1]!
  const caption = 'Badge pickup at Moscone, with the lanyard counted twice.'
  const place: [number, number] = [-122.4058, 37.8024]
  const api = await heldApi(page)
  await page.goto(`${TRIP_URL}#e=${photo.id}`)
  const card = page.locator('.card-pane')
  const status = card.getByRole('status')
  const edit = card.getByRole('button', { name: 'Edit caption' })
  const form = page.getByRole('dialog', { name: 'Edit caption' })

  await edit.click()
  await form.getByRole('textbox', { name: 'Caption' }).fill(caption)
  await form.getByRole('textbox', { name: 'Latitude' }).fill(String(place[1]))
  await form.getByRole('textbox', { name: 'Longitude' }).fill(String(place[0]))
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(form).toHaveCount(0)
  await expect(edit).toBeFocused()
  await expect(status).toHaveText(`Saving ${eventName(photo)}…`)

  // The page can be used, and the button shows the request that runs in place of a new form.
  await scrollsAgain(page)
  await edit.click()
  await expect(form.getByRole('button', { name: 'Saving…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(form).toHaveCount(0)
  await card.getByRole('button', { name: 'Next event' }).click()
  await api.answer(503)
  await expect(status).toHaveText(`Edit of ${eventName(photo)} failed: ${BROKEN}`)

  // The form still has the text and the place, on its map too.
  await card.getByRole('button', { name: 'Previous event' }).click()
  await edit.click()
  await expect(status).toHaveText('')
  await expect(form.getByRole('alert')).toHaveText(`Edit failed: ${BROKEN}`)
  await expect(form.getByRole('textbox', { name: 'Caption' })).toHaveValue(caption)
  await expect(form.getByRole('textbox', { name: 'Latitude' })).toHaveValue(String(place[1]))
  expect(pixelsApart(await pinnedPlace(page), place, 14)).toBeLessThan(2)
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('button', { name: 'Close' }).click()
  await card.getByRole('button', { name: 'Next event' }).click()
  await api.answer(202, { duplicate: false })
  await expect(status).toHaveText('Saved. The public page updates within a minute.')
  await expect(page.getByTestId('event-counter')).toHaveText(/^Event 3 /)
  await card.getByRole('button', { name: 'Previous event' }).click()
  await expect(page.getByTestId('event-card')).toContainText(caption)
  expect(api.calls).toHaveLength(2)
  expect(api.calls[0]!.event).toMatchObject({
    type: 'event_edit',
    text: caption,
    meta: { targetEventId: photo.id, place: { lat: place[1], lon: place[0] } },
  })
  expect(api.calls[1]).toEqual(api.calls[0])
})

test("a trip's page: a far place saved from a closed dialog leaves the map where it is", async ({ page }) => {
  const api = await heldApi(page)
  await page.goto(`${TRIP_URL}#e=${archived.events[1]!.id}`)
  const card = page.locator('.card-pane')
  const form = page.getByRole('dialog', { name: 'Edit caption' })

  await card.getByRole('button', { name: 'Edit caption' }).click()
  // San Jose, south of what the map shows.
  await form.getByRole('textbox', { name: 'Latitude' }).fill('37.3382')
  await form.getByRole('textbox', { name: 'Longitude' }).fill('-121.8863')
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(form).toHaveCount(0)
  await expect.poll(async () => (await tripMap(page)).moving).toBe(false)
  const before = await tripMap(page)
  await api.answer(202, { duplicate: false })
  await expect(card.getByRole('status')).toHaveText('Saved. The public page updates within a minute.')
  expect(await tripMap(page)).toEqual(before)
})

test("a trip's page: a delete of the trip goes on after its question is closed, and the page stays where it was scrolled to", async ({
  page,
}) => {
  const api = await heldApi(page)
  await page.goto(TRIP_URL)
  const panel = page.locator('.owner-panel')
  const question = page.getByRole('alertdialog', { name: `Delete ${TRIP.name}?` })

  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  await panel.getByRole('button', { name: 'Delete trip…' }).click()
  await question.getByRole('button', { name: 'Delete trip' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await expect(panel.getByRole('button', { name: 'Deleting…' })).toBeFocused()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await api.answer(202, { duplicate: false })
  const home = panel.getByRole('link', { name: 'Go to the homepage' })
  await expect(home).toBeFocused()
  await expect(home).not.toBeInViewport()
  await expect(page.locator('.card-pane').getByRole('button')).toHaveText(['‹', '›'])
  expect(api.calls).toHaveLength(1)
})

test("a trip's page: a delete goes on after its question is closed, and the page stays where it was scrolled to", async ({
  page,
}) => {
  const photo = archived.events[1]!
  const api = await heldApi(page)
  await page.goto(`${TRIP_URL}#e=${photo.id}`)
  const card = page.getByTestId('event-card')
  const question = page.getByRole('alertdialog', { name: 'Delete this photo?' })

  await page.locator('.card-pane').getByRole('button', { name: 'Delete photo' }).click()
  await question.getByRole('button', { name: 'Delete' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: 'Delete photo' })).toBeFocused()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await expect(card).not.toBeInViewport()
  await api.answer(202, { duplicate: false })
  await expect(card).toBeFocused()
  await expect(card).not.toBeInViewport()
  await expect(card).not.toContainText(photo.text!)
  expect(api.calls).toHaveLength(1)
})

test("a trip's page: a delete asked in the edit dialog takes the dialog along, and comes back over it", async ({ page }) => {
  const photo = archived.events[1]!
  const api = await heldApi(page)
  await page.goto(`${TRIP_URL}#e=${photo.id}`)
  const card = page.locator('.card-pane')
  const status = card.getByRole('status')
  const form = page.getByRole('dialog', { name: 'Edit caption' })
  const question = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  const ask = async () => {
    await card.getByRole('button', { name: 'Edit caption' }).click()
    await form.getByRole('button', { name: 'Delete photo…' }).click()
  }

  await ask()
  await question.getByRole('button', { name: 'Delete' }).click()
  await question.getByRole('button', { name: 'Close' }).click()
  await expect(question).toHaveCount(0)
  await expect(form).toHaveCount(0)
  await expect(status).toHaveText(`Deleting ${eventName(photo)}…`)
  await api.answer(503)
  await expect(status).toHaveText(`Delete of ${eventName(photo)} failed: ${BROKEN}`)

  // A click reaches the question only when it lies over the form.
  await ask()
  await expect(question.getByRole('alert')).toHaveText(`Delete failed: ${BROKEN}`)
  await question.getByRole('button', { name: 'Cancel' }).click()
  await expect(question).toHaveCount(0)
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toHaveCount(0)
  await expect(status).toHaveText('')
  expect(api.calls).toHaveLength(1)
})

test("a trip's page: the card takes the focus once the button that opened a dialog has left with its event", async ({
  page,
}) => {
  const photo = live.events.at(-1)!
  const without = live.events.slice(0, -1)
  const api = await heldApi(page)
  let events = live.events
  await page.route('**/fixtures/sf-live/data.json', (route) => route.fulfill({ json: { ...live, events } }))
  await page.clock.install({ time: LIVE_NOW })
  await page.goto('/?trip=fixtures/sf-live&api=/mock-api&token=owner-secret')
  const card = page.locator('.card-pane')
  const shown = page.getByTestId('event-card')
  const status = card.getByRole('status')
  const counter = page.getByTestId('event-counter')
  const form = page.getByRole('dialog', { name: 'Edit caption' })
  await expect(counter).toHaveText(new RegExp(` / ${events.length}$`))
  await page.clock.pauseAt(LIVE_NOW + 60_000)
  // One poll, within the 35 s that a request has for its answer.
  const poll = async (next: TripData['events']) => {
    events = next
    await page.clock.runFor(30_000)
    await expect(counter).toHaveText(new RegExp(` / ${next.length}$`))
  }

  await card.getByRole('button', { name: 'Edit caption' }).click()
  await form.getByRole('textbox', { name: 'Caption' }).fill('Gulls on every table.')
  await form.getByRole('button', { name: 'Save' }).click()
  await poll(without)
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(form).toHaveCount(0)
  await expect(shown).toBeFocused()
  await expect(status).toHaveText(`Saving ${eventName(photo)}…`)
  await api.answer(503)
  await expect(status).toHaveText('')

  // The event comes back with a new button, which opens the form again and then leaves too.
  await poll(live.events)
  await expect(status).toHaveText(`Edit of ${eventName(photo)} failed: ${BROKEN}`)
  await card.getByRole('button', { name: 'Next event' }).click()
  await card.getByRole('button', { name: 'Edit caption' }).click()
  await poll(without)
  await poll(live.events)
  await form.getByRole('button', { name: 'Save' }).click()
  await api.answer(202, { duplicate: false })
  await expect(form).toHaveCount(0)
  await expect(shown).toBeFocused()
  await expect(status).toHaveText('Saved. The public page updates within a minute.')
})

test("a stray on the homepage: a delete asked in the popup goes on after both are closed, and the list says how it went", async ({
  page,
}) => {
  const photo = strays.find((s) => s.type === 'photo')!
  const api = await heldApi(page, { '/v1/trips': { trips: [] } })
  await page.goto(HOME_URL)
  const list = page.getByRole('region', { name: 'Stray captures' })
  const row = list.locator(`li[data-event-id="${photo.eventId}"]`)
  const line = list.locator('.atlas-stray-status')
  const popup = page.locator('.atlas-popup')
  const question = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  const confirmAndLeave = async () => {
    await question.getByRole('button', { name: 'Delete' }).click()
    await question.getByRole('button', { name: 'Close' }).click()
    await expect(question).toHaveCount(0)
  }

  await row.getByRole('button', { name: photo.text }).click()
  await popup.getByRole('button', { name: 'Delete photo' }).click()
  await confirmAndLeave()
  await expect(popup.getByText('Deleting…')).toBeVisible()
  await expect(line).toHaveText(`Deleting ${eventName(photo)}…`)
  // A tap beside the popup closes it.
  await page.getByRole('region', { name: 'Atlas map' }).click({ position: { x: 6, y: 80 } })
  await expect(popup).toHaveCount(0)
  await scrollsAgain(page, list)
  await api.answer(503)
  await expect(line).toHaveText(`Delete of ${eventName(photo)} failed: ${BROKEN}`)
  await expect(row.getByText(`Delete failed: ${BROKEN}`)).toBeVisible()

  // The button in the row leads back to the question, and the retry sends the same event.
  await row.getByRole('button', { name: 'Delete photo' }).click()
  await expect(question.getByRole('alert')).toHaveText(`Delete failed: ${BROKEN}`)
  await expect(line).toHaveText('')
  await confirmAndLeave()
  await expect(row.getByRole('button', { name: 'Delete photo' })).toBeFocused()

  // The row takes the focus along when it goes, and the page stays where the owner has scrolled to.
  await page.evaluate(() => window.scrollTo(0, 0))
  await api.answer(202, { duplicate: false })
  await expect(row).toHaveCount(0)
  await expect(line).toHaveText(`Deleted: ${eventName(photo)}. The public homepage drops it within two minutes.`)
  await expect(list.getByRole('heading', { name: 'Stray captures' })).toBeFocused()
  expect(await scrollY(page)).toBe(0)
  expect(api.calls).toHaveLength(2)
  expect(api.calls[0]!.event).toMatchObject({ type: 'event_delete', tripId: null, meta: { targetEventId: photo.eventId } })
  expect(api.calls[1]).toEqual(api.calls[0])
})

test('a stray on the homepage: an edit goes on after its dialog is closed, and a failed one comes back as it was left', async ({
  page,
}) => {
  const note = strays.find((s) => s.type === 'note')!
  const text = 'Oakland ferry dock, and the last boat out.'
  const whole = { eventId: note.eventId, tripId: null, type: 'note', text: note.text, edited: false, deleted: false }
  const api = await heldApi(page, { '/v1/trips': { trips: [] }, [`/v1/events/${note.eventId}`]: whole })
  await page.goto(HOME_URL)
  const list = page.getByRole('region', { name: 'Stray captures' })
  const row = list.locator(`li[data-event-id="${note.eventId}"]`)
  const line = list.locator('.atlas-stray-status')
  const edit = row.getByRole('button', { name: 'Edit note' })
  const form = page.getByRole('dialog', { name: 'Edit note' })

  await edit.click()
  await form.getByRole('textbox', { name: 'Note' }).fill(text)
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(form).toHaveCount(0)
  await expect(edit).toBeFocused()
  await expect(row.getByText('Saving…')).toBeVisible()
  await edit.click()
  await expect(form.getByRole('button', { name: 'Saving…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(form).toHaveCount(0)
  await api.answer(503)
  await expect(line).toHaveText(`Edit of ${eventName(note)} failed: ${BROKEN}`)

  await edit.click()
  await expect(form.getByRole('textbox', { name: 'Note' })).toHaveValue(text)
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('button', { name: 'Close' }).click()
  await api.answer(202, { duplicate: false })
  await expect(row).toContainText(text)
  await expect(row.getByRole('status')).toHaveText('Saved. The public homepage shows it within two minutes.')
  await expect(line).toHaveText(`Saved: ${eventName(note)}. The public homepage shows it within two minutes.`)
  expect(api.calls).toHaveLength(2)
  expect(api.calls[0]!.event).toMatchObject({ type: 'event_edit', tripId: null, text, meta: { targetEventId: note.eventId } })
  expect(api.calls[1]).toEqual(api.calls[0])
})

test('a stray on the homepage: the heading takes the focus once the button that opened a dialog has left with its stray', async ({
  page,
}) => {
  const note = strays.find((s) => s.type === 'note')!
  const without = strays.filter((s) => s !== note)
  const whole = { eventId: note.eventId, tripId: null, type: 'note', text: note.text, edited: false, deleted: false }
  const api = await heldApi(page, { '/v1/trips': { trips: [] }, [`/v1/events/${note.eventId}`]: whole })
  let listed = strays
  await page.route('**/atlas/data.json', (route) => route.fulfill({ json: { ...atlas, strays: listed } }))
  await page.clock.install({ time: LIVE_NOW })
  await page.goto(HOME_URL)
  const list = page.getByRole('region', { name: 'Stray captures' })
  const heading = list.getByRole('heading', { name: 'Stray captures' })
  const line = list.locator('.atlas-stray-status')
  const edit = list.locator(`li[data-event-id="${note.eventId}"]`).getByRole('button', { name: 'Edit note' })
  const form = page.getByRole('dialog', { name: 'Edit note' })
  await expect(list.getByRole('listitem')).toHaveCount(strays.length)
  await page.clock.pauseAt(LIVE_NOW + 60_000)
  // One poll, within the 35 s that a request has for its answer.
  const poll = async (next: typeof strays) => {
    listed = next
    await page.clock.runFor(30_000)
    await expect(list.getByRole('listitem')).toHaveCount(next.length)
  }

  await edit.click()
  await form.getByRole('textbox', { name: 'Note' }).fill('Oakland ferry dock, and the last boat out.')
  await form.getByRole('button', { name: 'Save' }).click()
  await poll(without)
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(form).toHaveCount(0)
  await expect(heading).toBeFocused()
  await expect(line).toHaveText(`Saving ${eventName(note)}…`)
  await expect(line).toBeInViewport()
  await api.answer(503)
  await expect(line).toHaveText('')

  // The stray comes back with a new button, which opens the form again and then leaves too.
  await poll(strays)
  await expect(line).toHaveText(`Edit of ${eventName(note)} failed: ${BROKEN}`)
  await edit.click()
  await poll(without)
  await poll(strays)
  await form.getByRole('button', { name: 'Save' }).click()
  await api.answer(202, { duplicate: false })
  await expect(form).toHaveCount(0)
  await expect(heading).toBeFocused()
})
