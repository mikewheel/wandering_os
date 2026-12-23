import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eventName } from '../src/lib/ownerRules'
import type { EvType } from '../src/types'
import { expect, test } from './harness'
import { NO_EVENT, readCall, type ApiCall } from './produce'

/**
 * Stray captures on the homepage in owner mode (PRD §9.7): Edit and Delete in
 * each stray's row and in its map popup, against the API mocked at
 * `/mock-api`. The atlas keeps a 200-character excerpt of a stray's text, so
 * Edit starts from the whole text, which `GET /v1/events/{eventId}` answers.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
interface Stray {
  eventId: string
  type: EvType
  t: string
  coords: [number, number] | null
  text: string | null
  replyTo?: string
}
const atlas = JSON.parse(readFileSync(join(fixturesDir, 'atlas', 'data.json'), 'utf8')) as {
  trips: unknown[]
  strays: Stray[]
}
const NOTE = atlas.strays.find((s) => s.type === 'note' && s.coords !== null)!
const PHOTO = atlas.strays.find((s) => s.type === 'photo' && s.coords !== null)!
/** The note's whole text, longer than the atlas keeps. */
const FULL_TEXT = `${NOTE.text} Later the ferry came back for the bikes, and the gulls went with it, one post at a time.`
const EXCERPT = FULL_TEXT.slice(0, 200)
/** A whole caption for the photo, longer than the atlas keeps. */
const PHOTO_CAPTION =
  `${PHOTO.text} The tower came out of the fog at four, the ferry to Sausalito ran full both ways, ` +
  'and the bikes stood three deep at the stern until the light went flat over the water and the bridge.'
/** A question to the bot, and the bot's reply, which the atlas marks with its question. */
const QUESTION: Stray = {
  ...NOTE,
  eventId: '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9',
  text: '@bot which ferry is this?',
  coords: [-122.3, 37.81],
}
const REPLY: Stray = {
  ...QUESTION,
  eventId: '2c3d4e5f-6071-4829-93a4-b5c6d7e8f90a',
  type: 'bot_reply',
  text: 'The one to Alameda.',
  coords: [-122.32, 37.79],
  replyTo: QUESTION.eventId,
}
const OWNER_URL = '/?api=/mock-api&token=owner-secret'

/**
 * Serves the fixture atlas with the note cut to its excerpt, as the publisher
 * writes a long note, and answers the API: the owner's trip list (empty), a
 * stray's whole text, and `POST /v1/produce` with 202, or with the API's 400
 * when it carries no event. With `photoCaption`, the photo has that caption,
 * and the atlas its excerpt. The atlas lists the strays of `more` too. Returns
 * the calls of /v1/produce.
 */
async function mockSiteAndApi(
  page: Page,
  { photoCaption, more = [] }: { photoCaption?: string; more?: Stray[] } = {},
): Promise<ApiCall[]> {
  const wholeTexts = new Map([[NOTE.eventId, FULL_TEXT]])
  if (photoCaption !== undefined) wholeTexts.set(PHOTO.eventId, photoCaption)
  const served = {
    ...atlas,
    strays: [...atlas.strays, ...more].map((s) => {
      const whole = wholeTexts.get(s.eventId)
      return whole === undefined ? s : { ...s, text: whole.slice(0, 200) }
    }),
  }
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(served) })
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
  const sent: ApiCall[] = []
  await page.route('**/mock-api/**', async (route) => {
    const call = await readCall(route.request())
    if (call.event !== undefined) {
      sent.push(call)
      const answer = call.event ? { status: 202, body: { duplicate: false } } : { status: 400, body: NO_EVENT }
      return route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
    }
    const stray = atlas.strays.find((s) => call.path === `/mock-api/v1/events/${s.eventId}`)
    const answer = stray
      ? {
          eventId: stray.eventId,
          tripId: null,
          type: stray.type,
          text: wholeTexts.get(stray.eventId) ?? stray.text,
          edited: false,
          deleted: false,
        }
      : { trips: [] }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) })
  })
  return sent
}

test.beforeEach(async ({ page }) => {
  // The sample live trip has fixed dates; a trip silent for 6 h is not live.
  await page.clock.setFixedTime(new Date('2026-07-02T16:45:41.886Z'))
})

const straysPanel = (page: Page) => page.locator('section[aria-label="Stray captures"]')
const rowOf = (page: Page, text: string) => straysPanel(page).getByRole('listitem').filter({ hasText: text })

