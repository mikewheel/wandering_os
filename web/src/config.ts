/**
 * Viewer configuration. Everything is overridable from the URL so the same
 * build serves fixtures, dev, and production:
 *
 *   ?trip=fixtures/sf-live       — trip base path, a folder on the page's
 *                                  own origin (see sanitizeTripPath); with no
 *                                  ?trip= and no /trips/<id>/ path the shell
 *                                  renders the atlas homepage instead (PRD §9.7)
 *   ?style=<url> | ?style=osm    — map style override (default: OpenFreeMap liberty);
 *                                  also accepts an OpenFreeMap style name (?style=dark)
 *   ?api=<base>                  — produce API base for owner mode; a production
 *                                  build takes only a path on the page's
 *                                  origin or an address on its own API's
 *                                  origin (see apiBaseOf)
 *   ?mcp=<url>                   — MCP endpoint shown in the footer
 *
 * plus VITE_MAP_STYLE / VITE_API_BASE / VITE_MCP_URL at build time. A
 * path-style URL (/trips/<id>/ — CloudFront rewrites it to the shell) selects
 * that trip too; ?trip= wins when both are present. The map pane's basemap
 * switcher persists its choice under localStorage `wos.mapStyle`; explicit
 * URL/build config wins over that, which wins over the liberty default.
 */

/** Keyless OpenFreeMap-hosted vector styles (all verified live 2026-07). */
export const OPENFREEMAP_STYLES = {
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
  bright: 'https://tiles.openfreemap.org/styles/bright',
  positron: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
  fiord: 'https://tiles.openfreemap.org/styles/fiord',
} as const

export const LIBERTY_STYLE_URL = OPENFREEMAP_STYLES.liberty

/** localStorage key for the basemap switcher's persisted choice. */
export const MAP_STYLE_KEY = 'wos.mapStyle'

export const DEFAULT_TRIP = 'fixtures/sf-archived'

/**
 * Owner-mode API base for production builds. Dev/fixture builds keep '' so a
 * stray insert fails visibly (see lib/owner.ts) instead of writing to prod.
 */
export const DEFAULT_API_BASE = 'https://api.travel.michaelwheeler.ai'

export interface ViewerConfig {
  /**
   * What the shell renders (PRD §9.7): 'atlas' — the homepage world map —
   * whenever nothing selects a trip (no ?trip=, no /trips/<id>/ path);
   * 'trip' — the single-trip viewer — otherwise. DEFAULT_TRIP is no longer
   * what '/' renders; it survives as the ?trip= sanitize fallback and the
   * error-page links.
   */
  mode: 'atlas' | 'trip'
  /** Style URL, or the literal 'osm' for the raster fallback. */
  styleUrl: string
  apiBase: string
  /** MCP endpoint for the footer; '' = derive `<origin>/mcp` at render time. */
  mcpUrl: string
  tripPath: string
}

/** The slice of import.meta.env readConfig reads — injectable in tests. */
export interface ConfigEnv {
  PROD?: boolean
  VITE_MAP_STYLE?: string
  VITE_API_BASE?: string
  VITE_MCP_URL?: string
}

/**
 * Stands in for the page's origin when a relative `?trip=` or `?api=` is
 * resolved. The `.invalid` domain is reserved and never resolves.
 */
const PLACEHOLDER_ORIGIN = 'https://page.invalid'

/**
 * The path that a relative URL names on the page's origin, or null when it
 * names another origin. The URL parser drops tabs and line breaks and reads
 * `\` as `/`, so a value such as `/\host` names another origin; resolving it
 * shows which. Dot segments can also leave a path that starts with `//`, as
 * `/.//host` does, and a request reads that path as another host, so such a
 * path gives null too.
 */
function pathOnPageOrigin(value: string): string | null {
  try {
    const url = new URL(value, PLACEHOLDER_ORIGIN)
    return url.origin === PLACEHOLDER_ORIGIN && !url.pathname.startsWith('//') ? url.pathname : null
  } catch {
    return null
  }
}

/**
 * A control character, which the URL parser drops or escapes; `\`, which it
 * reads as `/`; or an escaped `/` or `\`.
 */
