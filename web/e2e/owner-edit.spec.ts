import type { Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pixelsApart } from '../src/lib/place'
import { SECOND_FINGER_MS } from '../src/lib/touchHint'
import type { TripData } from '../src/types'
import { expect, test } from './harness'
import { NO_EVENT, producedEvent, type Envelope } from './produce'
import { serveTiles } from './tiles'

/**
 * Editing and deleting events from owner mode, against a mocked API and a
 * data.json the test publishes by hand. `?api=/mock-api` keeps the requests
 * on the preview server's origin, where `page.route` answers them.
 *
 * sf-archived has 16 cards; card 2 is a photo with a place of its own, card 3
 * a note, card 7 a photo whose caption asks the bot something, card 8 the
 * bot's reply, and card 9 a note taken at 11:03:41 trip time (UTC−07:00).
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const readTrip = (slug: string) =>
  JSON.parse(readFileSync(join(fixturesDir, slug, 'data.json'), 'utf8')) as TripData
const archived = readTrip('sf-archived')
const live = readTrip('sf-live')

const OWNER_URL = '/?trip=fixtures/sf-archived&api=/mock-api&token=owner-secret'
const START = archived.events[0]!
const PHOTO = archived.events[1]!
const NOTE = archived.events[2]!
const QUESTION = archived.events[6]!
const REPLY = archived.events[7]!
const FERRY = archived.events[8]!
const CARDS = archived.events.length

interface Sent {
  authorization: string | undefined
  /** Null for a form that the API finds no event in. */
  envelope: Envelope | null
}

/**
 * Answers `POST /v1/produce` with `answer` (a 202 by default) and returns the
 * list of requests. A form the API finds no event in gets its 400.
 */
async function mockProduce(
  page: Page,
  answer: () => { status: number; body: unknown } = () => ({ status: 202, body: { duplicate: false } }),
): Promise<Sent[]> {
  const sent: Sent[] = []
  await page.route('**/mock-api/v1/produce', async (route) => {
    const request = route.request()
    const envelope = await producedEvent(request)
    sent.push({ authorization: request.headers()['authorization'], envelope })
    const { status, body: reply } = envelope ? answer() : { status: 400, body: NO_EVENT }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(reply) })
  })
  return sent
}

/** Serves the trip's data.json: the fixture, then `next` once `publish` is called. */
async function servePublished(page: Page, next: TripData): Promise<{ publish: () => void }> {
  let current = archived
  await page.route('**/fixtures/sf-archived/data.json', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(current) }),
  )
  return {
    publish: () => {
      current = next
    },
  }
}

const withEvents = (events: TripData['events'], change: Partial<TripData> = {}): TripData => ({
  ...archived,
  ...change,
  events,
})

const counter = (page: Page) => page.getByTestId('event-counter')
const card = (page: Page) => page.getByTestId('event-card')
const ownerStatus = (page: Page) => page.locator('.card-pane').getByRole('status')
const markers = (page: Page) => page.locator('.wos-marker')

/** How many points the map's route line has now. */
const routeLength = (page: Page) =>
  page.evaluate(async () => {
    const map = (window as unknown as { __wos: { map: import('maplibre-gl').Map } }).__wos.map
    const source = map.getSource('wos-route') as import('maplibre-gl').GeoJSONSource | undefined
    const data = (await source?.getData()) as { geometry?: { coordinates: unknown[] } } | undefined
    return data?.geometry?.coordinates.length ?? -1
  })

/** How many stays the map's stays source holds now. */
const stayCount = (page: Page) =>
  page.evaluate(async () => {
    const map = (window as unknown as { __wos: { map: import('maplibre-gl').Map } }).__wos.map
    const source = map.getSource('wos-stays') as import('maplibre-gl').GeoJSONSource | undefined
    const data = (await source?.getData()) as { features?: unknown[] } | undefined
    return data?.features?.length ?? -1
  })

/** Opens the trip and moves to card `n` with the card's Next button. */
async function openCard(page: Page, n: number, url = OWNER_URL) {
  await page.goto(url)
  await expect(counter(page)).toHaveText(`Event 1 / ${CARDS}`)
  for (let i = 2; i <= n; i += 1) {
    await page.locator('.card-nav').getByRole('button', { name: 'Next event' }).click()
    await expect(counter(page)).toHaveText(`Event ${i} / ${CARDS}`)
  }
}

test('owner mode: an edited caption shows at once and settles when the public page has it', async ({ page }) => {
  const caption = 'Badge pickup at Moscone, with the lanyard counted twice.'
  const sent = await mockProduce(page)
  const site = await servePublished(
    page,
    withEvents(archived.events.map((e) => (e.id === PHOTO.id ? { ...e, text: caption } : e))),
  )
  await openCard(page, 2)

  const edit = page.getByRole('button', { name: 'Edit caption' })
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit caption' })
  const field = dialog.getByRole('textbox', { name: 'Caption' })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(PHOTO.text!)
  await field.fill(caption)
  await dialog.getByRole('button', { name: 'Save' }).click()

  await expect(dialog).toHaveCount(0)
  await expect(edit).toBeFocused()
  await expect(card(page)).toContainText(caption)
  await expect(ownerStatus(page)).toHaveText('Saved. The public page updates within a minute.')
  await expect(page.getByText('updating the public page…')).toBeVisible()
  await expect(page.locator(`.wos-marker[aria-label="Photo: ${caption}"]`)).toHaveCount(1)
  expect(sent).toEqual([
    {
      authorization: 'Bearer owner-secret',
      envelope: expect.objectContaining({
        schema: 1,
        type: 'event_edit',
        tripId: archived.trip.id,
        text: caption,
        meta: { targetEventId: PHOTO.id },
      }),
    },
  ])

  // The publisher catches up; the first refetch after the change sees it.
  site.publish()
  await expect(ownerStatus(page)).toHaveText('The public page is up to date.', { timeout: 20_000 })
  await expect(page.getByText('updating the public page…')).toHaveCount(0)
  await expect(card(page)).toContainText(caption)
})

