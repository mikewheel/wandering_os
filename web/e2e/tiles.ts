import type { Page } from '@playwright/test'

/** A 1×1 PNG, the answer to every OpenStreetMap tile request. */
const TILE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * Answers the tiles of the OpenStreetMap raster basemap, which `?style=osm`
 * opens, so that a map draws without the network. Returns the addresses the
 * page asked for.
 */
export async function serveTiles(page: Page): Promise<string[]> {
  const tiles: string[] = []
  await page.route('https://tile.openstreetmap.org/**', (route) => {
    tiles.push(route.request().url())
    return route.fulfill({ contentType: 'image/png', body: TILE })
  })
  return tiles
}
