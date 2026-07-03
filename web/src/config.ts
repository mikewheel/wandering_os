/**
 * Viewer configuration. Everything is overridable from the URL so the same
 * build serves fixtures, dev, and production:
 *
 *   ?trip=fixtures/sf-live       — trip base path (default: archived fixture)
 *   ?style=<url> | ?style=osm    — map style override (default: OpenFreeMap liberty)
 *   ?api=<base>                  — produce API base for owner mode
 *
 * plus VITE_MAP_STYLE / VITE_API_BASE at build time.
 */

export const LIBERTY_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty'
export const DEFAULT_TRIP = 'fixtures/sf-archived'

export interface ViewerConfig {
  /** Style URL, or the literal 'osm' for the raster fallback. */
  styleUrl: string
  apiBase: string
  tripPath: string
}

/** Relative paths only — no traversal, no schemes. Bad input → default trip. */
export function sanitizeTripPath(raw: string | null | undefined): string {
  if (!raw) return DEFAULT_TRIP
  const t = raw.trim()
  // Check the raw value: '//host/x' would look relative after slash-stripping.
  if (t.includes('..') || t.includes(':') || t.includes('//')) return DEFAULT_TRIP
  const trimmed = t.replace(/^\/+|\/+$/g, '')
  return trimmed === '' ? DEFAULT_TRIP : trimmed
}

export function readConfig(search: string): ViewerConfig {
  const q = new URLSearchParams(search)
  const env = import.meta.env as Record<string, string | undefined>
  const styleParam = q.get('style') ?? env.VITE_MAP_STYLE ?? ''
  return {
    styleUrl: styleParam === '' ? LIBERTY_STYLE_URL : styleParam,
    apiBase: q.get('api') ?? env.VITE_API_BASE ?? '',
    tripPath: sanitizeTripPath(q.get('trip')),
  }
}