/** Opens the photo's popup from its row, and waits for its thumbnail and the owner's buttons. */
async function openPhotoPopup(page: Page): Promise<Locator> {
  await rowOf(page, PHOTO.text!).getByRole('button', { name: new RegExp(PHOTO.text!) }).click()
  const popup = page.locator('.atlas-popup')
  await expect(popup).toContainText(PHOTO.text!)
  await expect(popup.getByRole('button', { name: 'Edit caption' })).toBeVisible()
  await expect(popup.locator('.atlas-popup-thumb')).toHaveJSProperty('complete', true)
  return popup
}

/**
 * Whether `part` of the popup lies within the map. The map eases to the
 * stray, as far below its centre as the popup above it needs to fit, or, in a
 * map shorter than the popup, as the owner's buttons at its bottom need.
 */
async function inMap(page: Page, part: Locator): Promise<boolean> {
  const map = (await page.getByRole('region', { name: 'Atlas map' }).boundingBox())!
  const box = (await part.boundingBox())!
  return (
    box.x >= map.x &&
    box.x + box.width <= map.x + map.width &&
    box.y >= map.y &&
    box.y + box.height <= map.y + map.height
  )
}

test('the owner edits a long stray from the homepage, starting from its whole text', async ({ page }) => {
  const sent = await mockSiteAndApi(page)
  await page.goto(OWNER_URL)

  const row = rowOf(page, EXCERPT)
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Edit note' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit note' })
  const field = dialog.getByRole('textbox', { name: 'Note' })
  await expect(field).toHaveValue(FULL_TEXT)

  const edited = 'Oakland ferry dock at dusk. The bay did not care.'
  await field.fill(edited)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(rowOf(page, edited).getByRole('status')).toHaveText(
    'Saved. The public homepage shows it within two minutes.',
  )
  await expect(straysPanel(page).getByText(EXCERPT)).toHaveCount(0)
  await expect(page.locator('.atlas-stray-marker[data-type="note"]')).toHaveAttribute(
    'aria-label',
    `Stray note: ${edited}`,
  )
  expect(sent).toHaveLength(1)
  expect(sent[0]!.authorization).toBe('Bearer owner-secret')
  expect(sent[0]!.event).toMatchObject({
    type: 'event_edit',
    tripId: null,
    text: edited,
    meta: { targetEventId: NOTE.eventId },
  })
})

test("a note's text that arrives late opens no editor over the caption the owner is typing", async ({ page }) => {
  await mockSiteAndApi(page)
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  await page.route(`**/mock-api/v1/events/${NOTE.eventId}`, async (route) => {
    await held
    await route.fallback()
  })
  await page.goto(OWNER_URL)
  const editNote = rowOf(page, EXCERPT).getByRole('button', { name: /^(Edit note|Loading…)$/ })
  await editNote.click()
  await expect(editNote).toHaveText('Loading…')

  await rowOf(page, PHOTO.text!).getByRole('button', { name: 'Edit caption' }).click()
  const caption = page.getByRole('dialog', { name: 'Edit caption' }).getByRole('textbox')
  await expect(caption).toBeFocused()
  await caption.fill('Typed before')
  answer()
  await expect(editNote).toHaveText('Edit note')
  await page.keyboard.type(' and after')
  await expect(caption).toHaveValue('Typed before and after')
  await expect(page.getByRole('dialog')).toHaveCount(1)
})

test('the owner edits a caption from its map popup, which shows the new caption in place', async ({ page }) => {
  expect(PHOTO_CAPTION.length).toBeGreaterThan(200)
  const sent = await mockSiteAndApi(page, { photoCaption: PHOTO_CAPTION })
  await page.goto(OWNER_URL)

  const popup = await openPhotoPopup(page)
  await expect(popup.locator('.atlas-popup-text')).toHaveText(PHOTO_CAPTION.slice(0, 200))
  const edit = popup.getByRole('button', { name: 'Edit caption' })
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit caption' })
  const field = dialog.getByRole('textbox', { name: 'Caption' })
  await expect(field).toHaveValue(PHOTO_CAPTION)

  const edited = 'Bridge errand. The fog lifted at noon.'
  await field.fill(edited)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)

  // The open popup takes the new caption, and keeps its buttons, focus and place in the map.
  await expect(popup.locator('.atlas-popup-text')).toHaveText(edited)
  await expect(popup.locator('.atlas-popup-thumb')).toHaveAttribute('alt', edited)
  await expect(popup.getByRole('status')).toHaveText('Saved. The public homepage shows it within two minutes.')
  await expect(edit).toBeFocused()
  await expect.poll(() => inMap(page, popup)).toBe(true)
  await expect(rowOf(page, edited)).toBeVisible()
  expect(sent).toHaveLength(1)
  expect(sent[0]!.event).toMatchObject({
    type: 'event_edit',
    tripId: null,
    text: edited,
    meta: { targetEventId: PHOTO.eventId },
  })
})