test('owner mode: a deleted photo leaves the card, its marker and the line at once', async ({ page }) => {
  const sent = await mockProduce(page)
  const route = archived.route.coordinates.filter(([lng, lat]) => lng !== PHOTO.coords![0] || lat !== PHOTO.coords![1])
  const site = await servePublished(
    page,
    withEvents(
      archived.events.filter((e) => e.id !== PHOTO.id),
      {
        route: { type: 'LineString', coordinates: route },
        // The publisher also drops a stay that a deleted point lay inside.
        stays: archived.stays.slice(1),
        trip: { ...archived.trip, stats: { ...archived.trip.stats, events: archived.trip.stats.events - 1 } },
      },
    ),
  )
  await openCard(page, 2)
  await expect(markers(page)).toHaveCount(CARDS)
  await expect.poll(() => routeLength(page)).toBe(archived.route.coordinates.length)
  await expect.poll(() => stayCount(page)).toBe(archived.stays.length)

  await page.getByRole('button', { name: 'Delete photo' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  await expect(dialog).toContainText('The private archive keeps the original.')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Delete' }).click()

  await expect(dialog).toHaveCount(0)
  await expect(counter(page)).toHaveText(`Event 2 / ${CARDS - 1}`)
  await expect(card(page)).toContainText(NOTE.text!)
  await expect(card(page)).toBeFocused()
  await expect(markers(page)).toHaveCount(CARDS - 1)
  await expect(page.locator('.trip-facts')).toContainText(`${archived.trip.stats.events - 1} events`)
  await expect(ownerStatus(page)).toHaveText('Deleted. The public page updates within a minute.')
  expect(sent.map((s) => s.envelope)).toEqual([
    expect.objectContaining({ type: 'event_delete', text: null, meta: { targetEventId: PHOTO.id } }),
  ])

  // The refetch brings the published route without the photo's point, and the stays.
  site.publish()
  await expect(ownerStatus(page)).toHaveText('The public page is up to date.', { timeout: 20_000 })
  await expect.poll(() => routeLength(page)).toBe(route.length)
  await expect.poll(() => stayCount(page)).toBe(archived.stays.length - 1)
  await expect(counter(page)).toHaveText(`Event 2 / ${CARDS - 1}`)
})

test("owner mode: a deleted question takes the bot's reply off the page with it", async ({ page }) => {
  expect(REPLY).toMatchObject({ type: 'bot_reply', replyTo: QUESTION.id })
  const sent = await mockProduce(page)
  const site = await servePublished(
    page,
    withEvents(
      archived.events.filter((e) => e !== QUESTION && e !== REPLY),
      { trip: { ...archived.trip, stats: { ...archived.trip.stats, events: archived.trip.stats.events - 2 } } },
    ),
  )
  await openCard(page, 7)
  await expect(page.locator('.trip-facts')).toContainText(`${archived.trip.stats.events} events`)
  await page.getByRole('button', { name: 'Delete photo' }).click()
  const question = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  await expect(question).toContainText("The bot's reply to it is deleted too.")
  await question.getByRole('button', { name: 'Delete' }).click()

  await expect(counter(page)).toHaveText(`Event 7 / ${CARDS - 2}`)
  await expect(card(page)).toContainText(FERRY.text!)
  await expect(markers(page)).toHaveCount(CARDS - 2)
  await expect(page.locator('.trip-facts')).toContainText(`${archived.trip.stats.events - 2} events`)
  // The API gets one delete, for the question.
  expect(sent.map((s) => s.envelope)).toEqual([
    expect.objectContaining({ type: 'event_delete', meta: { targetEventId: QUESTION.id } }),
  ])

  site.publish()
  await expect(ownerStatus(page)).toHaveText('The public page is up to date.', { timeout: 20_000 })
  await expect(counter(page)).toHaveText(`Event 7 / ${CARDS - 2}`)
  await expect(page.locator('.trip-facts')).toContainText(`${archived.trip.stats.events - 2} events`)
})

test('owner mode: a refused edit keeps the dialog open with the reason and the text', async ({ page }) => {
  await mockProduce(page, () => ({ status: 400, body: { error: 'a trip_end event cannot be edited' } }))
  await openCard(page, 3)

  await page.getByRole('button', { name: 'Edit note' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit note' })
  await dialog.getByRole('textbox', { name: 'Note' }).fill('A different note')
  await dialog.getByRole('button', { name: 'Save' }).click()

  await expect(dialog.getByRole('alert')).toHaveText('Edit failed: a trip_end event cannot be edited')
  await expect(dialog.getByRole('textbox', { name: 'Note' })).toHaveValue('A different note')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  await expect(card(page)).toContainText(NOTE.text!)
  await expect(ownerStatus(page)).toHaveText('')
})

test('owner mode: keys stay in the edit dialog, and Escape hands focus back', async ({ page }) => {
  const sent = await mockProduce(page)
  await openCard(page, 2)

  const edit = page.getByRole('button', { name: 'Edit caption' })
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit caption' })
  await expect(dialog.getByRole('textbox', { name: 'Caption' })).toBeFocused()
  // Shift+Tab from the first field wraps to Cancel; Save, off until something changes, is skipped.
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button', { name: 'Delete photo…' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('End')
  await expect(counter(page)).toHaveText(`Event 2 / ${CARDS}`)

  // The arrow keys pan the focused place picker, which moves the place, and leave the card alone.
  const longitude = dialog.getByRole('textbox', { name: 'Longitude' })
  await expect(longitude).toHaveValue(PHOTO.coords![0].toFixed(6))
  await dialog.getByRole('region', { name: 'Map. Pan so the pin marks the place.' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(longitude).not.toHaveValue(PHOTO.coords![0].toFixed(6))
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  await expect(counter(page)).toHaveText(`Event 2 / ${CARDS}`)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(edit).toBeFocused()
  expect(sent).toEqual([])
})

/**
 * The controls that take focus while they lie outside the open dialog of the
 * role `role`, or on a page without one. The arrows above the iPhone's
 * keyboard focus a control as `focus()` does, without a key press.
 */
const focusableOutside = (page: Page, role?: 'dialog' | 'alertdialog') =>
  page.evaluate((role) => {
    const dialog = role && document.querySelector(`[role="${role}"]`)
    const controls = document.querySelectorAll<HTMLElement>('a[href], button, input, select, summary, textarea, [tabindex]')
    const before = document.activeElement as HTMLElement
    const reached = [...controls].filter((control) => {
      if (dialog && dialog.contains(control)) return false
      control.focus()
      return document.activeElement === control
    })
    before.focus()
    return reached.map((control) => control.getAttribute('aria-label') ?? control.textContent)
  }, role)

test('owner mode: nothing behind an open dialog takes focus, the dialog under a confirmation included', async ({
  page,
}) => {
  await mockProduce(page)
  await openCard(page, 2)
  expect(await focusableOutside(page)).toContain('Basemap style')

  const editButton = page.getByRole('button', { name: 'Edit caption' })
  await editButton.click()
  const edit = page.getByRole('dialog', { name: 'Edit caption' })
  await expect(edit.getByRole('textbox', { name: 'Caption' })).toBeFocused()
  expect(await focusableOutside(page, 'dialog')).toEqual([])

  const deleteButton = edit.getByRole('button', { name: 'Delete photo…' })
  await deleteButton.click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused()
  expect(await focusableOutside(page, 'alertdialog')).toEqual([])

  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toHaveCount(0)
  await expect(deleteButton).toBeFocused()
  expect(await focusableOutside(page, 'dialog')).toEqual([])

  await edit.getByRole('button', { name: 'Cancel' }).click()
  await expect(edit).toHaveCount(0)
  await expect(editButton).toBeFocused()
  expect(await focusableOutside(page)).toContain('Basemap style')
})

test('owner mode: the dialogs over an event keep the focus when a poll takes the event away and brings it back', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-07-02T16:45:41.886Z') }) // sf-live is live for 6 hours after its last event
  let listed = live.events
  await page.route('**/fixtures/sf-live/data.json', (route) => route.fulfill({ json: { ...live, events: listed } }))
  const poll = async (events: TripData['events']) => {
    listed = events
    await expect(async () => {
      await page.clock.fastForward(30_000)
      await expect(counter(page)).toHaveText(new RegExp(` / ${events.length}$`), { timeout: 2_000 })
    }).toPass({ timeout: 20_000 })
  }
  await page.goto('/?trip=fixtures/sf-live&api=/mock-api&token=owner-secret')
  await page.getByRole('button', { name: 'Edit caption' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit caption' })
  await edit.getByRole('textbox', { name: 'Caption' }).fill('Gulls on every table.')
  await edit.getByRole('button', { name: 'Delete photo…' }).click()
  const question = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused()

  await poll(live.events.slice(0, -1))
  const note = page.getByRole('dialog', { name: 'Delete this photo?' })
  await expect(note).toContainText('This event is no longer on the page.')
  await expect(note.getByRole('button', { name: 'Close' })).toBeFocused()

  await poll(live.events)
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await question.getByRole('button', { name: 'Cancel' }).click()
  await expect(edit.getByRole('button', { name: 'Delete photo…' })).toBeFocused()

  // The card's own button left with the event, so the card takes the focus.
  await expect(edit.getByRole('textbox', { name: 'Caption' })).toHaveValue('Gulls on every table.')
  await edit.getByRole('button', { name: 'Cancel' }).click()
  await expect(edit).toHaveCount(0)
  await expect(card(page)).toBeFocused()
})

test.describe('time and place', () => {
  // The dialog shows trip time; the reader's own time beneath it is New York's.
  test.use({ timezoneId: 'America/New_York' })

  test('owner mode: a note moved an hour earlier moves in the list and stays selected', async ({ page }) => {
    const movedT = '2026-06-26T17:03:41.469Z'
    const sent = await mockProduce(page)
    const site = await servePublished(
      page,
      withEvents(
        archived.events
          .map((e) => (e.id === FERRY.id ? { ...e, t: movedT } : e))
          .sort((a, b) => Date.parse(a.t) - Date.parse(b.t)),
      ),
    )
    await openCard(page, 9)

    await page.getByRole('button', { name: 'Edit note' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit note' })
    const time = dialog.getByLabel('Time', { exact: true })
    await expect(time).toHaveValue('2026-06-26T11:03:41')
    await expect(dialog.getByText('Trip time (UTC−07:00). On the page it shows as Jun 26 · 2:03 PM, your local time.')).toBeVisible()
    await time.fill('2026-06-26T10:03:41')
    await expect(dialog.getByText('Trip time (UTC−07:00). On the page it shows as Jun 26 · 1:03 PM, your local time.')).toBeVisible()
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toHaveCount(0)
    await expect(counter(page)).toHaveText(`Event 5 / ${CARDS}`)
    await expect(card(page)).toContainText(FERRY.text!)
    await expect(ownerStatus(page)).toHaveText('Saved. The public page updates within a minute.')
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({
        type: 'event_edit',
        text: null,
        meta: { targetEventId: FERRY.id, newCreatedAt: movedT },
      }),
    ])

    site.publish()
    await expect(ownerStatus(page)).toHaveText('The public page is up to date.', { timeout: 20_000 })
    await expect(counter(page)).toHaveText(`Event 5 / ${CARDS}`)
    await expect(card(page)).toContainText(FERRY.text!)
  })

  test('owner mode: a time at :00 seconds is sent at :00, though the field leaves them out', async ({ page }) => {
    const sent = await mockProduce(page)
    await openCard(page, 9)

    await page.getByRole('button', { name: 'Edit note' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit note' })
    const time = dialog.getByLabel('Time', { exact: true })
    await time.fill('2026-06-26T10:30:00')
    // The field holds a time at :00 without its seconds, as the HTML spec writes it.
    await expect(time).toHaveValue('2026-06-26T10:30')
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toHaveCount(0)
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({
        type: 'event_edit',
        text: null,
        meta: { targetEventId: FERRY.id, newCreatedAt: '2026-06-26T17:30:00.469Z' },
      }),
    ])
  })

  test('owner mode: the time field fills its column on a phone', async ({ page }) => {
    await mockProduce(page)
    await openCard(page, 2)
    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    // Safari on an iPhone adds the field's padding and border to its width, whatever the page's
    // styles say. No browser on a computer does, so this rule stands in for it.
    await page.evaluate(() => {
      const styles = [...document.styleSheets].find((sheet) => sheet.href?.startsWith(location.origin))!
      styles.insertRule("input[type='datetime-local'] { box-sizing: content-box !important }", styles.cssRules.length)
    })
    for (const width of [320, 375, 402]) {
      await page.setViewportSize({ width, height: 754 })
      // The dialog follows the window a moment later, 16 px from either side.
      await expect.poll(async () => (await dialog.boundingBox())!.width).toBe(width - 32)
      const [caption, time] = await dialog.evaluate((panel) =>
        ['textarea', 'input[type="datetime-local"]'].map((field) => {
          const box = panel.querySelector(field)!.getBoundingClientRect()
          return { x: box.x, width: box.width }
        }),
      )
      expect(time, `${width} px`).toEqual(caption)
      expect(await dialog.evaluate((panel) => panel.scrollWidth - panel.clientWidth), `${width} px, scrolls sideways by`).toBe(0)
    }
  })

  test('owner mode: a photo given a new place moves its marker', async ({ page }) => {
    const sent = await mockProduce(page)
    await openCard(page, 2)
    const active = page.locator('.wos-marker.is-active')
    await expect(active).toHaveCount(1)
    const before = (await active.boundingBox())!

    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    await page.waitForFunction(() => Boolean((window as unknown as { __wosPicker?: { map?: unknown } }).__wosPicker?.map))
    const latitude = dialog.getByRole('textbox', { name: 'Latitude' })
    await expect(latitude).toHaveValue(PHOTO.coords![1].toFixed(6))
    await latitude.fill('37.8024')
    await dialog.getByRole('textbox', { name: 'Longitude' }).fill('-122.4058')
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toHaveCount(0)
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({
        type: 'event_edit',
        text: null,
        meta: { targetEventId: PHOTO.id, place: { lat: 37.8024, lon: -122.4058 } },
      }),
    ])
    await expect(ownerStatus(page)).toHaveText('Saved. The public page updates within a minute.')
    await expect
      .poll(async () => {
        const box = await active.boundingBox()
        return box ? Math.hypot(box.x - before.x, box.y - before.y) : 0
      })
      .toBeGreaterThan(20)
  })

  test("owner mode: Remove place is for a photo's own place, and its place then follows the route", async ({ page }) => {
    const sent = await mockProduce(page)
    // The route's point nearest the photo's time is the spot it had.
    const site = await servePublished(
      page,
      withEvents(archived.events.map((e) => (e.id === PHOTO.id ? { ...e, coordsFrom: 'route' } : e))),
    )
    await openCard(page, 2)
    await expect(markers(page)).toHaveCount(CARDS)

    const edit = page.getByRole('button', { name: 'Edit caption' })
    await edit.click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    const removePlace = dialog.getByRole('button', { name: 'Remove place' })
    const followsRoute = dialog.getByText('The event has no place of its own, so it follows the route.')
    await expect(followsRoute).toHaveCount(0)
    await removePlace.click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(markers(page)).toHaveCount(CARDS - 1)
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({ type: 'event_edit', text: null, meta: { targetEventId: PHOTO.id, place: null } }),
    ])

    site.publish()
    await expect(ownerStatus(page)).toHaveText('The public page is up to date.', { timeout: 20_000 })
    await expect(markers(page)).toHaveCount(CARDS)
    await edit.click()
    await expect(followsRoute).toBeVisible()
    await expect(removePlace).toHaveCount(0)
  })

  test('owner mode: the map goes to a new place it does not show', async ({ page }) => {
    const sent = await mockProduce(page)
    await openCard(page, 2)
    // Oakland, across the bay from the route the map is fitted to.
    const pick = { lng: -122.2712, lat: 37.8044 }
    const distance = () =>
      page.evaluate(({ lng, lat }) => {
        const center = (window as unknown as { __wos: { map: import('maplibre-gl').Map } }).__wos.map.getCenter()
        return Math.hypot(center.lng - lng, center.lat - lat)
      }, pick)
    expect(await distance()).toBeGreaterThan(0.05)

    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    await dialog.getByRole('textbox', { name: 'Latitude' }).fill(String(pick.lat))
    await dialog.getByRole('textbox', { name: 'Longitude' }).fill(String(pick.lng))
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toHaveCount(0)
    expect(sent).toHaveLength(1)
    await expect.poll(distance).toBeLessThan(0.0001)
  })

  test('owner mode: the place picker opens on the basemap the main map shows', async ({ page }) => {
    // Empty stand-ins for the OpenFreeMap styles, each named as its address ends.
    await page.route('https://tiles.openfreemap.org/styles/*', (route) =>
      route.fulfill({
        json: { version: 8, name: new URL(route.request().url()).pathname.split('/').at(-1), sources: {}, layers: [] },
      }),
    )
    await mockProduce(page)
    await openCard(page, 2)
    await page.getByLabel('Basemap style').selectOption('dark')

    await page.getByRole('button', { name: 'Edit caption' }).click()
    await expect
      .poll(() =>
        page.evaluate(() => {
          const picker = (window as unknown as { __wosPicker?: { map: import('maplibre-gl').Map } }).__wosPicker
          try {
            return picker?.map.getStyle()?.name ?? null
          } catch {
            return null
          }
        }),
      )
      .toBe('dark')
  })

  test("owner mode: the place map's credit starts folded, and its button opens and folds it", async ({ page }) => {
    await serveTiles(page)
    await mockProduce(page)
    await openCard(page, 2, `${OWNER_URL}&style=osm`)
    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    const credit = dialog.locator('.maplibregl-ctrl-attrib a')
    const button = dialog.getByLabel('Toggle attribution')

    await expect(credit).toHaveText('© OpenStreetMap contributors')
    await expect(credit).toBeHidden()
    await button.click()
    await expect(credit).toBeVisible()
    await button.click()
    await expect(credit).toBeHidden()
    await expect(dialog.getByRole('textbox', { name: 'Latitude' })).toHaveValue(PHOTO.coords![1].toFixed(6))
  })

  test("owner mode: Tab reaches the place map's credit, and Enter opens it", async ({ page }) => {
    await serveTiles(page)
    await mockProduce(page)
    await openCard(page, 2, `${OWNER_URL}&style=osm`)
    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    const credit = dialog.getByRole('link', { name: '© OpenStreetMap contributors' })
    const button = dialog.getByLabel('Toggle attribution')
    await expect(button).toBeVisible()

    await dialog.getByRole('region', { name: 'Map. Pan so the pin marks the place.' }).focus()
    await page.keyboard.press('Tab')
    await expect(button).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(credit).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(credit).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Enter')
    await expect(credit).toBeHidden()
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('textbox', { name: 'Latitude' })).toBeFocused()
  })
})

type Finger = { x: number; y: number }

/** The middle of a box, in whole pixels, as a click carries them. */
const middleOf = (box: { x: number; y: number; width: number; height: number }): Finger => ({
  x: Math.round(box.x + box.width / 2),
  y: Math.round(box.y + box.height / 2),
})

/** The place in the edit dialog's fields. */
const pickedPlace = async (page: Page): Promise<[number, number]> => [
  Number(await page.getByRole('textbox', { name: 'Longitude' }).inputValue()),
  Number(await page.getByRole('textbox', { name: 'Latitude' }).inputValue()),
]

/** The place map's zoom, its center, and the place at a point of the page. */
const mapView = (page: Page, at: Finger) =>
  page.evaluate(({ x, y }) => {
    const { map } = (window as unknown as { __wosPicker: { map: import('maplibre-gl').Map } }).__wosPicker
    const box = map.getCanvas().getBoundingClientRect()
    return {
      zoom: map.getZoom(),
      center: map.getCenter().toArray(),
      there: map.unproject([x - box.x, y - box.y]).toArray(),
    }
  }, at)

/** Opens the photo's edit dialog, and gives the middle of its map once the dialog is still. */
async function openPicker(page: Page) {
  await openCard(page, 2)
  await page.getByRole('button', { name: 'Edit caption' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit caption' })
  const map = dialog.getByRole('region', { name: 'Map. Pan so the pin marks the place.' })
  await map.click({ trial: true })
  return {
    dialog,
    map,
    latitude: dialog.getByRole('textbox', { name: 'Latitude' }),
    middle: middleOf((await map.boundingBox())!),
    scrolled: () => dialog.evaluate((node) => node.scrollTop),
  }
}

/** How much of the hint on two fingers the map shows now, from 0 to 1. */
const hintOpacity = (page: Page) =>
  page
    .locator('.place-map .maplibregl-cooperative-gesture-screen')
    .evaluate((hint) => Number(getComputedStyle(hint).opacity))

test.describe('one finger on the place map', () => {
  test.use({ viewport: { width: 402, height: 754 }, hasTouch: true })

  test('owner mode: a slow tap, whose finger rolls a little, brings up no hint', async ({ page }) => {
    const { map, middle } = await openPicker(page)
    const finger = (x: number) => {
      const touches = [{ identifier: 0, clientX: x, clientY: middle.y }]
      return { touches, targetTouches: touches, changedTouches: touches }
    }
    await map.dispatchEvent('touchstart', finger(middle.x))
    // For longer than the hint waits for a second finger.
    await page.waitForTimeout(SECOND_FINGER_MS + 50)
    await map.dispatchEvent('touchmove', finger(middle.x + 2))
    // A hint would show in full by then, and for a second or more.
    await page.waitForTimeout(150)
    expect(await hintOpacity(page)).toBe(0)
  })
})

test.describe('fingers on the place map', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'swipes and pinches go through the Chrome DevTools Protocol')

  // With isMobile, Chromium scrolls from touches as a phone does.
  test.use({ viewport: { width: 402, height: 754 }, hasTouch: true, isMobile: true })

  /** Puts the fingers down and moves each in a straight line. Playwright's own touchscreen only taps. */
  async function moveFingers(page: Page, from: Finger[], to: Finger[]) {
    const devtools = await page.context().newCDPSession(page)
    const steps = 12
    const at = (step: number) =>
      from.map(({ x, y }, id) => ({
        id,
        x: x + ((to[id]!.x - x) * step) / steps,
        y: y + ((to[id]!.y - y) * step) / steps,
      }))
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
    for (let step = 1; step <= steps; step += 1) {
      await devtools.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(step) })
    }
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await devtools.detach()
  }

  test('owner mode: a swipe that starts on the place map scrolls the dialog and keeps the place', async ({ page }) => {
    const sent = await mockProduce(page)
    const { dialog, latitude, middle, scrolled } = await openPicker(page)
    await moveFingers(page, [middle], [{ ...middle, y: middle.y - 200 }])

    await expect.poll(scrolled).toBeGreaterThan(100)
    await expect(latitude).toHaveValue(PHOTO.coords![1].toFixed(6))
    await dialog.getByRole('textbox', { name: 'Caption' }).fill('A corrected caption')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({ text: 'A corrected caption', meta: { targetEventId: PHOTO.id } }),
    ])
  })

  test('owner mode: two fingers move the place map, also as they drift apart, and a tap picks a point', async ({
    page,
  }) => {
    const { latitude, middle, scrolled } = await openPicker(page)
    const top = await scrolled()
    const y = middle.y + 40
    await moveFingers(
      page,
      [{ x: middle.x - 40, y }, { x: middle.x + 40, y }],
      [{ x: middle.x - 46, y: y - 80 }, { x: middle.x + 46, y: y - 80 }],
    )
    await expect(latitude).not.toHaveValue(PHOTO.coords![1].toFixed(6))
    expect(pixelsApart(PHOTO.coords!, await pickedPlace(page), 15)).toBeGreaterThan(70)
    expect(await scrolled()).toBe(top)

    const spot = { x: middle.x + 50, y: middle.y + 50 }
    const { there } = await mapView(page, spot)
    const moved = await latitude.inputValue()
    await page.touchscreen.tap(spot.x, spot.y)
    await expect(latitude).not.toHaveValue(moved)
    expect(pixelsApart(there, await pickedPlace(page), 15)).toBeLessThan(1)
  })

  test('owner mode: a pinch zooms the place map and keeps the place', async ({ page }) => {
    const sent = await mockProduce(page)
    const { dialog, middle } = await openPicker(page)
    // The thumb rests while the other finger moves out, which takes the middle between them along.
    const thumb = { ...middle, x: middle.x - 40 }
    await moveFingers(page, [thumb, { ...middle, x: middle.x + 40 }], [thumb, { ...middle, x: middle.x + 130 }])

    await expect.poll(async () => (await mapView(page, middle)).zoom).toBeGreaterThan(15.5)
    await expect.poll(async () => (await mapView(page, middle)).center[0]).toBeCloseTo(PHOTO.coords![0], 6)
    expect(await pickedPlace(page)).toEqual(PHOTO.coords)
    await dialog.getByRole('textbox', { name: 'Caption' }).fill('A corrected caption')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({ text: 'A corrected caption', meta: { targetEventId: PHOTO.id } }),
    ])
  })

  test('owner mode: the hint on two fingers waits for a late second finger, and goes when one lands', async ({ page }) => {
    await page.clock.install()
    const { middle } = await openPicker(page)
    // From here on the page's timers run only when the test says so, however long its steps take.
    await page.clock.pauseAt(Date.now() + 1000)
    const devtools = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: (Finger & { id: number })[]) =>
      devtools.send('Input.dispatchTouchEvent', { type, touchPoints })
    const opacity = () => hintOpacity(page)

    /**
     * One finger lands and drags the map for `ms`, with a move every 20 ms.
     * Nothing scrolls sideways, so each move reaches the page, as each does on
     * an iPhone. Gives where the finger is, and the most that the hint showed.
     */
    const drag = async (ms: number) => {
      const finger = { id: 0, x: middle.x - 100, y: middle.y }
      await touch('touchStart', [finger])
      let most = 0
      for (let t = 0; t < ms; t += 20) {
        finger.x += 8
        await touch('touchMove', [finger])
        await page.clock.runFor(20)
        most = Math.max(most, await opacity())
      }
      return { finger, most }
    }
    const second = { id: 1, x: middle.x, y: middle.y + 60 }

    const short = await drag(180)
    expect(short.most, 'while a second finger may still land').toBe(0)
    await touch('touchStart', [short.finger, second])
    await page.clock.runFor(1000)
    expect(await opacity(), 'once it has landed').toBe(0)
    await touch('touchEnd', [])

    const long = await drag(400)
    await expect.poll(opacity, 'one finger alone').toBe(1)
    await touch('touchStart', [long.finger, second])
    expect(await opacity(), 'a second finger after all').toBe(0)
    await touch('touchEnd', [])
  })
})

