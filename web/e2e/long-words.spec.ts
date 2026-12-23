import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Ev, EvType, TripData } from '../src/types'
import { expect, test } from './harness'

/**
 * A note can start with a link, a trip can have one long word for a name, and
 * a server can answer with either. Such a text breaks inside its box, and the
 * page stays as wide as the phone. Each test puts long words in every place of
 * a page that shows a text of this kind, and looks for one that runs out.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const readFixture = (slug: string) => JSON.parse(readFileSync(join(fixturesDir, slug, 'data.json'), 'utf8')) as unknown
const archived = readFixture('sf-archived') as TripData
const atlas = readFixture('atlas') as {
  trips: { id: string; name: string }[]
  strays: { eventId: string; type: EvType; coords: [number, number] | null; text: string | null }[]
}

const LINK = 'https://example.com/FerryTimetable2026SummerWeekdaysAndWeekendsNorthboundAndSouthbound'
const NAME = 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch'
/** How each of the two starts, also where the page shows its first words only. */
const STARTS = [LINK.slice(0, 25), NAME.slice(0, 12)]
const OWNER = '&api=/mock-api&token=owner-secret'
const OWNER_AUTH = 'Bearer owner-secret'
const WIDTHS = [320, 375]

/**
 * The long words on the page with a line that leaves the box of its text or
 * the screen, as `<class> <text>`, and the page when it is wider than the
 * screen.
 */
const runningOut = (page: Page): Promise<string[]> =>
  page.evaluate((starts) => {
    const root = document.documentElement
    const found = root.scrollWidth > root.clientWidth ? [`page: ${root.scrollWidth} px`] : []
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (texts.nextNode()) {
      const text = texts.currentNode as Text
      if (!starts.some((start) => text.data.includes(start))) continue
      let box = text.parentElement!
      while (getComputedStyle(box).display === 'inline') box = box.parentElement!
      const { left, right } = box.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(text)
      const out = [...range.getClientRects()].some(
        (line) => line.left < left - 1 || line.right > Math.min(right, root.clientWidth) + 1,
      )
      if (out) found.push(`${box.className || box.tagName}: ${text.data.slice(0, 40)}`)
    }
    return found
  }, STARTS)

/** Checks the page at each phone width, once `shown` holds a long word. A popup moves until its map comes to rest. */
async function expectFits(page: Page, shown: Locator, state: string): Promise<void> {
  await expect(shown, state).toContainText(new RegExp(STARTS.map((start) => start.replaceAll('.', '\\.')).join('|')))
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 667 })
    await expect.poll(() => runningOut(page), `${state}, ${width} px`).toEqual([])
  }
}

/** The archived sample with a long word for its name and for each of its texts, and a card of each type that has one. */
const TYPES: Partial<Record<number, EvType>> = { 10: 'video', 12: 'workout', 14: 'trip_summary' }
const longTrip: TripData = {
  ...archived,
  trip: { ...archived.trip, name: NAME, summary: LINK },
  events: archived.events.map((e, i): Ev => {
    const words = { text: e.text === null ? null : LINK, ...(e.transcript ? { transcript: LINK } : {}) }
    return { ...e, ...words, type: TYPES[i] ?? e.type }
  }),
}

async function serveLongTrip(page: Page): Promise<void> {
  await page.route('**/fixtures/sf-archived/data.json', (route) => route.fulfill({ json: longTrip }))
  const { startedAt, endedAt } = archived.trip
  const listed = ['a', 'b'].map((id) => ({ id, name: `${NAME}${id}`, status: 'archived', startedAt, endedAt }))
  await page.route('**/trips/index.json', (route) => route.fulfill({ json: { trips: listed } }))
}

/** Serves the sample atlas with a long word for each trip's name and each stray's text. */
async function serveLongAtlas(page: Page): Promise<void> {
  const long = {
    ...atlas,
    trips: atlas.trips.map((trip) => ({ ...trip, name: NAME })),
    strays: atlas.strays.map((stray) => ({ ...stray, text: LINK })),
  }
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.fulfill({ json: long })
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
}

/** Answers the owner's requests: `answers` by method and path, and a refusal with a long word for the rest. */
async function mockApi(page: Page, answers: Record<string, () => { status: number; json: object }> = {}): Promise<void> {
  await page.route('**/mock-api/**', async (route) => {
    const request = route.request()
    expect(request.headers()['authorization']).toBe(OWNER_AUTH)
    const answer = answers[`${request.method()} ${new URL(request.url()).pathname.replace('/mock-api', '')}`]
    await route.fulfill(answer?.() ?? { status: 400, json: { error: LINK } })
  })
}

const dialog = (page: Page) => page.locator('.dialog').last()
const cancel = (page: Page) => dialog(page).getByRole('button', { name: 'Cancel' }).click()

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: WIDTHS[0]!, height: 667 })
})

for (const reader of ['a visitor', 'the owner']) {
  test(`every card of a trip keeps long words in its box, for ${reader}`, async ({ page }) => {
    await serveLongTrip(page)
    await mockApi(page)
    await page.goto(`/?trip=fixtures/sf-archived${reader === 'the owner' ? OWNER : ''}`)
    await expect(page.locator('.trip-switcher li')).toHaveCount(2)
    const next = page.locator('.card-nav').getByRole('button', { name: 'Next event' })
    for (let card = 1; card <= longTrip.events.length; card += 1) {
      await expect(page.getByTestId('event-counter')).toHaveText(`Event ${card} / ${longTrip.events.length}`)
      await expectFits(page, page.locator('.viewer'), `card ${card}, ${longTrip.events[card - 1]!.type}`)
      if (card < longTrip.events.length) await next.click()
    }
  })

  test(`the homepage keeps long words in their boxes, for ${reader}`, async ({ page }) => {
    await serveLongAtlas(page)
    await mockApi(page, { 'GET /v1/trips': () => ({ status: 200, json: { trips: [] } }) })
    await page.goto(reader === 'the owner' ? `/?${OWNER}` : '/')
    await expectFits(page, page.locator('.atlas-row-name').first(), 'the lists')

    // Before the mouse is used: a pointer that rests on the page can close the card.
    await page.locator('.atlas-trip-row').first().focus()
    await expectFits(page, page.getByTestId('atlas-trip-card'), "a trip's card on the map")
    const rows = page.locator('section[aria-label="Stray captures"] button.atlas-stray-row')
    for (const row of await rows.all()) {
      await row.click()
      await expectFits(page, page.locator('.atlas-popup-text'), "a stray's popup")
    }
  })
}

