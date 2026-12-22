import type { TripData } from '../types'

/**
 * The URL of an asset named in a trip's data.json. The publisher writes asset
 * paths relative to the trip's directory (`assets/<eventId>.jpg`), and a trip
 * page is also served at `/?trip=trips/<id>`, outside that directory.
 * `tripBase` is the trip's directory with a trailing slash. A URL with a
 * scheme and a path from the site root come back unchanged.
 */
export const assetUrl = (tripBase: string, src: string): string =>
  /^([a-z][a-z0-9+.-]*:|\/)/i.test(src) ? src : `${tripBase}${src}`

/** The trip with every asset path resolved against `tripBase`. */
export function resolveTripAssets(data: TripData, tripBase: string): TripData {
  const url = (src: string) => assetUrl(tripBase, src)
  return {
    ...data,
    events: data.events.map((e) => ({
      ...e,
      asset: e.asset && { ...e.asset, src: url(e.asset.src), thumb: url(e.asset.thumb) },
    })),
  }
}
