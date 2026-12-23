import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AtlasStrayEntry } from '../src/lib/atlas'
import { moveFingers } from './fingers'
import { expect, test } from './harness'
import { serveTiles } from './tiles'

/**
 * A stray's popup on the homepage's map (PRD §9.7). It opens above its stray,
 * and the map eases until the whole popup fits, clear of the basemap menu and
 * with nothing over it. A visitor's popup holds the capture, and the owner's
 * also Edit and Delete, against the API mocked at `/mock-api`.
 */

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const atlas = JSON.parse(readFileSync(join(fixtures, 'atlas', 'data.json'), 'utf8')) as {
  trips: { id: string; route: [number, number][] }[]
  strays: AtlasStrayEntry[]
}
const ofType = (type: string) => atlas.strays.find((stray) => stray.type === type)!
const VIDEO_FILE = join(fixtures, 'sf-video', 'assets', '1fecabe5-6de8-83cf-a6e1-594779509133.mp4')

/** As long as a stray's text gets on the homepage. */
const LONG_TEXT = 'The ferry came back for the bikes, and the gulls went with it, one post at a time. '.repeat(3).slice(0, 200)

/** A stray of each kind that the map shows, and one of each that is hard to fit. */
const STRAYS: AtlasStrayEntry[] = [
  { ...ofType('note'), eventId: 'note', coords: [-122.27, 37.8] },
  { ...ofType('note'), eventId: 'long-note', coords: [-122.31, 37.8], text: LONG_TEXT },
  {
    ...ofType('note'),
    eventId: 'link-note',
    coords: [-122.35, 37.8],
    text: `Timetable: https://example.com/${'oakland_to_san_francisco_weekend_timetable_'.repeat(3)}2026.pdf`,
  },
  { ...ofType('photo'), eventId: 'photo', coords: [-122.39, 37.8] },
  { ...ofType('photo'), eventId: 'long-photo', coords: [-122.43, 37.8], text: LONG_TEXT },
  { ...ofType('photo'), eventId: 'upright-photo', coords: [-122.47, 37.8], text: 'The tower, upright', thumb: 'assets/upright.jpg' },
  {
    ...ofType('photo'),
    eventId: 'upright-video',
    type: 'video',
    coords: [-122.27, 37.76],
    text: 'The ferry, upright',
    thumb: 'assets/upright.jpg',
    media: { kind: 'video', src: 'assets/upright.mp4', durationSec: 3, w: 720, h: 1280 },
  },
  { ...ofType('audio'), eventId: 'voice-note', coords: [-122.31, 37.76], text: LONG_TEXT },
]

const VISITOR_URL = '/?style=osm'
const OWNER_URL = '/?api=/mock-api&token=owner-secret&style=osm'

