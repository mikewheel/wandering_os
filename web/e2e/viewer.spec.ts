import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Ev, TripData } from '../src/types'
import { expect, test } from './harness'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'fixtures')
const archived = JSON.parse(readFileSync(join(fixturesDir, 'sf-archived', 'data.json'), 'utf8')) as TripData
const live = JSON.parse(readFileSync(join(fixturesDir, 'sf-live', 'data.json'), 'utf8')) as TripData

test('live mode: follow → scrub back → detach → "Jump to live" reattaches', async ({ page }) => {
  // isEffectivelyLive (staleness.ts) retires a live trip after LIVE_MAX_AGE_MS.
  // sf-live's lastEventAt is a fixed instant, so pin the clock just after it to
  // keep the fixture inside the live window.
  await page.clock.setFixedTime(new Date('2026-07-02T16:45:41.886Z'))
  await page.goto('/?trip=fixtures/sf-live')

  const head = live.events.length
  const counter = page.getByTestId('event-counter')

  // On load a live trip follows the head.
  await expect(page.getByTestId('live-pill')).toContainText('LIVE · following')
  await expect(counter).toHaveText(`Event ${head} / ${head}`)

  // Arrow back = time-traveling: the pill yields to the reattach chip.
  await page.keyboard.press('ArrowLeft')
  await expect(counter).toHaveText(`Event ${head - 1} / ${head}`)
  await expect(page.getByTestId('live-pill')).toHaveCount(0)
  const jump = page.getByTestId('jump-to-live')
  await expect(jump).toBeVisible()

  // Scrub further back on the timeline (keyboard writer of the scrubber).
  await page.getByRole('slider', { name: 'Timeline scrubber' }).focus()
  await page.keyboard.press('Home')
  await expect(counter).toHaveText(`Event 1 / ${head}`)

  // ◉ Jump to live reattaches to the head.
  await jump.click()
  await expect(counter).toHaveText(`Event ${head} / ${head}`)
  await expect(page.getByTestId('live-pill')).toContainText('following')
  await expect(page.getByTestId('jump-to-live')).toHaveCount(0)

  // The URL hash tracked the head event — brush-link's hash effect.
  await expect(page).toHaveURL(new RegExp(`#e=${live.events[head - 1]!.id}$`))
})

test('an arrow key pressed as soon as the card is drawn moves to the next event', async ({ page }) => {
  // The observer runs right after the page has put the card in the document,
  // before the browser draws it and before the page builds its map.
  await page.addInitScript(() => {
    new MutationObserver((_changes, observer) => {
      if (!document.querySelector('[data-testid="event-counter"]')) return
      observer.disconnect()
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    }).observe(document, { childList: true, subtree: true })
  })
  await page.goto('/?trip=fixtures/sf-archived')

  await expect(page.getByTestId('event-counter')).toHaveText(`Event 2 / ${archived.events.length}`)
  await expect(page).toHaveURL(new RegExp(`#e=${archived.events[1]!.id}$`))
})

test('deep link #e=<eventId> restores the event card and map position', async ({ page }) => {
  // A mid-trip photo event, nowhere near index 0.
  const target = archived.events.find((e: Ev) => e.type === 'photo' && e.text?.includes('Pier 7'))!
  const targetIndex = archived.events.findIndex((e: Ev) => e.id === target.id)

  await page.goto(`/?trip=fixtures/sf-archived#e=${target.id}`)

  // Card restored…
  await expect(page.getByTestId('event-counter')).toHaveText(
    `Event ${targetIndex + 1} / ${archived.events.length}`,
  )
  await expect(page.getByTestId('event-card')).toContainText('Pier 7')

  // …archived trips show no live chrome…
  await expect(page.getByTestId('live-pill')).toHaveCount(0)
  await expect(page.getByTestId('jump-to-live')).toHaveCount(0)

  // …and the map camera has the deep-linked event in view.
  await page.waitForFunction(() => (window as never as { __wos?: { map?: unknown } }).__wos?.map !== undefined)
  const inView = await page.evaluate(
    ([lon, lat]) =>
      (
        window as never as {
          __wos: { map: { getBounds(): { contains(c: [number, number]): boolean } } }
        }
      ).__wos.map.getBounds().contains([lon!, lat!]),
    target.coords!,
  )
  expect(inView).toBe(true)

  // The active marker carries the ring class.
  await expect(page.locator('.wos-marker.is-active')).toHaveCount(1)
})

