/**
 * The response headers that protect the site. CloudFront sends them with the
 * pages and the trip files (infra/lib/web-stack.ts), and `vite preview` sends
 * them too (vite.config.ts), so the browser tests run under the policy that
 * production serves.
 *
 * The module imports nothing, because the CDK app in infra/ imports it as well.
 */

/**
 * Where the page may load each kind of resource from. Add a host to the
 * directive of the resource that needs it, and keep `'self'` first.
 */
const DIRECTIVES: Readonly<Record<string, readonly string[]>> = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'"],
  // MapLibre's control icons and the favicon are data: URLs. MapLibre fetches
  // tiles and sprites, so the map hosts are under connect-src.
  'img-src': ["'self'", 'data:'],
  'font-src': ["'self'"],
  'connect-src': [
    "'self'",
    // owner mode: DEFAULT_API_BASE in config.ts
    'https://api.travel.michaelwheeler.ai',
    // OpenFreeMap styles, tiles, sprites and glyphs: OPENFREEMAP_STYLES in config.ts
    'https://tiles.openfreemap.org',
    // the raster fallback: OSM_RASTER_STYLE in lib/basemap.ts
    'https://tile.openstreetmap.org',
  ],
  'media-src': ["'self'"],
  // MapLibre 6 starts its workers from a file on the site. MapLibre 5 starts
  // them from a blob: URL, so blob: stays while the site may still serve a
  // MapLibre 5 build. Safari before 15.5 reads child-src for workers.
  'worker-src': ["'self'", 'blob:'],
  'child-src': ["'self'", 'blob:'],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
}

/** The Content-Security-Policy header value. */
export const CONTENT_SECURITY_POLICY = Object.entries(DIRECTIVES)
  .map(([directive, sources]) => [directive, ...sources].join(' '))
  .join('; ')

/** One year. The header names no subdomains and asks for no preload list. */
export const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60

/** Header name to value, as the site sends them. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Strict-Transport-Security': `max-age=${HSTS_MAX_AGE_SECONDS}`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}