test("the owner's dialogs on a trip page keep long words in their boxes", async ({ page }) => {
  await serveLongTrip(page)
  const { id: tripId, startedAt, endedAt } = archived.trip
  const shown = { tripId, name: NAME, startedAt, endedAt, status: 'archived', withheld: null }
  await mockApi(page, { [`GET /v1/trips/${tripId}`]: () => ({ status: 200, json: shown }) })
  await page.goto(`/?trip=fixtures/sf-archived${OWNER}#e=${archived.events[2]!.id}`)

  await page.getByRole('button', { name: 'Edit note' }).click()
  await dialog(page).getByRole('textbox', { name: 'Note' }).fill('A shorter note')
  await dialog(page).getByRole('button', { name: 'Save' }).click()
  await expectFits(page, dialog(page).getByRole('alert'), 'a refused edit')
  await cancel(page)

  await page.getByRole('button', { name: 'Delete note' }).click()
  await expectFits(page, dialog(page).locator('.dialog-subject'), 'the question before a delete')
  await dialog(page).getByRole('button', { name: 'Delete' }).click()
  await expectFits(page, dialog(page).getByRole('alert'), 'a refused delete')
  await cancel(page)

  await page.getByRole('button', { name: 'Owner mode (on)' }).click()
  await page.locator('.owner-panel').getByRole('button', { name: 'Delete trip…' }).click()
  await expectFits(page, dialog(page).locator('.dialog-title'), 'the question before a trip delete')
  await cancel(page)
  await page.locator('.owner-panel').getByRole('button', { name: 'Re-publish' }).click()
  await expectFits(page, page.locator('.owner-panel').getByRole('status'), 'a refused publish in the gear panel')
})

test("the owner's lines on the homepage keep long words in their boxes", async ({ page }) => {
  await serveLongAtlas(page)
  const hidden = { tripId: 'hidden-trip', name: NAME, startedAt: '2026-05-01T08:00:00.000Z', endedAt: '2026-05-04T20:00:00.000Z' }
  let refused = true
  await mockApi(page, {
    'GET /v1/trips': () => ({ status: 200, json: { trips: [{ ...hidden, status: 'archived', withheld: 'hidden' }] } }),
    'POST /v1/produce': () => (refused ? { status: 400, json: { error: LINK } } : { status: 202, json: {} }),
  })
  await page.goto(`/?${OWNER}`)
  const list = page.getByRole('region', { name: 'Hidden and held trips' })
  await expectFits(page, list.locator('.atlas-owner-name'), 'the list of hidden trips')

  await list.getByRole('button', { name: 'Re-publish' }).click()
  await dialog(page).getByRole('button', { name: 'Publish now' }).click()
  await expectFits(page, dialog(page).getByRole('alert'), 'a refused publish')
  await cancel(page)
  await expectFits(page, list.locator('.atlas-owner-status'), "a refused publish in the trip's row")

  const strays = page.locator('section[aria-label="Stray captures"]')
  const note = strays.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Edit note' }) })
  await note.getByRole('button', { name: 'Edit note' }).click()
  await expectFits(page, note.getByRole('status'), 'a text that could not be read')

  refused = false
  await note.getByRole('button', { name: 'Delete note' }).click()
  await expectFits(page, dialog(page).locator('.dialog-subject'), 'the question before a stray is deleted')
  await dialog(page).getByRole('button', { name: 'Delete' }).click()
  await expectFits(page, strays.locator('.atlas-stray-status'), 'the line about a deleted stray')
  await list.getByRole('button', { name: 'Delete…' }).click()
  await dialog(page).getByRole('button', { name: 'Delete trip' }).click()
  await expectFits(page, list.locator('.atlas-owner-left'), 'the line about a deleted trip')
})

test("a refused token's reason keeps to the homepage's list", async ({ page }) => {
  await serveLongAtlas(page)
  await mockApi(page, { 'GET /v1/trips': () => ({ status: 401, json: { error: LINK } }) })
  await page.goto(`/?${OWNER}`)
  await expectFits(page, page.locator('.atlas-owner-refused'), 'the refusal')
})

test('the error screen of a trip keeps a long address and a long reason in their boxes', async ({ page }) => {
  await page.route(`**/trips/${NAME}/**`, (route) => route.fulfill({ status: 404, body: 'Not Found' }))
  await mockApi(page)
  await page.goto(`/?trip=trips/${NAME}`)
  await expectFits(page, page.getByRole('alert'), 'the failure')

  await page.goto(`/?trip=trips/${NAME}${OWNER}`)
  await page.getByRole('button', { name: 'Re-publish' }).click()
  await dialog(page).getByRole('button', { name: 'Publish now' }).click()
  await expectFits(page, dialog(page).getByRole('alert'), 'a refused publish')
  await cancel(page)
  await expectFits(page, page.getByTestId('republish-status'), 'a refused publish on the screen')
})