// The URL parser reads `\` as `/` and drops tabs, so `/<value>/data.json`
// names the host evil.example.
for (const trip of ['\\evil.example', '/\t/evil.example']) {
  test(`a ?trip= that names another site opens the archived fixture: ${JSON.stringify(trip)}`, async ({ page }) => {
    const elsewhere: string[] = []
    await page.route(
      (url) => url.hostname === 'evil.example',
      (route) => {
        elsewhere.push(route.request().url())
        return route.abort()
      },
    )
    await page.goto(`/?trip=${encodeURIComponent(trip)}`)

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(archived.trip.name)
    expect(elsewhere).toEqual([])
  })
}

test('staleness banner renders for a stale live fixture', async ({ page }) => {
  // Pin ~30 min after sf-live's fixed lastEventAt: past the 15-min staleness
  // caption threshold but within the live-retire ceiling (LIVE_MAX_AGE_MS) —
  // the "stale but still live" window this test asserts.
  await page.clock.setFixedTime(new Date('2026-07-02T17:13:41.886Z'))
  await page.goto('/?trip=fixtures/sf-live')
  const banner = page.getByTestId('staleness-banner')
  await expect(banner).toBeVisible()
  await expect(banner).toHaveText(/^Last heard from Mike .+ ago$/)
  // Storytelling, not an error: the live pill still shows alongside it.
  await expect(page.getByTestId('live-pill')).toBeVisible()
})

test('owner mode: token unlocks insert-here; the dev-mode POST failure is visible', async ({ page }) => {
  // Point apiBase at a path on this origin whose connections are refused, so
  // the real fetch path fails loudly. A production build takes no other origin.
  await page.route('**/unreachable-api/**', (route) => route.abort('connectionrefused'))
  await page.goto('/?trip=fixtures/sf-archived&api=/unreachable-api')

  // No affordances before the token.
  await expect(page.getByRole('button', { name: /insert here/i })).toHaveCount(0)

  await page.getByRole('button', { name: 'Owner mode' }).click()
  await page.getByLabel('Owner token').fill('owner-secret')
  await page.getByRole('button', { name: 'Save' }).click()

  // Move off the first card so a "before" gap exists, open the composer.
  await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: /insert here \(before this card\)/i }).click()
  const dialog = page.getByRole('dialog', { name: 'Insert a backdated note' })
  await expect(dialog).toContainText('this note will be timestamped')

  await dialog.getByLabel('Backdated note').fill('The gap: a very committed pigeon standoff.')
  await dialog.getByRole('button', { name: 'Insert' }).click()

  // Fixtures/dev mode: no API behind it — the failure is shown, not swallowed.
  await expect(dialog.getByRole('alert')).toContainText(/^Insert: couldn't reach the API/)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
})

test('map: zoom buttons, flattened buildings, basemap switcher persists', async ({ page }) => {
  await page.goto('/?trip=fixtures/sf-archived')

  // Visible zoom affordances (NavigationControl, top-right).
  await expect(page.locator('.maplibregl-ctrl-zoom-in')).toBeVisible()
  await expect(page.locator('.maplibregl-ctrl-zoom-out')).toBeVisible()

  // The liberty style's building-3d fill-extrusion layer is removed on every
  // style.load (and is absent from the raster fallback), so it never renders.
  await page.waitForFunction(
    () =>
      (
        window as never as { __wos?: { map?: { isStyleLoaded(): boolean } } }
      ).__wos?.map?.isStyleLoaded() === true,
  )
  const has3d = await page.evaluate(() =>
    Boolean(
      (
        window as never as { __wos: { map: { getLayer(id: string): unknown } } }
      ).__wos.map.getLayer('building-3d'),
    ),
  )
  expect(has3d).toBe(false)

  // Basemap switcher: picking a style persists under wos.mapStyle.
  await page.getByLabel('Basemap style').selectOption('dark')
  expect(await page.evaluate(() => localStorage.getItem('wos.mapStyle'))).toBe('dark')
})

