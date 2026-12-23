import type { Locator, Page, Response } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Ev, Media, TripData } from '../src/types'
import { expect, test } from './harness'

/**
 * Voice notes and videos play from the trip's folder. The tests check the
 * players' attributes and the requests for their files. Whether a browser
 * decodes AAC and H.264 depends on how it was built, so decoding is left out.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const readTrip = (slug: string) =>
  JSON.parse(readFileSync(join(fixturesDir, slug, 'data.json'), 'utf8')) as TripData

const voiceNote = readTrip('sf-archived').events.find((e) => e.media?.kind === 'audio') as Ev & {
  media: Media
  transcript: string
}
const video = readTrip('sf-video').events.find((e) => e.media?.kind === 'video') as Ev & {
  media: Extract<Media, { kind: 'video' }>
  asset: NonNullable<Ev['asset']>
}

/**
 * WebKit on Linux plays media through GStreamer, and its requests for media
 * files differ: Playwright sees status 0 for the voice note's file, and the
 * video's file is requested before the video plays despite `preload="none"`.
 * WebKit on macOS passes both tests, so they skip WebKit on Linux alone, and
 * web-ci.yml runs this spec in WebKit on a Mac.
 */
const GSTREAMER = 'WebKit on Linux requests media files through GStreamer'
const loadsMediaThroughGStreamer = (browserName: string) => browserName === 'webkit' && process.platform === 'linux'

/** The answer to the page's request for a file. It matches on the file name, so a request to the wrong folder still reaches the path check. */
const fileResponse = (page: Page, src: string): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(`/${basename(src)}`))

/**
 * The file itself answered: `vite preview` answers a missing path with the
 * app's index.html and a 200, so the status alone proves nothing.
 */
function expectFile(answer: Response, path: string, contentType: string): void {
  expect(new URL(answer.url()).pathname).toBe(path)
  expect([200, 206]).toContain(answer.status())
  expect(answer.headers()['content-type']).toBe(contentType)
}

/** While a player has focus, the arrow keys are the player's: after each key the card, the link and the focus stay. */
async function expectKeysStayInPlayer(page: Page, player: Locator, eventId: string): Promise<void> {
  const counter = page.getByTestId('event-counter')
  const shown = await counter.textContent()
  await player.focus()
  await expect(player).toBeFocused()
  for (const key of ['ArrowRight', 'ArrowLeft']) {
    await page.keyboard.press(key)
    await expect(counter, `after ${key}`).toHaveText(shown!)
    await expect(page, `after ${key}`).toHaveURL(new RegExp(`#e=${eventId}$`))
    await expect(player, `after ${key}`).toBeFocused()
  }
}

test('a voice note plays from the trip folder, with its transcript', async ({ page, browserName }) => {
  test.skip(loadsMediaThroughGStreamer(browserName), GSTREAMER)
  const response = fileResponse(page, voiceNote.media.src)
  await page.goto(`/?trip=fixtures/sf-archived#e=${voiceNote.id}`)

  const card = page.getByTestId('event-card')
  const player = card.locator('audio')
  await expect(player).toHaveAttribute('controls', '')
  await expect(player).toHaveAttribute('preload', 'metadata')
  await expect(player).toHaveAccessibleName(`Voice note: ${voiceNote.text}`)
  const src = await player.evaluate((el: HTMLAudioElement) => el.src)
  expect(new URL(src).pathname).toBe(`/fixtures/sf-archived/${voiceNote.media.src}`)

  // preload="metadata" requests the start of the file
  expectFile(await response, `/fixtures/sf-archived/${voiceNote.media.src}`, 'audio/mp4')

  await expect(card.getByText(voiceNote.transcript)).toBeVisible()
  await expect(card.locator('.type-badge')).toHaveText('Audio · 0:03')

  await expectKeysStayInPlayer(page, player, voiceNote.id)
})

