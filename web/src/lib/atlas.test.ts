import { describe, expect, it } from 'vitest'
import {
  anyLive,
  atlasAssetBase,
  atlasBounds,
  loadAtlasData,
  parseAtlasData,
  tripHref,
  tripStrokeColor,
} from './atlas'

const wireTrip = (over: Record<string, unknown> = {}) => ({
  id: 'jp-2026',
  name: 'Japan · Mar 2026',
  status: 'archived',
  startedAt: '2026-03-01T00:00:00.000Z',
  endedAt: '2026-03-14T00:00:00.000Z',
  bbox: [135.5, 34.6, 139.9, 35.8],
  route: [
    [139.7, 35.68],
    [135.5, 34.69],
  ],
  counts: { events: 42, photos: 11 },
  ...over,
})

const wireStray = (over: Record<string, unknown> = {}) => ({
  eventId: 'e-1',
  type: 'note',
  t: '2026-07-01T12:00:00.000Z',
  coords: [-122.4, 37.78],
  text: 'a stray thought',
  asset: null,
  thumb: null,
  ...over,
})

const wire = (over: Record<string, unknown> = {}) => ({
  schema: 'atlas.v1',
  generatedAt: '2026-07-06T12:00:00.000Z',
  trips: [wireTrip()],
  strays: [wireStray()],
  ...over,
})

describe('parseAtlasData (defensive — a broken atlas must never take the page down)', () => {
  it('copies only the fields the view needs', () => {
    const atlas = parseAtlasData(wire())
    expect(atlas.trips).toHaveLength(1)
    expect(atlas.trips[0]).toEqual({
      id: 'jp-2026',
      name: 'Japan · Mar 2026',
      status: 'archived',
      startedAt: '2026-03-01T00:00:00.000Z',
      endedAt: '2026-03-14T00:00:00.000Z',
      bbox: [135.5, 34.6, 139.9, 35.8],
      route: [
        [139.7, 35.68],
        [135.5, 34.69],
      ],
      counts: { events: 42, photos: 11 },
    })
    expect(atlas.strays[0]).toEqual({
      eventId: 'e-1',
      type: 'note',
      t: '2026-07-01T12:00:00.000Z',
      coords: [-122.4, 37.78],
      text: 'a stray thought',
      asset: null,
      thumb: null,
    })
  })

  it('drops malformed rows and unknown stray types, keeps the rest', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [wireTrip(), { junk: true }, wireTrip({ id: '' })],
        strays: [wireStray(), wireStray({ type: 'llm_exchange' }), 42, wireStray({ t: 7 })],
      }),
    )
    expect(atlas.trips).toHaveLength(1)
    expect(atlas.strays).toHaveLength(1)
  })

  it('location-less strays survive (coords null) — they list temporally', () => {
    const atlas = parseAtlasData(wire({ strays: [wireStray({ coords: null })] }))
    expect(atlas.strays[0]!.coords).toBeNull()
  })

  it('nullable trip geometry survives; garbage geometry drops to null', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [
          wireTrip({ bbox: null, route: null }),
          wireTrip({ id: 'x2', bbox: [1, 2], route: [['a', 'b']] }),
        ],
      }),
    )
    expect(atlas.trips[0]!.bbox).toBeNull()
    expect(atlas.trips[0]!.route).toBeNull()
    expect(atlas.trips[1]!.bbox).toBeNull()
    expect(atlas.trips[1]!.route).toBeNull()
  })

  it('total garbage degrades to an empty atlas', () => {
    expect(parseAtlasData(null)).toEqual({ generatedAt: null, trips: [], strays: [] })
    expect(parseAtlasData('nope').trips).toEqual([])
    expect(parseAtlasData({ trips: 'x', strays: 9 }).strays).toEqual([])
  })
})

describe('atlasBounds (fit everything on load)', () => {
  it('spans trip routes, trip bboxes and stray coords', () => {
    const atlas = parseAtlasData(wire())
    expect(atlasBounds(atlas)).toEqual([
      [-122.4, 34.6],
      [139.9, 37.78],
    ])
  })

  it('uses bbox when a trip has no route, and skips coordless strays', () => {
    const atlas = parseAtlasData(
      wire({
        trips: [wireTrip({ route: null })],
        strays: [wireStray({ coords: null })],
      }),
    )
    expect(atlasBounds(atlas)).toEqual([
      [135.5, 34.6],
      [139.9, 35.8],
    ])
  })

  it('returns null when nothing has coordinates', () => {
    const atlas = parseAtlasData(
      wire({ trips: [wireTrip({ route: null, bbox: null })], strays: [wireStray({ coords: null })] }),
    )
    expect(atlasBounds(atlas)).toBeNull()
  })
})

describe('anyLive (drives the 30 s poll)', () => {
  it('true only when some trip is live', () => {
    expect(anyLive(parseAtlasData(wire()))).toBe(false)
    expect(
      anyLive(parseAtlasData(wire({ trips: [wireTrip(), wireTrip({ id: 'l', status: 'live', endedAt: null })] }))),
    ).toBe(true)
  })
})

describe('tripHref / atlasAssetBase (published vs fixture sources)', () => {
  it('published atlas links to the real trip pages', () => {
    expect(tripHref('jp-2026', 'published')).toBe('/trips/jp-2026/')
  })

  it('fixture atlas links to the committed fixture trips', () => {
    expect(tripHref('sf-archived', 'fixture')).toBe('?trip=fixtures/sf-archived')
  })

  it('asset paths resolve against the atlas directory that served the data', () => {
    expect(atlasAssetBase('published', '/')).toBe('/atlas/')
    expect(atlasAssetBase('fixture', '/')).toBe('/fixtures/atlas/')
  })
})

describe('tripStrokeColor (distinguishable per-trip hues)', () => {
  it('is deterministic and distinct for neighboring trips', () => {
    expect(tripStrokeColor(0)).toBe(tripStrokeColor(0))
    const four = [0, 1, 2, 3].map(tripStrokeColor)
    expect(new Set(four).size).toBe(4)
  })
})

describe('loadAtlasData (published first, committed fixture as the dev fallback)', () => {
  const okJson = (body: unknown) =>
    ({ ok: true, json: async () => body }) as unknown as Response
  const notFound = { ok: false, json: async () => null } as unknown as Response

  it('prefers the published atlas', async () => {
    const fetchFn = (async (url: RequestInfo | URL) => {
      expect(String(url)).toBe('/atlas/data.json')
      return okJson(wire())
    }) as typeof fetch
    const loaded = await loadAtlasData('/', fetchFn)
    expect(loaded!.source).toBe('published')
    expect(loaded!.atlas.trips).toHaveLength(1)
  })

  it('falls back to fixtures/atlas/data.json when the real atlas 404s', async () => {
    const urls: string[] = []
    const fetchFn = (async (url: RequestInfo | URL) => {
      urls.push(String(url))
      return String(url).includes('fixtures') ? okJson(wire()) : notFound
    }) as typeof fetch
    const loaded = await loadAtlasData('/', fetchFn)
    expect(urls).toEqual(['/atlas/data.json', '/fixtures/atlas/data.json'])
    expect(loaded!.source).toBe('fixture')
  })

  it('returns null when both are unreachable', async () => {
    const fetchFn = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    expect(await loadAtlasData('/', fetchFn)).toBeNull()
  })
})