test('archived trip renders header, prompts and timeline', async ({ page }) => {
  await page.goto('/?trip=fixtures/sf-archived')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(archived.trip.name)
  await expect(page.getByText('Ask your AI about this trip')).toBeVisible()
  await expect(page.getByRole('slider', { name: 'Timeline scrubber' })).toBeVisible()
  // marker click writer: clicking a marker moves the card
  await page.locator('.wos-marker[data-type="bot_reply"]').first().click()
  await expect(page.getByTestId('event-card')).toHaveAttribute('data-type', 'bot_reply')
})

test('mobile: the timeline of a live trip fits the screen, and no control covers another', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-07-02T16:45:41.886Z'))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?trip=fixtures/sf-live')

  /** The controls that a screen of this width cuts off, and the pairs that lie over each other. */
  const misplaced = (width: number) =>
    page.locator('.timeline-row').evaluate((row, screen) => {
      const all = [...row.querySelectorAll('[role="slider"], button, .step-count, .lcd, .live-pill')].map((el) => ({
        name: el.getAttribute('aria-label') ?? el.textContent,
        box: el.getBoundingClientRect(),
      }))
      const cut = all.filter(({ box }) => box.left < 0 || box.right > screen).map(({ name }) => `${name} is cut off`)
      const over = all.flatMap((a, i) =>
        all
          .slice(i + 1)
          .filter(
            (b) =>
              Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1 &&
              Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 1,
          )
          .map((b) => `${a.name} and ${b.name} overlap`),
      )
      return [...cut, ...over]
    }, width)

  await expect(page.getByTestId('live-pill')).toBeVisible()
  for (const width of [320, 375, 402, 599, 600]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await misplaced(width), `following, ${width} px`).toEqual([])
  }

  await page.locator('.scrubber-steps').getByRole('button').first().click()
  const jump = page.getByTestId('jump-to-live')
  await expect(jump).toBeVisible()
  for (const width of [600, 599, 402, 375, 320]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await misplaced(width), `behind, ${width} px`).toEqual([])
    expect((await jump.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
})

test('mobile: footer "Ask your AI" section stays within the viewport (no h-overflow)', async ({
  page,
}) => {
  // Narrow phone viewport: the long `claude mcp add …` command and the bare
  // MCP URL must squish/scroll, never force the footer wider than the screen.
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/?trip=fixtures/sf-archived')
  await expect(page.getByText('Ask your AI about this trip')).toBeVisible()

  // No page-level horizontal overflow at all.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)

  // The footer and the connect-command row both fit inside 375px.
  const footerBox = await page.locator('.site-footer').boundingBox()
  expect(footerBox).not.toBeNull()
  expect(footerBox!.x + footerBox!.width).toBeLessThanOrEqual(376)

  const cmdBox = await page.locator('.connect-cmd').boundingBox()
  expect(cmdBox).not.toBeNull()
  expect(cmdBox!.x + cmdBox!.width).toBeLessThanOrEqual(376)

  // The bare inline MCP URL (.connect-note) must also stay in-bounds — it is an
  // unbreakable token without overflow-wrap, the second overflow source.
  const noteBox = await page.locator('.connect-note').boundingBox()
  expect(noteBox).not.toBeNull()
  expect(noteBox!.x + noteBox!.width).toBeLessThanOrEqual(376)
})
