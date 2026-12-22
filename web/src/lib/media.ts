import type { Ev, EvType, Media, TripData } from '../types'
import { formatDayTime } from './format'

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

/**
 * The file a card plays: the event's `media` when its kind matches the
 * event's type, so a voice note plays sound and a video plays a video.
 */
export const playableMedia = (type: EvType, media: Media | null | undefined): Media | null =>
  media && media.kind === type ? media : null

export interface PlayerSource {
  src: string
  preload: 'none' | 'metadata'
}

/**
 * The `src` and `preload` of a player.
 *
 * - A voice note fetches its metadata, so the control shows its length.
 * - A video with a poster fetches nothing until play.
 * - A video without a poster fetches its metadata, and the `#t=0.001`
 *   fragment makes browsers paint its first frame in the poster's place.
 *
 * Where many players share a page (`eager: false`), none fetches anything
 * until play.
 */
export function playerSource(media: Media, opts: { poster: boolean; eager: boolean }): PlayerSource {
  if (!opts.eager || (media.kind === 'video' && opts.poster)) return { src: media.src, preload: 'none' }
  if (media.kind === 'audio' || media.src.includes('#')) return { src: media.src, preload: 'metadata' }
  return { src: `${media.src}#t=0.001`, preload: 'metadata' }
}

const LABEL_CAPTION_MAX = 80

/**
 * The accessible name of a player: "Voice note" or "Video" and the caption,
 * or the time when there is no caption. A long caption is cut by code point,
 * so each emoji stays whole.
 */
export function mediaLabel(kind: Media['kind'], text: string | null, t: string): string {
  const name = kind === 'audio' ? 'Voice note' : 'Video'
  if (!text) return `${name}, ${formatDayTime(t)}`
  const chars = Array.from(text)
  const caption =
    chars.length > LABEL_CAPTION_MAX ? `${chars.slice(0, LABEL_CAPTION_MAX - 1).join('').trimEnd()}…` : text
  return `${name}: ${caption}`
}