test('a video shows its poster and plays from the trip folder', async ({ page, browserName }) => {
  test.skip(loadsMediaThroughGStreamer(browserName), GSTREAMER)
  const requested: string[] = []
  page.on('request', (r) => requested.push(new URL(r.url()).pathname))
  const poster = fileResponse(page, video.asset.src)
  await page.goto(`/?trip=fixtures/sf-video#e=${video.id}`)

  const card = page.getByTestId('event-card')
  const player = card.locator('video')
  await expect(player).toHaveAttribute('controls', '')
  await expect(player).toHaveAttribute('playsinline', '')
  await expect(player).toHaveAttribute('preload', 'none')
  await expect(player).toHaveAttribute('width', String(video.media.w))
  await expect(player).toHaveAttribute('height', String(video.media.h))
  await expect(player).toHaveAccessibleName(`Video: ${video.text}`)
  const urls = await player.evaluate((el: HTMLVideoElement) => ({ src: el.src, poster: el.poster }))
  expect(new URL(urls.src).pathname).toBe(`/fixtures/sf-video/${video.media.src}`)
  expect(new URL(urls.poster).pathname).toBe(`/fixtures/sf-video/${video.asset.src}`)
  expectFile(await poster, `/fixtures/sf-video/${video.asset.src}`, 'image/jpeg')
  await expect(card.locator('.type-badge')).toHaveText('Video · 0:03')

  // preload="none" with a poster: the file is requested once the video plays
  expect(requested.filter((path) => path.endsWith(basename(video.media.src)))).toEqual([])
  const file = fileResponse(page, video.media.src)
  await player.evaluate((el: HTMLVideoElement) => {
    el.muted = true
    void el.play().catch(() => {})
  })
  expectFile(await file, `/fixtures/sf-video/${video.media.src}`, 'video/mp4')

  await expectKeysStayInPlayer(page, player, video.id)
})

test('playing a voice note on a live trip keeps its card through a poll until Jump to live', async ({ page }) => {
  // sf-live, whose newest event becomes a voice note with a recording
  const trip = readTrip('sf-live')
  const note: Ev = {
    id: 'live-voice-note',
    type: 'audio',
    t: '2026-07-02T16:44:41.886Z',
    text: 'Voice note from the oyster line',
    coords: [-122.393261, 37.794713],
    asset: null,
    replyTo: null,
    media: { kind: 'audio', src: 'assets/live-voice-note.m4a', durationSec: 3 },
  }
  const later: Ev = {
    id: 'live-later-note',
    type: 'note',
    t: '2026-07-02T16:45:30.000Z',
    text: 'Oysters secured.',
    coords: [-122.393261, 37.794713],
    asset: null,
    replyTo: null,
  }
  let events = [...trip.events, note]
  await page.route('**/fixtures/sf-live/data.json', (route) => route.fulfill({ json: { ...trip, events } }))
  await page.route('**/fixtures/sf-live/assets/live-voice-note.m4a', (route) =>
    route.fulfill({ path: join(fixturesDir, 'sf-archived', voiceNote.media.src), contentType: 'audio/mp4' }),
  )
  // sf-live counts as live for 6 hours after its last event, so the clock
  // starts just after it; the fake clock also lets the test run the 30 s poll
  await page.clock.install({ time: new Date('2026-07-02T16:45:41.886Z') })
  await page.goto('/?trip=fixtures/sf-live')

  const head = events.length
  const counter = page.getByTestId('event-counter')
  const player = page.getByTestId('event-card').locator('audio')
  await expect(page.getByTestId('live-pill')).toContainText('LIVE · following')
  await expect(counter).toHaveText(`Event ${head} / ${head}`)
  await expect(player).toHaveAccessibleName(`Voice note: ${note.text}`)

  // The element fires `play` when playback starts. Whether this browser
  // decodes AAC depends on its build, so the test sends the event itself.
  await player.dispatchEvent('play')
  await expect(page.getByTestId('jump-to-live')).toBeVisible()
  await expect(page.getByTestId('live-pill')).toHaveCount(0)

  // End, with focus outside the player, lands on the card already shown
  await page.keyboard.press('End')
  await expect(page.getByTestId('jump-to-live')).toBeVisible()

  // the next poll brings a newer event, and the card that is playing stays
  events = [...events, later]
  await page.clock.fastForward(30_000)
  await expect(counter).toHaveText(`Event ${head} / ${head + 1}`)
  await expect(player).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#e=${note.id}$`))

  await page.getByTestId('jump-to-live').click()
  await expect(counter).toHaveText(`Event ${head + 1} / ${head + 1}`)
  await expect(page.getByTestId('event-card')).toContainText(later.text!)
  await expect(page.getByTestId('live-pill')).toContainText('following')
})
