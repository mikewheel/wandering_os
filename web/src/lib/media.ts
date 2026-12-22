import type { Ev, Media, TripData } from '../types'

/**
 * The URL of an asset named in a trip's data.json. The publisher writes asset
 * paths relative to the trip's directory (`assets/<eventId>.jpg`), and a trip
 * page is also served at `/?trip=trips/<id>`, outside that directory.
 * `tripBase` is the trip's directory with a trailing slash. A URL with a
 * scheme and a path from the site root come back unchanged.
 */
export const assetUrl = (tripBase: string, src: string): string =>
  /^([a-z][a-z0-9+.-]*:|\/)/i.test(src) ? src : `${tripBase}${src}`

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

/**
 * `media` from a published file, or null when it is missing or malformed.
 * Only the keys the viewer uses are copied.
 */
export function readMedia(value: unknown): Media | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, src, durationSec, w, h } = value as Record<string, unknown>
  if (typeof src !== 'string' || src === '' || !positive(durationSec)) return null
  if (kind === 'audio') return { kind, src, durationSec }
  if (kind === 'video' && positive(w) && positive(h)) return { kind, src, durationSec, w, h }
  return null
}

/** `transcript` from a published file, or null when it is missing or holds no text. */
export const readTranscript = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null

/**
 * The trip with every asset and media path resolved against `tripBase`. A
 * malformed `media` or `transcript` is dropped, so the card shows the event
 * as it would without one.
 */
export function resolveTripAssets(data: TripData, tripBase: string): TripData {
  const url = (src: string) => assetUrl(tripBase, src)
  return {
    ...data,
    events: data.events.map((e): Ev => {
      const { media: rawMedia, transcript: rawTranscript, ...rest } = e
      const media = readMedia(rawMedia)
      const transcript = readTranscript(rawTranscript)
      return {
        ...rest,
        asset: e.asset && { ...e.asset, src: url(e.asset.src), thumb: url(e.asset.thumb) },
        ...(media ? { media: { ...media, src: url(media.src) } } : {}),
        ...(transcript ? { transcript } : {}),
      }
    }),
  }
}
