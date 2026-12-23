import type { Ev, LineString } from '../types'

/**
 * Places in the owner's edit dialog and on the maps. A place is `[lon, lat]` in
 * degrees, the order data.json and MapLibre use; people type and paste
 * latitude first.
 */
export type LonLat = [number, number]

/** How far apart, in degrees on each axis, two places can be and still count as the same. */
export const PLACE_TOLERANCE_DEG = 0.00001

const LIMIT = { lat: 90, lon: 180 } as const

/** A plain decimal number. Exponents, hex and the words Infinity and NaN are refused. */
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)$/

/**
 * A latitude or longitude typed by hand, or null when the text is not a
 * decimal number in range. Accepts surrounding spaces and a true minus sign
 * (U+2212), which some maps write when they copy a coordinate.
 */
export function parseCoordinate(raw: string, axis: 'lat' | 'lon'): number | null {
  const text = raw.trim().replace('\u2212', '-')
  if (!DECIMAL.test(text)) return null
  const value = Number(text)
  return Math.abs(value) <= LIMIT[axis] ? value : null
}

/**
 * A pasted "latitude, longitude" pair as `[lon, lat]`, or null when the text
 * is not two coordinates in range. The two may be separated by a comma, a
 * semicolon or spaces, as map apps copy them.
 */
export function parseLatLonPair(raw: string): LonLat | null {
  const parts = raw.trim().split(/\s*[,;]\s*|\s+/)
  if (parts.length !== 2) return null
  const lat = parseCoordinate(parts[0]!, 'lat')
  const lon = parseCoordinate(parts[1]!, 'lon')
  return lat === null || lon === null ? null : [lon, lat]
}

/** Six decimals, about 11 cm, as the publisher rounds coordinates. A tiny negative number gives a plain zero. */
export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6 + 0

/** A longitude from any copy of the world, brought back into [-180, 180]. */
export function wrapLon(lon: number): number {
  if (lon >= -180 && lon <= 180) return lon
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

/** A coordinate as the dialog's fields show it: six decimals and an ASCII minus. */
export const formatCoordinate = (n: number): string => n.toFixed(6)

/** Whether two places are within `PLACE_TOLERANCE_DEG` on each axis; two missing places are the same. */
export function samePlace(a: LonLat | null, b: LonLat | null): boolean {
  if (a === null || b === null) return a === b
  return Math.abs(a[0] - b[0]) <= PLACE_TOLERANCE_DEG && Math.abs(a[1] - b[1]) <= PLACE_TOLERANCE_DEG
}

/** A place on the flat world map, with both axes from 0 to 1. */
const mercator = ([lon, lat]: LonLat): [number, number] => [
  (lon + 180) / 360,
  0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI),
]

/** The width and height at which MapLibre draws the world at zoom 0, in CSS pixels. Each zoom level doubles them. */
const WORLD_PX = 512

/** How far apart two places are on a map at `zoom`, in CSS pixels. */
export function pixelsApart(a: LonLat, b: LonLat, zoom: number): number {
  const [ax, ay] = mercator(a)
  const [bx, by] = mercator(b)
  const across = Math.abs(ax - bx)
  return Math.hypot(Math.min(across, 1 - across), ay - by) * WORLD_PX * 2 ** zoom
}

/**
 * The least zoom at which a map reaches `px` CSS pixels up from a place before
 * the world ends. It is 0 for a place past 85° north, where the map has ended.
 */
export function zoomWithRoomAbove(place: LonLat, px: number): number {
  const above = mercator(place)[1] * WORLD_PX
  return above > 0 ? Math.log2(px / above) : 0
}

/** The same down from a place. It is 0 for one past 85° south. */
export function zoomWithRoomBelow(place: LonLat, px: number): number {
  const below = (1 - mercator(place)[1]) * WORLD_PX
  return below > 0 ? Math.log2(px / below) : 0
}

/**
 * Where the place picker opens for an event: the place the page shows it at;
 * else the place of the event nearest to it in time, the earlier of two as
 * near; else the start of the route. Null when nothing on the page has a place.
 */
export function initialPickerCenter(event: Ev, events: readonly Ev[], route: LineString): LonLat | null {
  if (event.coords) return event.coords
  const at = Date.parse(event.t)
  let nearest: { coords: LonLat; gap: number; t: number } | null = null
  for (const other of events) {
    if (other.id === event.id || other.coords === null) continue
    const t = Date.parse(other.t)
    const gap = Math.abs(t - at)
    if (nearest === null || gap < nearest.gap || (gap === nearest.gap && t < nearest.t)) {
      nearest = { coords: other.coords, gap, t }
    }
  }
  return nearest?.coords ?? route.coordinates[0] ?? null
}