test('the owner deletes a stray from its map popup, after a confirmation', async ({ page }) => {
  const sent = await mockSiteAndApi(page)
  await page.goto(OWNER_URL)
  const markers = page.locator('.atlas-stray-marker')
  await expect(markers).toHaveCount(atlas.strays.filter((s) => s.coords !== null).length)

  const popup = await openPhotoPopup(page)
  await expect.poll(() => inMap(page, popup)).toBe(true)
  await popup.getByRole('button', { name: 'Delete photo' }).click()

  const dialog = page.getByRole('alertdialog', { name: 'Delete this photo?' })
  await expect(dialog.getByText(eventName(PHOTO), { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(sent).toEqual([])
  await popup.getByRole('button', { name: 'Delete photo' }).click()
  await dialog.getByRole('button', { name: 'Delete' }).click()

  await expect(popup).toHaveCount(0)
  await expect(rowOf(page, PHOTO.text!)).toHaveCount(0)
  await expect(markers).toHaveCount(atlas.strays.filter((s) => s.coords !== null).length - 1)
  await expect(
    straysPanel(page).getByText(`Deleted: ${eventName(PHOTO)}. The public homepage drops it within two minutes.`),
  ).toBeVisible()
  await expect(straysPanel(page).getByRole('heading', { name: 'Stray captures' })).toBeFocused()
  await expect(page.locator('.trip-facts')).toContainText(`${atlas.strays.length - 1} stray captures`)
  expect(sent).toHaveLength(1)
  expect(sent[0]!.event).toMatchObject({ type: 'event_delete', tripId: null, meta: { targetEventId: PHOTO.eventId } })
})

test('a deleted question to the bot takes the reply along, with its marker and its open popup', async ({ page }) => {
  const sent = await mockSiteAndApi(page, { more: [QUESTION, REPLY] })
  await page.goto(OWNER_URL)
  const markers = page.locator('.atlas-stray-marker')
  const located = atlas.strays.filter((s) => s.coords !== null).length
  await expect(markers).toHaveCount(located + 2)

  await rowOf(page, REPLY.text!).getByRole('button', { name: new RegExp(REPLY.text!) }).click()
  const popup = page.locator('.atlas-popup')
  await expect(popup).toContainText(REPLY.text!)

  await rowOf(page, QUESTION.text!).getByRole('button', { name: 'Delete note' }).click()
  const question = page.getByRole('alertdialog', { name: 'Delete this note?' })
  await expect(question).toContainText("The bot's reply to it is deleted too.")
  await question.getByRole('button', { name: 'Delete' }).click()

  await expect(rowOf(page, QUESTION.text!)).toHaveCount(0)
  await expect(rowOf(page, REPLY.text!)).toHaveCount(0)
  await expect(popup).toHaveCount(0)
  await expect(markers).toHaveCount(located)
  await expect(page.locator('.trip-facts')).toContainText(`${atlas.strays.length} stray captures`)
  expect(sent).toHaveLength(1)
  expect(sent[0]!.event).toMatchObject({ type: 'event_delete', tripId: null, meta: { targetEventId: QUESTION.eventId } })
})

test('a visitor gets no Edit or Delete on the strays', async ({ page }) => {
  const sent = await mockSiteAndApi(page)
  await page.goto('/?api=/mock-api')

  await expect(rowOf(page, EXCERPT)).toBeVisible()
  await expect(straysPanel(page).getByRole('group', { name: 'Owner actions' })).toHaveCount(0)
  expect(sent).toEqual([])
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  test('the stray buttons are 44 px high and on screen', async ({ page }) => {
    await mockSiteAndApi(page)
    await page.goto(OWNER_URL)

    const buttons = straysPanel(page).getByRole('group', { name: 'Owner actions' }).getByRole('button')
    await expect(buttons.first()).toBeVisible()
    for (const button of await buttons.all()) {
      await button.scrollIntoViewIfNeeded()
      const box = (await button.boundingBox())!
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(375)
    }
  })

  test("a stray's popup keeps its owner buttons in the map, 44 px high", async ({ page }) => {
    await mockSiteAndApi(page)
    await page.goto(OWNER_URL)

    const popup = await openPhotoPopup(page)
    const owner = popup.getByRole('group', { name: 'Owner actions' })
    await expect.poll(() => inMap(page, owner)).toBe(true)
    for (const button of await owner.getByRole('button').all()) {
      const box = (await button.boundingBox())!
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(375)
    }
  })
})
