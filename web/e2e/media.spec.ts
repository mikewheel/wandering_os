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

test('a voice note plays from the trip folder, with its transcript', async ({ page }) => {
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

test('a video shows its poster and plays from the trip folder', async ({ page }) => {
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
