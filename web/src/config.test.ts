import { describe, expect, it } from 'vitest'
import {
  DEFAULT_API_BASE,
  DEFAULT_TRIP,
  LIBERTY_STYLE_URL,
  OPENFREEMAP_STYLES,
  readConfig,
  sanitizeTripPath,
} from './config'

describe('sanitizeTripPath', () => {
  it('defaults to the archived fixture', () => {
    expect(sanitizeTripPath(null)).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('')).toBe(DEFAULT_TRIP)
  })

  it('accepts relative trip paths and trims slashes', () => {
    expect(sanitizeTripPath('fixtures/sf-live')).toBe('fixtures/sf-live')
    expect(sanitizeTripPath('/trips/iceland/')).toBe('trips/iceland')
  })

  it('rejects traversal and absolute URLs', () => {
    expect(sanitizeTripPath('../../etc')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('https://evil.example/x')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('//evil.example/x')).toBe(DEFAULT_TRIP)
  })
})

describe('readConfig', () => {
  it("defaults: liberty style, no api base, atlas mode at '/'", () => {
    const c = readConfig('')
    expect(c.styleUrl).toBe(LIBERTY_STYLE_URL)
    expect(c.apiBase).toBe('')
    expect(c.mode).toBe('atlas')
    // DEFAULT_TRIP survives as the error-page fallback even in atlas mode
    expect(c.tripPath).toBe(DEFAULT_TRIP)
  })

  it('is fully swappable from the URL', () => {
    const c = readConfig('?style=osm&api=https://api.example.com&trip=fixtures/sf-live')
    expect(c.styleUrl).toBe('osm')
    expect(c.apiBase).toBe('https://api.example.com')
    expect(c.mode).toBe('trip')
    expect(c.tripPath).toBe('fixtures/sf-live')
  })

  it('accepts a custom style URL', () => {
    expect(readConfig('?style=https://tiles.example/style.json').styleUrl).toBe(
      'https://tiles.example/style.json',
    )
  })
})

describe('readConfig basemap choice (switcher)', () => {
  it('resolves OpenFreeMap style names from ?style=', () => {
    expect(readConfig('?style=dark').styleUrl).toBe(OPENFREEMAP_STYLES.dark)
    expect(readConfig('?style=positron').styleUrl).toBe(OPENFREEMAP_STYLES.positron)
  })

  it('falls back to the stored basemap choice when the URL says nothing', () => {
    expect(readConfig('', {}, '', 'fiord').styleUrl).toBe(OPENFREEMAP_STYLES.fiord)
    expect(readConfig('', {}, '', 'osm').styleUrl).toBe('osm')
  })

  it('?style= wins over the stored choice', () => {
    expect(readConfig('?style=bright', {}, '', 'dark').styleUrl).toBe(OPENFREEMAP_STYLES.bright)
    expect(readConfig('?style=osm', {}, '', 'dark').styleUrl).toBe('osm')
  })

  it('VITE_MAP_STYLE (explicit build config) wins over the stored choice', () => {
    expect(
      readConfig('', { VITE_MAP_STYLE: 'https://tiles.example/s.json' }, '', 'dark').styleUrl,
    ).toBe('https://tiles.example/s.json')
  })

  it('an unknown stored value passes through; empty/null stored means liberty', () => {
    expect(readConfig('', {}, '', 'https://tiles.example/s.json').styleUrl).toBe(
      'https://tiles.example/s.json',
    )
    expect(readConfig('', {}, '', null).styleUrl).toBe(LIBERTY_STYLE_URL)
    expect(readConfig('', {}, '', '').styleUrl).toBe(LIBERTY_STYLE_URL)
  })

  it('Object.prototype keys are not style names — they pass through as strings', () => {
    // A crafted ?style=constructor must not resolve to the Object constructor
    // (a Function) via prototype lookup; unknown names stay pass-through URLs.
    for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      const viaQuery = readConfig(`?style=${name}`).styleUrl
      expect(typeof viaQuery, `?style=${name}`).toBe('string')
      expect(viaQuery).toBe(name)
      const viaStored = readConfig('', {}, '', name).styleUrl
      expect(typeof viaStored, `stored ${name}`).toBe('string')
      expect(viaStored).toBe(name)
    }
  })
})

describe('readConfig api base (owner mode)', () => {
  it('production builds default to the real API', () => {
    expect(readConfig('', { PROD: true }).apiBase).toBe(DEFAULT_API_BASE)
  })

  it('dev/fixture builds keep it empty so inserts fail visibly', () => {
    expect(readConfig('', { PROD: false }).apiBase).toBe('')
  })

  it('?api= still wins over the production default', () => {
    expect(readConfig('?api=https://api.example.com', { PROD: true }).apiBase).toBe(
      'https://api.example.com',
    )
  })

  it('VITE_API_BASE still wins over the production default', () => {
    expect(readConfig('', { PROD: true, VITE_API_BASE: 'https://staging.example.com' }).apiBase).toBe(
      'https://staging.example.com',
    )
  })
})

describe('readConfig path-style deep links (/trips/<id>/)', () => {
  it('selects the trip from the pathname when ?trip= is absent', () => {
    expect(readConfig('', {}, '/trips/iceland/').tripPath).toBe('trips/iceland')
    expect(readConfig('', {}, '/trips/iceland/').mode).toBe('trip')
    expect(readConfig('', {}, '/trips/iceland').tripPath).toBe('trips/iceland')
  })

  it('?trip= wins over the pathname', () => {
    expect(readConfig('?trip=fixtures/sf-live', {}, '/trips/iceland/').tripPath).toBe(
      'fixtures/sf-live',
    )
  })

  it('non-trip-page pathnames render the atlas (tripPath keeps the fallback)', () => {
    // deliberately updated for the homepage atlas (PRD §9.7): '/' with no
    // ?trip= is the atlas now, not the fixture trip
    for (const pathname of [
      '/',
      '/index.html',
      // deeper paths are trip *files*, not pages — never a trip selector
      '/trips/iceland/assets/e1.jpg',
      '/trips/iceland/photos/',
    ]) {
      const c = readConfig('', {}, pathname)
      expect(c.mode).toBe('atlas')
      expect(c.tripPath).toBe(DEFAULT_TRIP)
    }
  })

  it('hostile pathnames sanitize to the default trip, never a hostile path', () => {
    for (const pathname of ['/trips/../', '/trips/a:b/']) {
      const c = readConfig('', {}, pathname)
      expect(c.mode).toBe('trip') // they *look* like trip pages…
      expect(c.tripPath).toBe(DEFAULT_TRIP) // …but sanitize to the fallback
    }
  })

  it('a hostile ?trip= stays a trip page on the sanitize fallback', () => {
    const c = readConfig('?trip=../../etc', {}, '/')
    expect(c.mode).toBe('trip')
    expect(c.tripPath).toBe(DEFAULT_TRIP)
  })
})

describe('readConfig mcp url (footer)', () => {
  it("defaults to '' — the footer derives <origin>/mcp at render time", () => {
    expect(readConfig('').mcpUrl).toBe('')
  })

  it('is overridable via ?mcp= and VITE_MCP_URL', () => {
    expect(readConfig('?mcp=https://travel.michaelwheeler.ai/mcp').mcpUrl).toBe(
      'https://travel.michaelwheeler.ai/mcp',
    )
    expect(readConfig('', { VITE_MCP_URL: 'https://mcp.example/x' }).mcpUrl).toBe(
      'https://mcp.example/x',
    )
  })
})