/** Width and height of the pictures that the tests serve, for a photo's thumbnail and a video's poster. */
const PICTURES: Record<string, [number, number]> = {
  'upright.jpg': [180, 320],
  'panorama.jpg': [320, 80],
  'tiny.jpg': [80, 60],
}
const picture = ([width, height]: [number, number]) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`

/**
 * Serves an atlas with the strays that `strays` gives at each load, their
 * files, the map's tiles, and an owner API with no hidden trip.
 */
async function mockSite(page: Page, strays: () => AtlasStrayEntry[] = () => STRAYS): Promise<void> {
  await serveTiles(page)
  await page.route('**/atlas/data.json', (route) => route.fulfill({ json: { ...atlas, strays: strays() } }))
  await page.route('**/atlas/assets/*', (route) => {
    const file = basename(new URL(route.request().url()).pathname)
    if (PICTURES[file]) return route.fulfill({ contentType: 'image/svg+xml', body: picture(PICTURES[file]) })
    return route.fulfill({ path: file === 'upright.mp4' ? VIDEO_FILE : join(fixtures, 'atlas', 'assets', file) })
  })
  await page.route('**/mock-api/**', (route) => route.fulfill({ json: { trips: [] } }))
}

/** The part of the page's MapLibre map, `window.__wos.map`, that the tests use. */
type MapProbe = {
  easeTo(options: object, eventData?: object): MapProbe
  getCenter(): { toArray(): [number, number] }
  getLayer(id: string): unknown
  getZoom(): number
  isMoving(): boolean
  jumpTo(options: { center: [number, number]; zoom: number }): void
  on(type: 'moveend', listener: () => void): void
  project(at: [number, number]): { x: number; y: number }
  queryRenderedFeatures(at: { x: number; y: number }, options: { layers: string[] }): unknown[]
}

const popupOf = (page: Page): Locator => page.locator('.atlas-popup')
const rowOf = (page: Page, eventId: string): Locator =>
  page.locator(`li[data-event-id="${eventId}"] button.atlas-stray-row`)
const closeButton = (page: Page): Locator => popupOf(page).getByRole('button', { name: 'Close popup' })

/** Waits for the map and its markers. The list is on the page just before them, and until then its rows open nothing. */
const mapReady = (page: Page): Promise<void> => page.locator('.atlas-stray-marker').first().waitFor({ state: 'attached' })

/** Opens a stray's popup from its row in the list, or from its marker on the map, and waits for what it holds. */
async function openPopup(page: Page, eventId: string, from: 'list' | 'map', owner: boolean): Promise<Locator> {
  await mapReady(page)
  if (from === 'list') {
    await rowOf(page, eventId).click()
  } else {
    const { coords } = STRAYS.find((stray) => stray.eventId === eventId)!
    await page.evaluate((center) => {
      const { map } = (window as never as { __wos: { map: MapProbe } }).__wos
      map.jumpTo({ center, zoom: 14 })
    }, coords!)
    // The markers come in the order of the atlas.
    await page.locator('.atlas-stray-marker').nth(STRAYS.findIndex((stray) => stray.eventId === eventId)).click()
  }
  const popup = popupOf(page)
  await expect(popup.locator(`.atlas-popup-body[data-event-id="${eventId}"]`)).toBeVisible()
  await expect(closeButton(page)).toBeFocused()
  if (owner) await expect(popup.getByRole('group', { name: 'Owner actions' })).toBeVisible()
  const thumb = popup.locator('.atlas-popup-thumb')
  if (await thumb.count()) await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
  return popup
}

/** Waits until the map has come to rest under the open popup. */
const mapAtRest = (page: Page): Promise<void> =>
  page.evaluate(async () => {
    const { map } = (window as never as { __wos: { map: MapProbe } }).__wos
    const frame = () => new Promise(requestAnimationFrame)
    // The map starts to ease in the frame in which the popup changes size.
    do {
      await frame()
      await frame()
    } while (map.isMoving())
  })

const mapCenter = (page: Page) =>
  page.evaluate(() => (window as never as { __wos: { map: MapProbe } }).__wos.map.getCenter().toArray())
const mapZoom = (page: Page) => page.evaluate(() => (window as never as { __wos: { map: MapProbe } }).__wos.map.getZoom())

/** What a reader cannot see or press of the open popup. Empty for a popup that is whole. */
async function faults(page: Page): Promise<string[]> {
  await mapAtRest(page)
  return page.evaluate(() => {
    const popup = document.querySelector('.atlas-popup .maplibregl-popup-content')!
    const boxOf = (el: Element) => el.getBoundingClientRect()
    const inside = (inner: DOMRect, outer: DOMRect) =>
      inner.left >= outer.left - 0.5 &&
      inner.right <= outer.right + 0.5 &&
      inner.top >= outer.top - 0.5 &&
      inner.bottom <= outer.bottom + 0.5
    const found = new Set<string>()

    const edge = boxOf(popup)
    if (!inside(edge, boxOf(document.querySelector('.map-canvas')!))) found.add('reaches out of the map')
    const menu = boxOf(document.querySelector('.map-style-switcher')!)
    if (edge.top < menu.bottom && edge.left < menu.right) found.add('reaches the basemap menu')
    // The corners are round.
    for (let x = edge.left + 4; x < edge.right - 3; x += 8) {
      for (let y = edge.top + 4; y < edge.bottom - 3; y += 8) {
        const top = document.elementFromPoint(x, y)
        if (!top) found.add('is off the screen')
        else if (!popup.contains(top)) found.add(`lies under ${top.closest('[class]')?.className}`)
      }
    }
    for (const control of popup.querySelectorAll('audio, video, button')) {
      const box = boxOf(control)
      const name = control.textContent || control.localName
      if (!inside(box, edge)) found.add(`cuts off ${name}`)
      else if (!control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) found.add(`hides ${name}`)
    }
    const text = popup.querySelector('.atlas-popup-text')!
    if (text.scrollWidth > text.clientWidth) found.add('lets its text run out at the side')
    const capture = popup.querySelector<HTMLElement>('.atlas-popup-capture')!
    if (capture.scrollHeight > capture.clientHeight && capture.tabIndex !== 0) found.add('scrolls for a pointer alone')
    // The time is the last line of the capture. Scrolling brings it into the popup.
    const time = popup.querySelector('.atlas-popup-meta')!
    time.scrollIntoView({ block: 'nearest' })
    const line = boxOf(time)
    if (!inside(line, edge) || !time.contains(document.elementFromPoint(line.x + 2, line.y + line.height / 2))) found.add('hides its last line')
    return [...found]
  })
}

const VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 393, height: 740 },
  { width: 430, height: 932 },
  { width: 700, height: 800 },
  { width: 820, height: 1106 },
  { width: 1280, height: 800 },
]

for (const viewport of VIEWPORTS) {
  for (const who of ['visitor', 'owner'] as const) {
    test(`${viewport.width} px wide: ${who === 'owner' ? "the owner's" : "a visitor's"} popup is whole, with nothing over it`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await mockSite(page)
      await page.goto(who === 'owner' ? OWNER_URL : VISITOR_URL)

      const found: string[] = []
      for (const [i, { eventId }] of STRAYS.entries()) {
        const from = i % 2 === 0 ? 'list' : 'map'
        await openPopup(page, eventId, from, who === 'owner')
        for (const fault of await faults(page)) found.push(`${eventId}, opened from the ${from}, ${fault}`)
      }
      expect(found).toEqual([])
    })
  }
}

/** So far north and so far south that little of the world lies beyond them. */
const NORTH_PHOTO: AtlasStrayEntry = { ...ofType('photo'), eventId: 'north-photo', coords: [-21.9, 64.1], text: 'A harbor in Iceland' }
const SOUTH_PHOTO: AtlasStrayEntry = { ...ofType('photo'), eventId: 'south-photo', coords: [166.67, -77.85], text: 'A harbor in Antarctica' }

for (const viewport of [{ width: 375, height: 667 }, { width: 1280, height: 800 }]) {
  for (const who of ['visitor', 'owner'] as const) {
    test(`${viewport.width} px wide, with the whole world on the map: ${who === 'owner' ? "the owner's" : "a visitor's"} popup is whole`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      const strays = [...STRAYS.filter(({ eventId }) => ['note', 'photo', 'upright-photo'].includes(eventId)), NORTH_PHOTO, SOUTH_PHOTO]
      await mockSite(page, () => strays)
      await page.goto(who === 'owner' ? OWNER_URL : VISITOR_URL)
      await expect(page.locator('.atlas-stray-marker')).toHaveCount(strays.length)

      const found: string[] = []
      for (const { eventId } of strays) {
        // The homepage opens about this far out once its trips lie on two continents.
        await page.evaluate(() => (window as never as { __wos: { map: MapProbe } }).__wos.map.jumpTo({ center: [0, 20], zoom: 0 }))
        await openPopup(page, eventId, 'list', who === 'owner')
        for (const fault of await faults(page)) found.push(`${eventId} ${fault}`)
      }
      expect(found).toEqual([])
    })
  }
}

test('a picture that is low by itself keeps its height, and a small one its size', async ({ page }) => {
  await mockSite(page, () => [
    { ...ofType('photo'), eventId: 'panorama', coords: [-122.39, 37.8], thumb: 'assets/panorama.jpg' },
    { ...ofType('photo'), eventId: 'tiny', coords: [-122.43, 37.8], thumb: 'assets/tiny.jpg' },
  ])
  await page.goto(VISITOR_URL)
  for (const [eventId, size] of [
    ['panorama', { width: 240, height: 60 }],
    ['tiny', { width: 80, height: 60 }],
  ] as const) {
    const popup = await openPopup(page, eventId, 'list', false)
    await mapAtRest(page)
    expect(await popup.locator('.atlas-popup-thumb').boundingBox(), eventId).toMatchObject(size)
  }
})

/** Serves a note, and a photo whose picture waits until the test calls the function returned. */
async function mockLatePhoto(page: Page): Promise<() => void> {
  await mockSite(page, () => [
    { ...ofType('note'), eventId: 'note', coords: [-122.27, 37.8] },
    { ...ofType('photo'), eventId: 'late-photo', coords: [-122.43, 37.8], thumb: 'assets/late.jpg' },
  ])
  let send = () => {}
  const sent = new Promise<void>((resolve) => (send = resolve))
  await page.route('**/atlas/assets/late.jpg', async (route) => {
    await sent
    await route.fulfill({ contentType: 'image/svg+xml', body: picture([320, 240]) })
  })
  return send
}

/** Opens the photo's popup, whose picture is still on its way, and gives what sends it and waits until it is in the popup. */
async function openLatePhoto(page: Page): Promise<() => Promise<void>> {
  const send = await mockLatePhoto(page)
  await page.goto(VISITOR_URL)
  await rowOf(page, 'late-photo').click()
  await expect(closeButton(page)).toBeFocused()
  await mapAtRest(page)
  const heightOf = async () => (await popupOf(page).boundingBox())!.height
  const before = await heightOf()
  return async () => {
    send()
    await expect.poll(heightOf).toBeGreaterThan(before)
    await mapAtRest(page)
  }
}

test('a picture that arrives after the reader has dragged the map leaves the map where it is', async ({ page }) => {
  const sendPicture = await openLatePhoto(page)
  const opened = await mapCenter(page)
  const canvas = (await page.locator('.map-canvas').boundingBox())!
  await page.mouse.move(canvas.x + 60, canvas.y + 300)
  await page.mouse.down()
  await page.mouse.move(canvas.x + 160, canvas.y + 300, { steps: 5 })
  await page.mouse.up()
  await mapAtRest(page)
  const dragged = await mapCenter(page)
  expect(dragged[0]).toBeLessThan(opened[0])

  await sendPicture()
  expect(await mapCenter(page)).toEqual(dragged)
})

/** A point of the map on a phone, below the popup and above the trip card. */
const freePoint = async (page: Page) => {
  const { x, y } = (await page.locator('.map-canvas').boundingBox())!
  return { x: x + 30, y: y + 220 }
}

/** Zooms before the picture arrives. With the picture the popup is whole, at the zoom that the reader chose. */
async function zoomBeforePicture(page: Page, zoom: () => Promise<void>): Promise<void> {
  const sendPicture = await openLatePhoto(page)
  const opened = await mapZoom(page)
  await zoom()
  await expect.poll(() => mapZoom(page)).not.toBe(opened)
  await mapAtRest(page)
  const zoomed = await mapZoom(page)

  await sendPicture()
  expect(await faults(page)).toEqual([])
  expect(await mapZoom(page)).toBeCloseTo(zoomed, 5)
}

const ZOOMS: Record<string, (page: Page) => Promise<void>> = {
  'the plus button': (page) => page.locator('.maplibregl-ctrl-zoom-in').click(),
  'the minus button': (page) => page.locator('.maplibregl-ctrl-zoom-out').click(),
  'the wheel': async (page) => {
    const { x, y } = await freePoint(page)
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, 200)
  },
}
for (const [how, zoom] of Object.entries(ZOOMS)) {
  test(`a picture that arrives after the reader has zoomed with ${how} brings the whole popup into view`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 })
    await zoomBeforePicture(page, () => zoom(page))
  })
}

test.describe('fingers on the map', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'swipes and pinches go through the Chrome DevTools Protocol')
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true })

  test('a picture that arrives after a pinch brings the whole popup into view', async ({ page }) => {
    await zoomBeforePicture(page, async () => {
      // The thumb rests while the other finger moves out, which takes the middle between them along.
      const thumb = await freePoint(page)
      await moveFingers(page, [thumb, { ...thumb, x: thumb.x + 60 }], [thumb, { ...thumb, x: thumb.x + 200 }])
    })
  })

  test('a picture that arrives after a finger has dragged the map leaves the map where it is', async ({ page }) => {
    const sendPicture = await openLatePhoto(page)
    const opened = await mapCenter(page)
    const finger = await freePoint(page)
    await moveFingers(page, [finger], [{ ...finger, x: finger.x + 150 }])
    await mapAtRest(page)
    const dragged = await mapCenter(page)
    expect(dragged[0]).toBeLessThan(opened[0])

    await sendPicture()
    expect(await mapCenter(page)).toEqual(dragged)
  })
})

test('a picture that arrives after its popup has closed leaves the map where it is', async ({ page }) => {
  const send = await mockLatePhoto(page)
  await page.goto(VISITOR_URL)
  await rowOf(page, 'late-photo').click()
  const late = (await popupOf(page).locator('.atlas-popup-thumb').elementHandle())!
  await openPopup(page, 'note', 'list', false)
  await mapAtRest(page)
  const place = await mapCenter(page)

  send()
  await late.evaluate((img: HTMLImageElement) => img.decode())
  await mapAtRest(page)
  expect(await mapCenter(page)).toEqual(place)
})

test("a line under the owner's buttons keeps what it pushes out of view in reach", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await mockSite(page)
  await page.route('**/mock-api/v1/events/**', (route) => route.fulfill({ status: 404, json: { error: 'not archived yet' } }))
  await page.goto(OWNER_URL)
  const popup = await openPopup(page, 'photo', 'list', true)
  expect(await faults(page)).toEqual([])
  await popup.getByRole('button', { name: 'Edit caption' }).click()
  await expect(popup.getByRole('status')).toContainText('Loading the text failed')
  expect(await faults(page)).toEqual([])
})

test('a trip card pinned on a narrow map lies under the popup', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 700 })
  await mockSite(page)
  await page.goto(OWNER_URL)
  // A mouse click on a route pins the card of its trip.
  const { route } = atlas.trips.find((trip) => trip.id === 'sf-archived')!
  const point = await page.waitForFunction((at) => {
    const map = (window as never as { __wos?: { map: MapProbe } }).__wos?.map
    if (!map?.getLayer('atlas-routes-hit')) return null
    const { x, y } = map.project(at)
    if (map.queryRenderedFeatures({ x, y }, { layers: ['atlas-routes-hit'] }).length === 0) return null
    const canvas = document.querySelector('.map-canvas')!.getBoundingClientRect()
    return { x: canvas.x + x, y: canvas.y + y }
  }, route[Math.floor(route.length / 2)]!)
  const { x, y } = (await point.jsonValue())!
  await page.mouse.click(x, y)
  const card = page.getByTestId('atlas-trip-card')
  await expect(card).toBeVisible()

  await openPopup(page, 'photo', 'list', true)
  expect(await faults(page)).toEqual([])
  await expect(card).toBeVisible()
})

test('the popup fits the map again after a phone is turned on its side', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 740 })
  await mockSite(page)
  await page.goto(OWNER_URL)
  await openPopup(page, 'long-photo', 'list', true)
  expect(await faults(page)).toEqual([])
  await page.setViewportSize({ width: 740, height: 393 })
  await page.locator('.map-canvas').evaluate((map) => map.scrollIntoView({ block: 'start' }))
  await expect.poll(() => faults(page)).toEqual([])
})

test('a map that the reader has moved on stays there when the phone is turned', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 740 })
  await mockSite(page)
  await page.goto(OWNER_URL)
  const popup = await openPopup(page, 'photo', 'list', true)
  await mapAtRest(page)
  const opened = await mapCenter(page)
  await page.locator('.map-canvas .maplibregl-canvas').focus()
  await page.keyboard.press('ArrowLeft')
  await mapAtRest(page)
  const left = await mapCenter(page)
  expect(left[0]).toBeLessThan(opened[0])

  const heightOf = async () => (await popup.boundingBox())!.height
  const before = await heightOf()
  await page.setViewportSize({ width: 740, height: 393 })
  await expect.poll(heightOf).toBeLessThan(before)
  await mapAtRest(page)
  const [lng, lat] = await mapCenter(page)
  expect(lng).toBeCloseTo(left[0], 5)
  expect(lat).toBeCloseTo(left[1], 5)
})

test('a map that the reader has zoomed with the wheel stays there when the window changes size', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockSite(page)
  await page.goto(OWNER_URL)
  const popup = await openPopup(page, 'long-photo', 'list', true)
  await mapAtRest(page)
  const opened = await mapZoom(page)
  const canvas = (await page.locator('.map-canvas').boundingBox())!
  await page.mouse.move(canvas.x + 60, canvas.y + 200)
  await page.mouse.wheel(0, -100)
  await expect.poll(() => mapZoom(page)).toBeGreaterThan(opened)
  await mapAtRest(page)
  const zoomed = await mapCenter(page)

  const heightOf = async () => (await popup.boundingBox())!.height
  const before = await heightOf()
  await page.setViewportSize({ width: 1240, height: 480 })
  await expect.poll(heightOf).toBeLessThan(before)
  await mapAtRest(page)
  const [lng, lat] = await mapCenter(page)
  expect(lng).toBeCloseTo(zoomed[0], 5)
  expect(lat).toBeCloseTo(zoomed[1], 5)
})

/** Notes from now on where the map comes to rest, and in how many stretches of frames it moves. */
const watchMap = (page: Page) =>
  page.evaluate(() => {
    const { map } = (window as never as { __wos: { map: MapProbe } }).__wos
    const at = () => map.getCenter().toArray().map((degrees) => degrees.toFixed(5)).join(', ')
    const seen = { moves: 0, rests: [] as string[] }
    // An ease that replaces another ends that one on its way, which is no rest.
    const easeTo = map.easeTo.bind(map)
    let replacing = false
    map.easeTo = (...args) => {
      replacing = true
      easeTo(...args)
      replacing = false
      return map
    }
    let last = at()
    map.on('moveend', () => {
      if (replacing || at() === last) return
      last = at()
      seen.rests.push(last)
    })
    let moving = false
    const look = () => {
      if (map.isMoving() && !moving) seen.moves += 1
      moving = map.isMoving()
      requestAnimationFrame(look)
    }
    look()
    Object.assign(window, { __seen: seen })
  })
const mapSeen = (page: Page) =>
  page.evaluate(() => (window as never as { __seen: { moves: number; rests: string[] } }).__seen)

test("the map moves once to an owner's popup", async ({ page }) => {
  await mockSite(page)
  await page.goto(OWNER_URL)
  await expect(page.locator('.atlas-stray-marker')).toHaveCount(STRAYS.length)
  await watchMap(page)
  await openPopup(page, 'long-note', 'list', true)
  await mapAtRest(page)
  // A second move could start only after the first one has ended.
  await page.waitForTimeout(1_000)
  await mapAtRest(page)
  const { moves, rests } = await mapSeen(page)
  expect(rests).toHaveLength(1)
  expect(moves).toBe(1)
})

test('the map jumps to the popup for a reader who asks for less motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await mockSite(page)
  await page.goto(OWNER_URL)
  await expect(page.locator('.atlas-stray-marker')).toHaveCount(STRAYS.length)
  await watchMap(page)
  await openPopup(page, 'long-note', 'list', true)
  expect(await faults(page)).toEqual([])
  expect((await mapSeen(page)).moves).toBe(0)
})

test('the focus goes back to the row or the marker that a popup was opened from', async ({ page }) => {
  await mockSite(page)
  await page.goto(VISITOR_URL)
  await mapReady(page)
  const marker = page.locator('.atlas-stray-marker').first()
  for (const opener of [rowOf(page, 'note'), marker]) {
    await opener.focus()
    await page.keyboard.press('Enter')
    await expect(closeButton(page)).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(popupOf(page)).toHaveCount(0)
    await expect(opener).toBeFocused()
  }

  // A press on the map closes the popup too, and leaves the focus where the press put it.
  await openPopup(page, 'note', 'list', false)
  await mapAtRest(page)
  const map = (await page.locator('.map-canvas').boundingBox())!
  await page.mouse.click(map.x + 20, map.y + map.height - 20)
  await expect(popupOf(page)).toHaveCount(0)
  await expect(rowOf(page, 'note')).not.toBeFocused()
})

test("a tap just beside a popup's close button closes it on a phone, unless it lands on a player", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 740 })
  await mockSite(page)
  await page.goto(VISITOR_URL)
  const tapBeside = async () => {
    await mapAtRest(page)
    const box = (await closeButton(page).boundingBox())!
    await page.mouse.click(box.x - 8, box.y + box.height + 8)
  }
  // An iPhone draws a video's volume button there.
  await openPopup(page, 'upright-video', 'list', false)
  await tapBeside()
  await expect(popupOf(page)).toHaveCount(1)
  await openPopup(page, 'photo', 'list', false)
  await tapBeside()
  await expect(popupOf(page)).toHaveCount(0)
})

test('a tap on what a popup leaves in view of the zoom-out button zooms out on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await mockSite(page)
  await page.goto(OWNER_URL)
  await openPopup(page, 'photo', 'list', true)
  await mapAtRest(page)
  const popup = (await popupOf(page).locator('.maplibregl-popup-content').boundingBox())!
  const zoomOut = (await page.getByRole('button', { name: 'Zoom out' }).boundingBox())!
  const close = (await closeButton(page).boundingBox())!
  const middle = close.y + close.height / 2
  expect(middle).toBeGreaterThan(zoomOut.y)
  expect(middle).toBeLessThan(zoomOut.y + zoomOut.height)
  expect(popup.x + popup.width).toBeGreaterThan(zoomOut.x)

  const opened = await mapZoom(page)
  await page.mouse.click((popup.x + popup.width + zoomOut.x + zoomOut.width) / 2, middle)
  await expect.poll(() => mapZoom(page)).toBeLessThan(opened)
  await expect(popupOf(page)).toHaveCount(1)
})

/**
 * Serves `first`, and `next` each time the page loads the atlas again, which
 * it does every 30 s while a trip is live. The sample live trip is for 6
 * hours after its last event.
 */
async function mockLiveSite(page: Page, first: AtlasStrayEntry[], next: AtlasStrayEntry[]): Promise<void> {
  await page.clock.install({ time: new Date('2026-07-02T16:45:41.886Z') })
  let loads = 0
  await mockSite(page, () => (loads++ === 0 ? first : next))
}

/** Moves the clock on until the page has loaded the atlas again and shows `arrived`. */
const untilArrived = (page: Page, arrived: Locator) =>
  expect(async () => {
    await page.clock.fastForward(30_000)
    await expect(arrived).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })

test('an atlas that loads again leaves the open popup, its player and the focus alone', async ({ page }) => {
  const arrived: AtlasStrayEntry = { ...ofType('note'), eventId: 'arrived', text: 'Arrived while the popup was open.' }
  await mockLiveSite(page, STRAYS, [...STRAYS, arrived])
  await page.goto(OWNER_URL)

  const popup = await openPopup(page, 'upright-video', 'list', true)
  const edit = popup.getByRole('button', { name: 'Edit caption' })
  await edit.focus()
  await popup.locator('video').evaluate((player) => player.setAttribute('data-kept', ''))
  await mapAtRest(page)
  const place = await popup.boundingBox()

  await untilArrived(page, page.locator('li[data-event-id="arrived"]'))
  await expect(popup.locator('video[data-kept]')).toBeVisible()
  await expect(edit).toBeFocused()
  expect(await popup.boundingBox()).toEqual(place)
})

for (const from of ['list', 'map'] as const) {
  test(`the list's heading takes the focus when an atlas without the stray closes a popup opened from the ${from}`, async ({ page }) => {
    await mockLiveSite(page, STRAYS, STRAYS.slice(0, -1))
    await page.goto(VISITOR_URL)
    await expect(page.locator('.atlas-stray-marker')).toHaveCount(STRAYS.length)
    await openPopup(page, STRAYS.at(-1)!.eventId, from, false)
    await expect(async () => {
      await page.clock.fastForward(30_000)
      await expect(popupOf(page)).toHaveCount(0, { timeout: 2_000 })
    }).toPass({ timeout: 20_000 })
    await expect(page.getByRole('heading', { name: 'Stray captures' })).toBeFocused()
  })
}

test('a text that grows in a popup as high as the map allows can be scrolled', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const grown = STRAYS.map((stray) => (stray.eventId === 'photo' ? { ...stray, text: LONG_TEXT } : stray))
  await mockLiveSite(page, STRAYS, grown)
  await page.goto(OWNER_URL)

  const popup = await openPopup(page, 'photo', 'list', true)
  expect(await faults(page)).toEqual([])
  await untilArrived(page, popup.getByText(LONG_TEXT))
  expect(await faults(page)).toEqual([])
})
