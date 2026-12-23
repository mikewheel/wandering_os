import { TYPE_COLORS } from './colors'
import { readMedia } from './media'
import { isEffectivelyLive } from './staleness'
import type { EvType, Media } from '../types'

/**
 * atlas/data.json — the homepage's data source (PRD §9.7): every visible
 * trip (a decimated route silhouette + header) plus the untripped stray
 * captures, all published pre-scrubbed by services/publisher. Parsing here is
 * deliberately defensive (a broken atlas must never take the homepage down)
 * and copies ONLY the fields the view needs — nothing else from the wire
 * ever reaches the DOM.
 */

export type LonLat = [number, number]

export interface AtlasTripEntry {
  id: string
  name: string
  status: 'live' | 'archived'
  startedAt: string
  endedAt: string | null
  /** absent in atlases published before this field existed */
  lastEventAt: string | null
  /** [west, south, east, north] */
  bbox: [number, number, number, number] | null
  route: LonLat[] | null
  counts: { events: number; photos: number }
}

export interface AtlasStrayEntry {
  eventId: string
  type: EvType
  t: string
  coords: LonLat | null
  text: string | null
  asset: string | null
  thumb: string | null
  /** the stray a bot reply answers; null in atlases published before the key existed */
  replyTo: string | null
  /** a voice note's or video's playable file; `src` is relative to the atlas directory */
  media: Media | null
}

export interface AtlasData {
  generatedAt: string | null
  trips: AtlasTripEntry[]
  strays: AtlasStrayEntry[]
}

/** Where the atlas came from — decides trip links and asset resolution. */
export type AtlasSource = 'published' | 'fixture'

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const lonLat = (v: unknown): LonLat | null =>
  Array.isArray(v) && v.length === 2 && num(v[0]) && num(v[1]) ? [v[0], v[1]] : null

const isEvType = (v: unknown): v is EvType =>
  typeof v === 'string' && v in TYPE_COLORS

function parseTrip(row: unknown): AtlasTripEntry | null {
  const { id, name, status, startedAt, endedAt, lastEventAt, bbox, route, counts } = (row ?? {}) as Record<
    string,
    unknown
  >
  const tripId = str(id)
  const tripName = str(name)
  const started = str(startedAt)
  if (!tripId || !tripName || !started) return null
  const box =
    Array.isArray(bbox) && bbox.length === 4 && bbox.every(num)
      ? ([bbox[0], bbox[1], bbox[2], bbox[3]] as [number, number, number, number])
      : null
  const line = Array.isArray(route) ? route.map(lonLat).filter((p): p is LonLat => p !== null) : []
  const c = (counts ?? {}) as Record<string, unknown>
  return {
    id: tripId,
    name: tripName,
    status: status === 'live' ? 'live' : 'archived',
    startedAt: started,
    endedAt: str(endedAt),
    lastEventAt: str(lastEventAt),
    bbox: box,
    route: line.length > 0 ? line : null,
    counts: { events: num(c.events) ? c.events : 0, photos: num(c.photos) ? c.photos : 0 },
  }
}

function parseStray(row: unknown): AtlasStrayEntry | null {
  const { eventId, type, t, coords, text, asset, thumb, replyTo, media } = (row ?? {}) as Record<string, unknown>
  const id = str(eventId)
  const at = str(t)
  if (!id || !at || !isEvType(type)) return null
  return {
    eventId: id,
    type,
    t: at,
    coords: lonLat(coords),
    text: str(text),
    asset: str(asset),
    thumb: str(thumb),
    replyTo: str(replyTo),
    media: readMedia(media),
  }
}

export function parseAtlasData(json: unknown): AtlasData {
  const obj = (json ?? {}) as Record<string, unknown>
  const trips = Array.isArray(obj.trips) ? obj.trips : []
  const strays = Array.isArray(obj.strays) ? obj.strays : []
  return {
    generatedAt: str(obj.generatedAt),
    trips: trips.flatMap((row) => {
      const trip = parseTrip(row)
      return trip ? [trip] : []
    }),
    strays: strays.flatMap((row) => {
      const stray = parseStray(row)
      return stray ? [stray] : []
    }),
  }
}