test('owner mode: a double-click on the place map picks the point of the first click', async ({ page }) => {
  await openCard(page, 2)
  await page.getByRole('button', { name: 'Edit caption' }).click()
  const map = page.getByRole('region', { name: 'Map. Pan so the pin marks the place.' })
  await map.click({ trial: true })
  const middle = middleOf((await map.boundingBox())!)
  const spot = { x: middle.x + 60, y: middle.y + 40 }
  const { there } = await mapView(page, spot)

  await page.mouse.dblclick(spot.x, spot.y)
  expect(pixelsApart(PHOTO.coords!, await pickedPlace(page), 15)).toBeGreaterThan(50)
  expect(pixelsApart(there, await pickedPlace(page), 15)).toBeLessThan(1)
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  test('owner mode: the card buttons are 44 px high and on screen', async ({ page }) => {
    await mockProduce(page)
    await openCard(page, 2)
    for (const name of [
      '+ insert here (before this card)',
      'Edit caption',
      'Delete photo',
      '+ insert here (after this card)',
    ]) {
      const box = (await page.getByRole('button', { name }).boundingBox())!
      expect(box.height, name).toBeGreaterThanOrEqual(44)
      expect(box.x, name).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width, name).toBeLessThanOrEqual(375)
    }
  })

  test("owner mode: a tap just beside the place map's credit button is the button's", async ({ page }) => {
    await serveTiles(page)
    await mockProduce(page)
    await openCard(page, 2, `${OWNER_URL}&style=osm`)
    await page.getByRole('button', { name: 'Edit caption' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit caption' })
    const credit = dialog.getByRole('link', { name: '© OpenStreetMap contributors' })
    const button = dialog.getByLabel('Toggle attribution')
    await button.click({ trial: true })

    const box = (await button.boundingBox())!
    const above = { x: box.x + box.width / 2, y: box.y - 8 }
    const before = { x: box.x - 8, y: box.y + box.height / 2 }
    for (const beside of [above, before]) {
      await page.mouse.click(beside.x, beside.y)
      await expect(credit).toBeVisible()
      // The open credit ends beside the button, and its last letters are still the link's.
      const { width, height } = (await credit.boundingBox())!
      await credit.click({ trial: true, position: { x: width - 2, y: height / 2 } })
      await button.click()
      await expect(credit).toBeHidden()
    }
    // On the map itself, a tap moves the place.
    expect(await pickedPlace(page)).toEqual(PHOTO.coords)
  })

  test("owner mode: the edit dialog's buttons stay above the app's tab bar", async ({ page }) => {
    // The app's tab bar floats over the end of its web view, and WebKit takes
    // it off the root's clientHeight. No browser here has one.
    const BAR_PX = 83
    await mockProduce(page)
    await openCard(page, 2)
    await page.evaluate((bar) => {
      Object.defineProperty(document.documentElement, 'clientHeight', { get: () => window.innerHeight - bar })
    }, BAR_PX)

    await page.getByRole('button', { name: 'Edit caption' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit caption' })
    await edit.evaluate((panel) => panel.scrollTo(0, panel.scrollHeight))
    for (const name of ['Delete photo…', 'Save', 'Cancel']) {
      const box = (await edit.getByRole('button', { name }).boundingBox())!
      expect(box.y + box.height, name).toBeLessThanOrEqual(667 - BAR_PX)
    }
    // The backdrop still covers the page behind the bar.
    expect(await edit.locator('..').boundingBox()).toEqual({ x: 0, y: 0, width: 375, height: 667 })
  })

  test('owner mode: a field stays in view when the keyboard makes the edit dialog shorter', async ({ page }) => {
    await mockProduce(page)
    await openCard(page, 2)
    await page.getByRole('button', { name: 'Edit caption' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit caption' })
    const latitude = edit.getByLabel('Latitude')
    await edit.evaluate((panel) => panel.scrollTo(0, panel.scrollHeight))
    await latitude.focus()

    // No keyboard opens here. A shorter window changes the dialog the same way.
    await page.setViewportSize({ width: 375, height: 351 })
    await expect
      .poll(async () => {
        const panel = (await edit.boundingBox())!
        const field = (await latitude.boundingBox())!
        return field.y > panel.y && field.y + field.height < panel.y + panel.height
      })
      .toBe(true)
  })

  test('owner mode: Delete in the edit dialog asks over it, and confirming closes both', async ({ page }) => {
    const sent = await mockProduce(page)
    await openCard(page, 3)
    const scrollY = () => page.evaluate(() => window.scrollY)

    await page.getByRole('button', { name: 'Edit note' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit note' })
    const deleteButton = edit.getByRole('button', { name: 'Delete note…' })
    const fits = (await edit.boundingBox())!
    expect(fits.y + fits.height).toBeLessThanOrEqual(667)

    // Escape closes the confirmation alone.
    await deleteButton.click()
    const confirm = page.getByRole('alertdialog', { name: 'Delete this note?' })
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(confirm).toHaveCount(0)
    await expect(edit).toBeVisible()
    await expect(deleteButton).toBeFocused()

    await deleteButton.click()
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect(confirm).toHaveCount(0)
    await expect(edit).toHaveCount(0)
    await expect(counter(page)).toHaveText(`Event 3 / ${CARDS - 1}`)
    await expect(card(page)).toBeFocused()
    expect(sent.map((s) => s.envelope)).toEqual([
      expect.objectContaining({ type: 'event_delete', meta: { targetEventId: NOTE.id } }),
    ])

    // The page behind scrolls again.
    await page.mouse.move(20, 20)
    await page.mouse.wheel(0, 800)
    await expect.poll(scrollY).toBeGreaterThan(0)
  })
})

test('owner mode: an inserted note shows at once, selected, between its neighbours', async ({ page }) => {
  const text = 'A bench by the Embarcadero, and a pigeon with opinions.'
  const sent = await mockProduce(page)
  await openCard(page, 2)

  await page.getByRole('button', { name: '+ insert here (after this card)' }).click()
  const composer = page.getByRole('dialog', { name: 'Insert a backdated note' })
  await composer.getByLabel('Backdated note').fill(text)
  await composer.getByRole('button', { name: 'Insert' }).click()

  await expect(composer).toHaveCount(0)
  await expect(counter(page)).toHaveText(`Event 3 / ${CARDS + 1}`)
  await expect(card(page)).toContainText(text)
  await expect(card(page)).toBeFocused()
  await expect(ownerStatus(page)).toHaveText('Inserted. The public page updates within a few minutes.')
  const midpoint = new Date((Date.parse(PHOTO.t) + Date.parse(NOTE.t)) / 2).toISOString()
  expect(sent.map((s) => s.envelope)).toEqual([
    expect.objectContaining({ type: 'note', text, createdAt: midpoint, tzOffsetMin: -420, tripId: archived.trip.id }),
  ])
})

test('owner mode: Rename trip on the first card renames the page', async ({ page }) => {
  const name = 'San Francisco, one long day'
  const sent = await mockProduce(page)
  await openCard(page, 1)

  await page.getByRole('button', { name: 'Rename trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename trip' })
  const field = dialog.getByRole('textbox', { name: 'Trip name' })
  await expect(field).toHaveValue(archived.trip.name)
  await field.fill(name)
  await page.keyboard.press('Enter')

  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name)
  await expect(page).toHaveTitle(`${name} — Wandering OS`)
  expect(sent.map((s) => s.envelope)).toEqual([
    expect.objectContaining({ type: 'event_edit', text: name, meta: { targetEventId: START.id } }),
  ])
})

// The second value resolves to the path //api.attacker.example, which a
// request reads as a host.
for (const api of ['https://api.attacker.example', '/.//api.attacker.example']) {
  test(`owner mode sends nothing to an API that a link names on another origin: ${api}`, async ({ page }) => {
    // The preview serves a production build, which takes ?api= only on its own origins.
    const elsewhere: string[] = []
    await page.route(
      (url) => url.hostname === 'api.attacker.example',
      (route) => {
        elsewhere.push(route.request().url())
        return route.abort()
      },
    )
    await openCard(page, 3, `/?trip=fixtures/sf-archived&api=${encodeURIComponent(api)}&token=owner-secret`)

    await page.getByRole('button', { name: 'Edit note' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit note' })
    await dialog.getByRole('textbox', { name: 'Note' }).fill('A different note')
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog.getByRole('alert')).toHaveText(
      'No API endpoint configured — set VITE_API_BASE (or ?api=) to enable this.',
    )
    expect(elsewhere).toEqual([])
  })
}

test('a reader without the owner token sees no owner controls', async ({ page }) => {
  await openCard(page, 2, '/?trip=fixtures/sf-archived')
  await expect(page.getByRole('group', { name: 'Owner actions' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /insert here|Edit caption|Delete photo/ })).toHaveCount(0)
  await expect(page.locator('.owner-status')).toHaveCount(0)
})
