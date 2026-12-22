// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preview, type PreviewServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_API_BASE, OPENFREEMAP_STYLES } from './config'
import { OSM_RASTER_STYLE } from './lib/basemap'
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from './securityHeaders'

/** The sources that a directive of the policy, as sent, allows. */
function sourcesOf(directive: string): string[] {
  const entry = CONTENT_SECURITY_POLICY.split(';')
    .map((part) => part.trim().split(/\s+/))
    .find(([name]) => name === directive)
  expect(entry, directive).toBeDefined()
  return entry!.slice(1)
}

const directives = CONTENT_SECURITY_POLICY.split(';').map((part) => part.trim().split(/\s+/)[0])

describe('the Content-Security-Policy', () => {
  it('names each directive once', () => {
    expect(new Set(directives).size).toBe(directives.length)
  })

  it("lets owner mode reach the build's own API", () => {
    expect(sourcesOf('connect-src')).toContain(new URL(DEFAULT_API_BASE).origin)
  })

  it('lets the map load every style on offer and the OpenStreetMap fallback', () => {
    const fallbackTiles = Object.values(OSM_RASTER_STYLE.sources).flatMap((source) =>
      'tiles' in source ? (source.tiles ?? []) : [],
    )
    expect(fallbackTiles.length).toBeGreaterThan(0)
    for (const url of [...Object.values(OPENFREEMAP_STYLES), ...fallbackTiles]) {
      expect(sourcesOf('connect-src'), url).toContain(new URL(url).origin)
    }
  })

  it('runs only scripts and styles from the site: no inline code, eval or wildcard', () => {
    expect(sourcesOf('script-src')).toEqual(["'self'"])
    expect(sourcesOf('style-src')).toEqual(["'self'"])
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/'unsafe-|\*|https?:(?:;|\s|$)/)
  })

  it('starts workers from the site and from blob: URLs', () => {
    // MapLibre 6 loads its worker from a file on the site. MapLibre 5 starts
    // its workers from a blob: URL, so blob: stays while production may
    // serve a MapLibre 5 build. Safari before 15.5 reads child-src for them.
    expect(sourcesOf('worker-src')).toEqual(["'self'", 'blob:'])
    expect(sourcesOf('child-src')).toEqual(["'self'", 'blob:'])
  })

  it('keeps the page out of frames and plugins, and its links and forms on the site', () => {
    expect(sourcesOf('frame-ancestors')).toEqual(["'none'"])
    expect(sourcesOf('object-src')).toEqual(["'none'"])
    expect(sourcesOf('base-uri')).toEqual(["'self'"])
    expect(sourcesOf('form-action')).toEqual(["'self'"])
  })

  it("fits CloudFront's limit for the header, 1,783 characters", () => {
    expect(CONTENT_SECURITY_POLICY.length).toBeLessThanOrEqual(1783)
  })
})

describe('SECURITY_HEADERS', () => {
  it('holds the policy, a year of HSTS without preload, nosniff and the referrer policy', () => {
    expect(SECURITY_HEADERS).toEqual({
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'Strict-Transport-Security': 'max-age=31536000',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    })
  })
})

describe('vite preview', () => {
  const webDir = join(dirname(fileURLToPath(import.meta.url)), '..')
  let outDir: string
  let server: PreviewServer
  let origin: string

  beforeAll(async () => {
    // A stand-in build, so the test needs no `vite build`.
    outDir = mkdtempSync(join(tmpdir(), 'wos-preview-'))
    mkdirSync(join(outDir, 'assets'))
    writeFileSync(join(outDir, 'index.html'), '<!doctype html><title>shell</title>')
    writeFileSync(join(outDir, 'assets', 'index.js'), 'export {}')
    server = await preview({
      root: webDir,
      configFile: join(webDir, 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir },
      preview: { host: '127.0.0.1', port: 0, strictPort: true },
    })
    origin = server.resolvedUrls!.local[0]!
  })

  afterAll(async () => {
    await server?.close()
    rmSync(outDir, { recursive: true, force: true })
  })

  for (const [path, what] of [
    ['/', 'the shell'],
    ['/trips/sf-archived/', 'a trip page, which the preview answers with the shell'],
    ['/assets/index.js', 'a file of the build'],
  ] as const) {
    it(`sends the security headers with ${what}`, async () => {
      const response = await fetch(new URL(path, origin))
      expect(response.status).toBe(200)
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(response.headers.get(name), name).toBe(value)
      }
    })
  }
})