/** Everything with a coordinate → [[w, s], [e, n]], or null when nothing has one. */
export function atlasBounds(atlas: AtlasData): [[number, number], [number, number]] | null {
  let west = Infinity
  let south = Infinity
  let east = -Infinity
  let north = -Infinity
  const take = (lon: number, lat: number) => {
    if (lon < west) west = lon
    if (lon > east) east = lon
    if (lat < south) south = lat
    if (lat > north) north = lat
  }
  for (const trip of atlas.trips) {
    for (const [lon, lat] of trip.route ?? []) take(lon, lat)
    if (trip.bbox) {
      take(trip.bbox[0], trip.bbox[1])
      take(trip.bbox[2], trip.bbox[3])
    }
  }
  for (const stray of atlas.strays) {
    if (stray.coords) take(stray.coords[0], stray.coords[1])
  }
  if (west === Infinity) return null
  return [
    [west, south],
    [east, north],
  ]
}

/** A trip that went silent without ending stops counting as live, by the trip page's 6 h rule. */
export function retireSilentTrips(atlas: AtlasData, nowMs: number): AtlasData {
  return {
    ...atlas,
    trips: atlas.trips.map((trip) =>
      isEffectivelyLive(trip.status, trip.lastEventAt ?? trip.startedAt, nowMs)
        ? trip
        : { ...trip, status: 'archived' },
    ),
  }
}

/** Any live trip → the homepage polls atlas/data.json every 30 s (§9.3 pattern). */
export const anyLive = (atlas: AtlasData): boolean =>
  atlas.trips.some((trip) => trip.status === 'live')

/**
 * Where a trip card links: published trips have real /trips/<id>/ pages;
 * fixture-atlas ids are the committed fixture slugs, reachable via ?trip=.
 */
export function tripHref(id: string, source: AtlasSource): string {
  return source === 'published'
    ? `/trips/${encodeURIComponent(id)}/`
    : `?trip=fixtures/${encodeURIComponent(id)}`
}

/**
 * The homepage's address from a trip page: the base path, which shows the
 * atlas, with the page's other query settings (`?api=`, `?style=`) and
 * without `?trip=`.
 */
export function homeHref(search: string, baseUrl: string): string {
  const params = new URLSearchParams(search)
  params.delete('trip')
  const query = params.toString()
  return query === '' ? baseUrl : `${baseUrl}?${query}`
}

/** Stray asset, thumb and media paths are relative to the atlas directory that served them. */
export function atlasAssetBase(source: AtlasSource, baseUrl: string): string {
  return source === 'published' ? `${baseUrl}atlas/` : `${baseUrl}fixtures/atlas/`
}

/**
 * Per-trip route hue: golden-angle rotation around a start hue so neighboring
 * trips stay distinguishable at any count, muted enough for the dark basemap.
 */
export function tripStrokeColor(index: number): string {
  const hue = (210 + index * 137.508) % 360
  return `hsl(${Math.round(hue * 10) / 10} 62% 62%)`
}

type FetchJsonResult =
  | { ok: true; body: unknown }
  | { ok: false; notFound: boolean }

async function getJson(url: string, fetchFn: typeof fetch): Promise<FetchJsonResult> {
  try {
    const response = await fetchFn(url)
    if (!response.ok) return { ok: false, notFound: response.status === 404 }
    return { ok: true, body: (await response.json()) as unknown }
  } catch {
    return { ok: false, notFound: false } // network error / unparseable body
  }
}

export interface LoadAtlasOptions {
  /**
   * A 30 s poll re-fetch: the caller already renders a good atlas, so ONLY a
   * fresh published 200 may replace it. Any failure — transient 5xx, network
   * blip, even a deleted object — returns null and the caller keeps the
   * last-good data. Never fall through to fixtures mid-session.
   */
  poll?: boolean
  /** Defaults to import.meta.env.DEV; injectable for tests. */
  dev?: boolean
}

/**
 * Published atlas first. The committed fixture (web/public/fixtures/atlas)
 * exists to keep the homepage alive where no real atlas does: any failure in
 * dev, or a *definitive 404* on the first production load (nothing published
 * yet). A transient production failure must NOT present fixture trips as
 * real content — first load returns null (error state) and a failed poll
 * keeps the last-good atlas. Null = nothing usable.
 */
export async function loadAtlasData(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
  opts: LoadAtlasOptions = {},
): Promise<{ atlas: AtlasData; source: AtlasSource } | null> {
  const dev = opts.dev ?? import.meta.env.DEV
  const published = await getJson(`${baseUrl}atlas/data.json`, fetchFn)
  if (published.ok) return { atlas: parseAtlasData(published.body), source: 'published' }
  if (opts.poll) return null // keep last-good — never swap under a viewer
  if (!dev && !published.notFound) return null // prod transient failure: no fixture masquerade
  const fixture = await getJson(`${baseUrl}fixtures/atlas/data.json`, fetchFn)
  if (fixture.ok) return { atlas: parseAtlasData(fixture.body), source: 'fixture' }
  return null
}
