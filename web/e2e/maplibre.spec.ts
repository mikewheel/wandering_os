import type { Locator, Page } from '@playwright/test'
import { expect, test } from './harness'

/**
 * MapLibre on both map pages, in the browser: the atlas at `/` and a trip page.
 */

const PAGES: { name: string; path: string; routeLayer: string; rest: (page: Page) => Locator }[] = [
  {
    name: 'atlas',
    path: '/',
    routeLayer: 'atlas-routes-line',
    rest: (page) => page.locator('section[aria-label="Stray captures"]').getByRole('listitem').first(),
  },
  {
    name: 'trip page',
    path: '/?trip=fixtures/sf-archived',
    routeLayer: 'wos-route-line',
    rest: (page) => page.getByTestId('event-card'),
  },
]

/** The part of the page's MapLibre map, `window.__wos.map`, that the tests read. */
type MapProbe = {
  getLayer(id: string): unknown
  getSource(id: string): unknown
  isSourceLoaded(id: string): boolean
  queryRenderedFeatures(options: { layers: string[] }): unknown[]
}

/** A 1×1 PNG, the answer to every OpenStreetMap tile request. */
const TILE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/** Contrast (WCAG 2) of a color with a translucent background laid over white, the lightest a tile gets. */
function contrastOverWhite(color: string, background: string): number {
  const channels = (css: string) => css.match(/[\d.]+/g)!.map(Number)
  const luminance = (rgb: number[]): number => {
    const [r, g, b] = rgb.map((value) => {
      const c = value / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const [r, g, b, alpha = 1] = channels(background)
  const under = luminance([r!, g!, b!].map((value) => value * alpha + 255 * (1 - alpha)))
  const over = luminance(channels(color).slice(0, 3))
  return (Math.max(over, under) + 0.05) / (Math.min(over, under) + 0.05)
}

test.beforeEach(async ({ page }) => {
  // `vite preview` answers a missing atlas/data.json with index.html. The 404
  // that CloudFront gives sends the atlas to its committed fixture instead.
  await page.route('**/atlas/data.json', (route) =>
    route.request().url().includes('/fixtures/')
      ? route.continue()
      : route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
  )
})

for (const { name, path, routeLayer, rest } of PAGES) {
  test(`${name}: MapLibre loads its worker file and draws the routes`, async ({ page }) => {
    const worker = page.waitForResponse((response) =>
      /^\/assets\/maplibre-gl-worker-[\w-]+\.js$/.test(new URL(response.url()).pathname),
    )
    await page.goto(path)

    const answer = await worker
    expect(answer.status()).toBe(200)
    expect(answer.headers()['content-type']).toMatch(/javascript/)
    // The route layer exists once the style has loaded, and it has rendered
    // features once a worker has cut the route into tiles.
    await page.waitForFunction((layer) => {
      const map = (window as never as { __wos?: { map?: MapProbe } }).__wos?.map
      return map?.getLayer(layer) !== undefined && map.queryRenderedFeatures({ layers: [layer] }).length > 0
    }, routeLayer)
  })

  test(`${name}: a browser without WebGL 2 gets a message in place of the map`, async ({ page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    // MapLibre 6 draws with WebGL 2 only, and its Map constructor throws when
    // the canvas has no WebGL 2 context.
    await page.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        contextId: string,
        options?: unknown,
      ) {
        return contextId === 'webgl2' ? null : getContext.call(this, contextId, options)
      } as typeof getContext
    })
    await page.goto(path)

    await expect(page.locator('.map-fallback')).toContainText('Map unavailable in this browser')
    await expect(page.getByLabel('Basemap style')).toHaveCount(0)
    await expect(rest(page)).toBeVisible()
    expect(pageErrors).toEqual([])
  })

  test(`${name}: the map credit is legible over light tiles on a phone`, async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 740 })
    await page.route('https://tile.openstreetmap.org/**', (route) =>
      route.fulfill({ contentType: 'image/png', body: TILE }),
    )
    await page.goto(`${path}${path.includes('?') ? '&' : '?'}style=osm`)

    const credit = page.locator('.maplibregl-ctrl-attrib.maplibregl-compact-show')
    await expect(credit.getByRole('link', { name: 'OpenStreetMap' })).toBeVisible()
    const colors = await credit.evaluate((node) => ({
      background: getComputedStyle(node).backgroundColor,
      text: getComputedStyle(node.querySelector('.maplibregl-ctrl-attrib-inner')!).color,
      link: getComputedStyle(node.querySelector('a')!).color,
    }))
    expect(contrastOverWhite(colors.text, colors.background)).toBeGreaterThanOrEqual(4.5)
    expect(contrastOverWhite(colors.link, colors.background)).toBeGreaterThanOrEqual(4.5)
  })

  test(`${name}: the OpenStreetMap fallback fetches its tiles`, async ({ page }) => {
    const tiles: string[] = []
    await page.route('https://tile.openstreetmap.org/**', (route) => {
      tiles.push(route.request().url())
      return route.fulfill({ contentType: 'image/png', body: TILE })
    })
    await page.goto(`${path}${path.includes('?') ? '&' : '?'}style=osm`)

    // MapLibre fetches raster tiles as it fetches vector ones, so the site's
    // policy names the tile host under connect-src.
    await page.waitForFunction(() => {
      const map = (window as never as { __wos?: { map?: MapProbe } }).__wos?.map
      return map?.getSource('osm') !== undefined && map.isSourceLoaded('osm')
    })
    expect(tiles.length).toBeGreaterThan(0)
  })
}
