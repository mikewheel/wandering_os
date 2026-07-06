import { TYPE_COLORS } from './colors'
import type { EvType } from '../types'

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
  const { id, name, status, startedAt, endedAt, bbox, route, counts } = (row ?? {}) as Record<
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
    bbox: box,
    route: line.length > 0 ? line : null,
    counts: { events: num(c.events) ? c.events : 0, photos: num(c.photos) ? c.photos : 0 },
  }
}

function parseStray(row: unknown): AtlasStrayEntry | null {
  const { eventId, type, t, coords, text, asset, thumb } = (row ?? {}) as Record<string, unknown>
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

/** Stray asset/thumb paths are relative to the atlas directory that served them. */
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

async function getJson(url: string, fetchFn: typeof fetch): Promise<unknown | null> {
  try {
    const response = await fetchFn(url)
    return response.ok ? ((await response.json()) as unknown) : null
  } catch {
    return null
  }
}

/**
 * Published atlas first; the committed fixture (web/public/fixtures/atlas)
 * keeps the local dev homepage alive when no real atlas exists yet —
 * mirroring how the trip fixtures work. Null = nothing reachable.
 */
export async function loadAtlasData(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ atlas: AtlasData; source: AtlasSource } | null> {
  const published = await getJson(`${baseUrl}atlas/data.json`, fetchFn)
  if (published !== null) return { atlas: parseAtlasData(published), source: 'published' }
  const fixture = await getJson(`${baseUrl}fixtures/atlas/data.json`, fetchFn)
  if (fixture !== null) return { atlas: parseAtlasData(fixture), source: 'fixture' }
  return null
}
