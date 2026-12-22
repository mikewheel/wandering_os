import { describe, expect, it } from 'vitest'
import {
  DEFAULT_API_BASE,
  DEFAULT_TRIP,
  LIBERTY_STYLE_URL,
  OPENFREEMAP_STYLES,
  readConfig,
  sanitizeTripPath,
} from './config'

/** Every string of one to `length` of the pieces. */
function* combinations(pieces: string[], length: number): Generator<string> {
  if (length === 0) return
  for (const piece of pieces) {
    yield piece
    for (const rest of combinations(pieces, length - 1)) yield piece + rest
  }
}

/** A trip id as the iPhone app writes one: a lowercased UUID. */
const TRIP_ID = '6f1c2b8e-3d4a-4f5b-9c7d-2e1f0a9b8c7d'

describe('sanitizeTripPath', () => {
  it('defaults to the archived fixture', () => {
    expect(sanitizeTripPath(null)).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('')).toBe(DEFAULT_TRIP)
  })

  it('accepts relative trip paths and trims slashes', () => {
    expect(sanitizeTripPath('fixtures/sf-live')).toBe('fixtures/sf-live')
    expect(sanitizeTripPath('/trips/iceland/')).toBe('trips/iceland')
    // The value the iPhone app's Blog tab sends in ?trip=.
    expect(sanitizeTripPath(`trips/${TRIP_ID}`)).toBe(`trips/${TRIP_ID}`)
  })

  it('rejects traversal and absolute URLs', () => {
    expect(sanitizeTripPath('../../etc')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('https://evil.example/x')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('//evil.example/x')).toBe(DEFAULT_TRIP)
  })

  it('refuses a backslash, a control character or an escaped separator anywhere in the path', () => {
    for (const value of [
      // The URL parser reads `\` as `/` and drops tabs and line breaks, so
      // `/${value}/data.json` names the host evil.example.
      '\\evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/\\/evil.example',
      '/\t/evil.example',
      '/\r/evil.example',
      '/\n/evil.example',
      'trips\\some-trip',
      'trips/some\ttrip',
      'trips/some\u0000trip',
      'trips/some\u007ftrip',
      // At either end, trim() removes a tab, a line break, a vertical tab or
      // a form feed before the URL parser sees it.
      '\ttrips/some-trip',
      'trips/some-trip\n',
      '\rtrips/some-trip',
      'trips/some-trip\u000b',
      '\ftrips/some-trip',
      '%2F%2Fevil.example',
      '%2f%2fevil.example',
      '%5C%5Cevil.example',
      '/%5c/evil.example',
      'trips%2Fsome-trip',
    ]) {
      expect(sanitizeTripPath(value), JSON.stringify(value)).toBe(DEFAULT_TRIP)
    }
  })

  it('refuses dot segments, which move the path to another folder', () => {
    for (const value of [
      // The forms that resolved to the path //evil.example through ?api=.
      '/.//evil.example',
      '/..//evil.example',
      '/%2e//evil.example',
      './/evil.example',
      'x/..//evil.example',
      '/./\\evil.example',
      './trips/some-trip',
      'trips/./some-trip',
      'trips/%2E/some-trip',
      'trips/%2e%2e/elsewhere',
    ]) {
      expect(sanitizeTripPath(value), JSON.stringify(value)).toBe(DEFAULT_TRIP)
    }
  })

  it('refuses a path that the URL parser changes', () => {
    for (const value of ['trips/some trip', 'trips/some-trip?x=1', 'trips/some-trip#x', 'trips/caf\u00e9']) {
      expect(sanitizeTripPath(value), JSON.stringify(value)).toBe(DEFAULT_TRIP)
    }
  })

  it('every path it gives loads data.json from that folder on the page’s origin', () => {
    // Every value of up to five of the pieces, built into the address of
    // data.json the way App.tsx builds it.
    const page = new URL('https://travel.example/trips/some-trip/')
    const pieces = ['/', '\\', '.', '..', '%2e', '%2f', '%5c', '\t', '\n', 'evil.example']
    const elsewhere = [...combinations(pieces, 5)].filter((value) => {
      const path = sanitizeTripPath(value)
      try {
        const url = new URL(`/${path}/data.json`, page)
        return url.origin !== page.origin || url.pathname !== `/${path}/data.json`
      } catch {
        return true
      }
    })
    expect(elsewhere).toEqual([])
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

  it('?api= in a development build takes any address', () => {
    expect(readConfig('?api=https://api.example.com', { PROD: false }).apiBase).toBe(
      'https://api.example.com',
    )
    expect(readConfig('?api=http://127.0.0.1:9', {}).apiBase).toBe('http://127.0.0.1:9')
  })

  it('?api= in a production build takes a path on the page’s own origin', () => {
    expect(readConfig('?api=/mock-api', { PROD: true }).apiBase).toBe('/mock-api')
    expect(readConfig('?api=/mock-api/', { PROD: true }).apiBase).toBe('/mock-api/')
    expect(readConfig('?api=mock-api', { PROD: true }).apiBase).toBe('/mock-api')
    expect(readConfig('?api=/x/../mock-api', { PROD: true }).apiBase).toBe('/mock-api')
  })

  it('?api= in a production build takes an address on the origin of the build’s own API', () => {
    expect(readConfig(`?api=${DEFAULT_API_BASE}/`, { PROD: true }).apiBase).toBe(`${DEFAULT_API_BASE}/`)
    expect(
      readConfig('?api=https://staging.example.com/v1', {
        PROD: true,
        VITE_API_BASE: 'https://staging.example.com',
      }).apiBase,
    ).toBe('https://staging.example.com/v1')
  })

  it('?api= in a production build that names another origin leaves owner mode without an API', () => {
    // Owner requests carry the owner token as a bearer header.
    for (const value of [
      'https://api.attacker.example',
      'http://api.travel.michaelwheeler.ai',
      '//api.attacker.example',
      '/\\api.attacker.example',
      '\\\\api.attacker.example',
      '/\t/api.attacker.example',
      ' //api.attacker.example',
      'javascript:alert(1)',
      // Dot segments resolve to the path //api.attacker.example, which a
      // request reads as a host.
      '/.//api.attacker.example',
      '/..//api.attacker.example',
      '/%2e//api.attacker.example',
      './/api.attacker.example',
      'x/..//api.attacker.example',
      '/mock-api/..//api.attacker.example',
      '/./\\api.attacker.example',
    ]) {
      expect(readConfig(`?api=${encodeURIComponent(value)}`, { PROD: true }).apiBase, value).toBe('')
    }
    expect(
      readConfig('?api=https://api.travel.michaelwheeler.ai', {
        PROD: true,
        VITE_API_BASE: 'https://staging.example.com',
      }).apiBase,
    ).toBe('')
  })

  it('no ?api= in a production build sends owner requests to another origin', () => {
    // Every value of up to five of the pieces, built into a request address
    // the way lib/owner.ts builds one. An address that does not parse is never sent.
    const page = 'https://travel.example/trips/some-trip/'
    const allowed = [new URL(page).origin, new URL(DEFAULT_API_BASE).origin]
    const leaks = [...combinations(['/', '\\', '.', '..', 'https:', 'api.attacker.example'], 5)].filter((value) => {
      const base = readConfig(`?api=${encodeURIComponent(value)}`, { PROD: true }).apiBase
      if (base === '') return false
      try {
        return !allowed.includes(new URL(`${base.replace(/\/+$/, '')}/v1/produce`, page).origin)
      } catch {
        return false
      }
    })
    expect(leaks).toEqual([])
  })

  it('an empty ?api= turns owner requests off in any build', () => {
    expect(readConfig('?api=', { PROD: true }).apiBase).toBe('')
    expect(readConfig('?api=', { PROD: false }).apiBase).toBe('')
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
    expect(readConfig('', {}, `/trips/${TRIP_ID}/`).tripPath).toBe(`trips/${TRIP_ID}`)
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
    // A browser's location.pathname has `\` read as `/` and other characters
    // escaped, so a separator reaches the page as %5C or %2F.
    for (const pathname of ['/trips/../', '/trips/a:b/', '/trips/%5Cevil.example/', '/trips/%2F%2Fevil.example/']) {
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