const REFUSED_IN_TRIP_PATH = /[\u0000-\u001f\u007f\\]|%2f|%5c/i

/**
 * The folder of a trip's files, from `?trip=` or a /trips/<id>/ path,
 * relative to the site root and without slashes at the ends. App.tsx loads
 * `/<path>/data.json` and the trip's photos and recordings from that folder,
 * so it has to be a folder on the page's own origin: a file from another
 * site would choose what the page shows, and the event ids that owner mode's
 * Edit and Delete send with the owner token.
 *
 * A path is kept when the URL parser gives it back unchanged on the page's
 * origin, which leaves out dot segments and anything the parser escapes,
 * such as a space. A value with `..`, `:`, `//`, a control character, a
 * backslash or an escaped separator is refused without parsing. A refused or
 * empty value gives the default trip.
 */
export function sanitizeTripPath(raw: string | null | undefined): string {
  if (!raw || REFUSED_IN_TRIP_PATH.test(raw)) return DEFAULT_TRIP
  const t = raw.trim()
  // Check the raw value: '//host/x' would look relative after slash-stripping.
  if (t.includes('..') || t.includes(':') || t.includes('//')) return DEFAULT_TRIP
  const trimmed = t.replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return DEFAULT_TRIP
  return pathOnPageOrigin(`/${trimmed}`) === `/${trimmed}` ? trimmed : DEFAULT_TRIP
}

/**
 * Trip *pages* only — /trips/<id> with exactly one segment, optional trailing
 * slash. Deeper paths are trip files (data.json, assets), never a selector.
 * sanitizeTripPath still vets whatever this matches.
 */
function tripFromPathname(pathname: string): string | null {
  return /^\/trips\/[^/]+\/?$/.test(pathname) ? pathname : null
}

/**
 * A style name ('dark'), the literal 'osm', or a raw URL → style value.
 * Own-key check only: prototype keys (?style=constructor) are not style
 * names and pass through like any other unknown value.
 */
function resolveStyle(nameOrUrl: string): string {
  if (nameOrUrl === '') return LIBERTY_STYLE_URL
  if (Object.hasOwn(OPENFREEMAP_STYLES, nameOrUrl)) {
    return OPENFREEMAP_STYLES[nameOrUrl as keyof typeof OPENFREEMAP_STYLES]
  }
  return nameOrUrl
}

/** The origin of an absolute URL, or null for a relative one. */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

/**
 * The owner-mode API base: `?api=`, else the build's own. Owner requests
 * carry the owner token, so a production build takes `?api=` only when it
 * names a path on the page's origin, such as the end-to-end tests'
 * `/mock-api`, or an address on the origin of the build's own API. Any other
 * value gives an empty base, and owner requests then fail before they are
 * sent. A development build takes any value.
 */
function apiBaseOf(param: string | null, env: ConfigEnv): string {
  const buildBase = env.VITE_API_BASE ?? (env.PROD ? DEFAULT_API_BASE : '')
  if (param === null) return buildBase
  if (!env.PROD || param === '') return param
  const origin = originOf(param)
  if (origin !== null) return origin === originOf(buildBase) ? param : ''
  return pathOnPageOrigin(param) ?? ''
}

export function readConfig(
  search: string,
  env: ConfigEnv = import.meta.env,
  pathname = '',
  /** The persisted basemap choice (localStorage `wos.mapStyle`), if any. */
  storedStyle: string | null = null,
): ViewerConfig {
  const q = new URLSearchParams(search)
  const styleParam = q.get('style') ?? env.VITE_MAP_STYLE ?? storedStyle ?? ''
  const tripSelector = q.get('trip') ?? tripFromPathname(pathname)
  return {
    mode: tripSelector === null ? 'atlas' : 'trip',
    styleUrl: resolveStyle(styleParam),
    apiBase: apiBaseOf(q.get('api'), env),
    mcpUrl: q.get('mcp') ?? env.VITE_MCP_URL ?? '',
    tripPath: sanitizeTripPath(tripSelector),
  }
}
