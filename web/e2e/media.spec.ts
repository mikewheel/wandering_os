import type { Page, Response } from '@playwright/test'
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

const archived = readTrip('sf-archived')
const voiceNote = archived.events.find((e) => e.media?.kind === 'audio') as Ev & {
  media: Media
  transcript: string
}

/** The answer to the page's request for a file. It matches on the file name, so a request to the wrong folder still reaches the path check. */
const fileResponse = (page: Page, src: string): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(`/${basename(src)}`))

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
  const answer = await response
  expect(new URL(answer.url()).pathname).toBe(`/fixtures/sf-archived/${voiceNote.media.src}`)
  expect([200, 206]).toContain(answer.status())

  await expect(card.getByText(voiceNote.transcript)).toBeVisible()
  await expect(card.locator('.type-badge')).toHaveText('Audio · 0:03')

  // While the player has focus, the arrow keys are the player's.
  const counter = page.getByTestId('event-counter')
  const shown = await counter.textContent()
  await player.focus()
  await expect(player).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(counter).toHaveText(shown!)
  await expect(page).toHaveURL(new RegExp(`#e=${voiceNote.id}$`))
})
