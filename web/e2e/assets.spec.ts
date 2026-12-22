import type { Page, Response } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Asset, Ev, TripData } from '../src/types'
import { expect, test } from './harness'

/**
 * Photo paths in data.json are relative to the trip's directory. The viewer
 * loads them from there at every address of a trip page, on the first load
 * and after a live poll.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const readTrip = (slug: string) =>
  JSON.parse(readFileSync(join(fixturesDir, slug, 'data.json'), 'utf8')) as TripData
const archived = readTrip('sf-archived')
const live = readTrip('sf-live')

/** The fixture photo that is a committed file with a relative path. */
const photo = archived.events.find((e) => e.asset?.src.startsWith('assets/')) as Ev & { asset: Asset }

/**
 * The answer to the page's request for the fixture photo. It matches on the
 * file name, so a request to the wrong folder still reaches the path check.
 */
const photoResponse = (page: Page): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(`/${basename(photo.asset.src)}`))

/** The photo was requested at `path` and answered 200, and the card decoded it. */
async function expectPhotoLoaded(page: Page, response: Response, path: string): Promise<void> {
  expect(new URL(response.url()).pathname).toBe(path)
  expect(response.status()).toBe(200)
  // decode() settles once the photo has loaded and decoded, and rejects when it
  // cannot be decoded. The test timeout bounds the wait: the map's software
  // WebGL can hold up the page for longer than expect.poll's 5 seconds.
  const naturalWidth = await page
    .getByTestId('event-card')
    .getByRole('img')
    .evaluate(async (el: HTMLImageElement) => {
      await el.decode()
      return el.naturalWidth
    })
  expect(naturalWidth).toBeGreaterThan(0)
}

// A `?trip=` address leaves the page in a directory other than the trip's.
for (const [address, opener] of [
  ['/?trip=fixtures/sf-archived', "the app's Blog tab"],
  ['/trips/another-trip/?trip=fixtures/sf-archived', "the footer's trip list"],
] as const) {
  test(`a photo with a relative path loads on ${address} (${opener})`, async ({ page }) => {
    const response = photoResponse(page)
    await page.goto(`${address}#e=${photo.id}`)
    await expectPhotoLoaded(page, await response, `/fixtures/sf-archived/${photo.asset.src}`)
  })
}

test('a photo with a relative path loads on /trips/<id>/ (links from the atlas)', async ({ page }) => {
  // The preview server holds no published trip, so the fixture's files are
  // served from the directory the publisher writes a trip to. The page itself
  // comes from the preview server, which answers with the viewer shell as
  // CloudFront does.
  await page.route('**/trips/sf-archived/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice('/trips/'.length)
    return file.endsWith('/') ? route.continue() : route.fulfill({ path: join(fixturesDir, file) })
  })

  const response = photoResponse(page)
  await page.goto(`/trips/sf-archived/#e=${photo.id}`)
  await expectPhotoLoaded(page, await response, `/trips/sf-archived/${photo.asset.src}`)
})

test('a photo that arrives on a live poll loads on /?trip=<path>', async ({ page }) => {
  // sf-live counts as live for 6 hours after its last event. An installed
  // clock also lets the test fire the 30-second poll.
  await page.clock.install({ time: new Date('2026-07-02T16:45:41.886Z') })

  const arrived: Ev = {
    ...live.events.at(-1)!,
    id: 'arrived-on-poll',
    type: 'photo',
    t: '2026-07-02T16:45:00.000Z',
    text: 'Arrived while the page was open.',
    asset: photo.asset,
  }
  let fetches = 0
  await page.route('**/fixtures/sf-live/data.json', (route) =>
    fetches++ === 0
      ? route.continue()
      : route.fulfill({ json: { ...live, events: [...live.events, arrived] } }),
  )
  await page.route('**/fixtures/sf-live/assets/**', (route) =>
    route.fulfill({ path: join(fixturesDir, 'sf-archived', photo.asset.src) }),
  )

  await page.goto('/?trip=fixtures/sf-live')
  await expect(page.getByTestId('live-pill')).toContainText('following')

  // The poll timer starts after the first render, so the clock moves forward
  // one poll interval at a time until the new event shows.
  const response = photoResponse(page)
  const count = live.events.length + 1
  await expect(async () => {
    await page.clock.fastForward(30_000)
    await expect(page.getByTestId('event-counter')).toHaveText(`Event ${count} / ${count}`, {
      timeout: 2_000,
    })
  }).toPass({ timeout: 20_000 })
  await expectPhotoLoaded(page, await response, `/fixtures/sf-live/${photo.asset.src}`)
})
