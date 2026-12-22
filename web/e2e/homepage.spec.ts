import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from './harness'

/**
 * Homepage atlas (PRD §9.7): '/' with no ?trip= renders the world map of
 * every trip + the untripped strays. Locally the committed fixture atlas
 * (public/fixtures/atlas) stands in for the real atlas/data.json.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const atlas = JSON.parse(readFileSync(join(fixturesDir, 'atlas', 'data.json'), 'utf8')) as {
  trips: { id: string; name: string; status: string }[]
  strays: {
    eventId: string
    type: string
    coords: [number, number] | null
    text: string | null
    thumb: string | null
    media?: { kind: string; src: string; durationSec: number }
  }[]
}
const archivedTrip = atlas.trips.find((t) => t.status === 'archived')!
const locatedStray = atlas.strays.find((s) => s.coords !== null && s.type === 'note')!
const locationlessStray = atlas.strays.find((s) => s.coords === null)!
const photoStray = atlas.strays.find((s) => s.coords !== null && s.thumb !== null)!
const voiceStray = atlas.strays.find((s) => s.media?.kind === 'audio')!

test.beforeEach(async ({ page }) => {
  // The sample live trip has fixed dates; a trip silent for 6 h is not live.
  await page.clock.setFixedTime(new Date('2026-07-02T16:45:41.886Z'))
  // `vite preview` SPA-falls-back unknown paths to index.html (200 text/html),
  // but production CloudFront deliberately does NOT (see web-stack.ts): a
  // missing atlas/data.json is a definitive miss there. Emulate the honest
  // 404 so these specs exercise the real first-load path — definitive 404 →
  // committed fixture atlas (loadAtlasData never treats a transient failure
  // or an SPA-fallback 200 as license to present fixtures in production).
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.continue()
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
})

test("'/' renders the atlas: map, every trip, every stray (even location-less)", async ({ page }) => {
  await page.goto('/')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Atlas')
  await expect(page).toHaveTitle(/Atlas/)

  // The map came up (WebGL via swiftshader in CI) with zoom affordances.
  await expect(page.locator('.maplibregl-canvas')).toBeVisible()
  await expect(page.locator('.maplibregl-ctrl-zoom-in')).toBeVisible()

  // Side panel: every fixture trip listed with dates + counts.
  const tripsPanel = page.getByRole('complementary').locator('section[aria-label="Trips"]')
  for (const trip of atlas.trips) {
    await expect(tripsPanel.getByText(trip.name)).toBeVisible()
  }
  // A live trip shows its badge.
  await expect(tripsPanel.locator('.atlas-live-badge')).toHaveCount(
    atlas.trips.filter((t) => t.status === 'live').length,
  )

  // Stray captures list temporally — INCLUDING the one with no coordinates.
  const straysPanel = page.locator('section[aria-label="Stray captures"]')
  await expect(straysPanel.getByText(locationlessStray.text!)).toBeVisible()
  await expect(straysPanel.getByText('no location')).toBeVisible()

  // Located strays get a map dot; the location-less one does not.
  await expect(page.locator('.atlas-stray-marker')).toHaveCount(
    atlas.strays.filter((s) => s.coords !== null).length,
  )
})

test('a trip that went silent without ending is not live', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-07-03T16:45:41.886Z'))
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The Atlas')
  await expect(page.locator('section[aria-label="Trips"]').getByRole('link').first()).toBeVisible()
  await expect(page.locator('.atlas-live-badge')).toHaveCount(0)
  await expect(page.locator('.kicker-live')).toHaveCount(0)
})

test('a trip link on the atlas navigates to the trip page', async ({ page }) => {
  await page.goto('/')

  await page
    .locator('section[aria-label="Trips"]')
    .getByRole('link', { name: new RegExp(archivedTrip.name) })
    .click()

  // Fixture atlas links via ?trip=fixtures/<id> — the single-trip viewer loads.
  await expect(page).toHaveURL(new RegExp(`trip=fixtures/${archivedTrip.id}`))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(archivedTrip.name)
  await expect(page.getByRole('slider', { name: 'Timeline scrubber' })).toBeVisible()
})

test('clicking a stray opens its popup with excerpt and timestamp', async ({ page }) => {
  await page.goto('/')

  // Drive it from the panel row (stable target; map dots can overlap at world zoom).
  await page
    .locator('section[aria-label="Stray captures"]')
    .getByRole('button', { name: new RegExp(locatedStray.text!.slice(0, 24)) })
    .click()

  const popup = page.locator('.atlas-popup')
  await expect(popup).toBeVisible()
  await expect(popup).toContainText(locatedStray.text!)
  await expect(popup.locator('.atlas-popup-meta')).toContainText('Note')

  // And straight from a map marker too — the note marker is centered now,
  // guaranteed in-viewport after the easeTo.
  await popup.locator('.maplibregl-popup-close-button').click()
  await expect(page.locator('.atlas-popup')).toHaveCount(0)
  await page.locator(`.atlas-stray-marker[data-type="note"]`).first().click()
  await expect(page.locator('.atlas-popup')).toBeVisible()
  await expect(page.locator('.atlas-popup')).toContainText(locatedStray.text!)
})

test("a stray photo's popup shows its thumbnail from the atlas folder", async ({ page }) => {
  const thumbPath = `/fixtures/atlas/${photoStray.thumb}`
  const thumb = page.waitForResponse((r) => new URL(r.url()).pathname === thumbPath)
  await page.goto('/')

  await page
    .locator('section[aria-label="Stray captures"]')
    .getByRole('button', { name: new RegExp(photoStray.text!.slice(0, 13)) })
    .click()

  const img = page.locator('.atlas-popup .atlas-popup-thumb')
  await expect(img).toBeVisible()
  const answer = await thumb
  expect(answer.status()).toBe(200)
  expect(answer.headers()['content-type']).toBe('image/jpeg')
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
})

test('a stray voice note plays from the atlas folder', async ({ page }) => {
  await page.goto('/')

  const row = page
    .locator('section[aria-label="Stray captures"] li')
    .filter({ hasText: voiceStray.text! })
  const player = row.locator('audio')
  await expect(player).toHaveAttribute('controls', '')
  await expect(player).toHaveAttribute('preload', 'none')
  await expect(player).toHaveAccessibleName(/^Voice note: Voice memo from a parking garage/)
  await expect(row).toContainText('Audio · 0:03')
  const src = await player.evaluate((el: HTMLAudioElement) => el.src)
  const filePath = `/fixtures/atlas/${voiceStray.media!.src}`
  expect(new URL(src).pathname).toBe(filePath)

  const file = page.waitForResponse((r) => new URL(r.url()).pathname === filePath)
  await player.evaluate((el: HTMLAudioElement) => {
    el.muted = true
    void el.play().catch(() => {})
  })
  const answer = await file
  expect([200, 206]).toContain(answer.status())
  expect(answer.headers()['content-type']).toBe('audio/mp4')
})

test('hovering a trip row raises the trip card with a link through', async ({ page }) => {
  await page.goto('/')

  await page
    .locator('section[aria-label="Trips"]')
    .getByRole('link', { name: new RegExp(archivedTrip.name) })
    .hover()

  const card = page.getByTestId('atlas-trip-card')
  await expect(card).toBeVisible()
  await expect(card).toContainText(archivedTrip.name)
  await expect(card).toHaveAttribute('href', `?trip=fixtures/${archivedTrip.id}`)
})

test('?trip= still renders the single-trip viewer, never the atlas', async ({ page }) => {
  await page.goto('/?trip=fixtures/sf-archived')
  await expect(page.getByTestId('event-card')).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('The Atlas')
})
