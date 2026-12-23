import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ATLAS_ROUTE_POINTS,
  ATLAS_STRAY_TEXT_MAX,
  atlasSchema,
  atlasStraySchema,
  atlasTripSchema,
  type AtlasTrip,
  type DataJson,
} from '../src/schema.js'
import {
  ATLAS_CACHE,
  ATLAS_KEY,
  atlasTripEntryFrom,
  parseAtlas,
  replaceAtlasStrays,
  upsertAtlasTrip,
} from '../src/atlas.js'
import { publishTrip, type PublishPorts } from '../src/core.js'
import type { TripSnapshot } from '../src/source.js'
import { at, memoryWebWriter } from './helpers.js'

const GEN = '2026-07-06T12:00:00.000Z'
const GEN_LATER = '2026-07-06T12:01:00.000Z'

const tripEntry = (over: Partial<AtlasTrip> = {}): AtlasTrip => ({
  id: 'test-trip-1',
  name: 'SF · Jul 2026',
  status: 'live',
  startedAt: at(0),
  endedAt: null,
  bbox: [-122.4021, 37.7833, -122.4, 37.785],
  route: [
    [-122.4021, 37.7833],
    [-122.4, 37.785],
  ],
  counts: { events: 2, photos: 1 },
  ...over,
})

const stray = (over: Record<string, unknown> = {}) =>
  ({
    eventId: 'e-stray-1',
    type: 'note',
    t: at(10),
    coords: [-122.4021, 37.7833] as [number, number],
    text: 'a stray thought',
    asset: null,
    thumb: null,
    ...over,
  }) as import('../src/schema.js').AtlasStray

const dataFor = (over: Partial<DataJson> = {}): DataJson => ({
  trip: {
    id: 'test-trip-1',
    name: 'SF · Jul 2026',
    startedAt: at(0),
    endedAt: null,
    summary: null,
    status: 'live',
    stats: { km: 1.2, days: 1, events: 5 },
  },
  route: {
    type: 'LineString',
    coordinates: [
      [-122.4021, 37.7833],
      [-122.4, 37.785],
    ],
  },
  stays: [],
  events: [
    { id: 'e1', type: 'note', t: at(10), text: 'hello', coords: [-122.41, 37.782], asset: null, replyTo: null },
    {
      id: 'e2',
      type: 'photo',
      t: at(20),
      text: null,
      coords: null,
      asset: { src: 'assets/e2.jpg', thumb: 'assets/e2.thumb.jpg', w: 1600, h: 1067 },
      replyTo: null,
    },
  ],
  ...over,
})

// ---------------------------------------------------------------------------
// Contract — the atlas is the widest friend-facing file (every trip + every
// stray), so its schema must be as strict as trips/index.json.
// ---------------------------------------------------------------------------

describe('the committed viewer fixture validates against the contract', () => {
  it('web/public/fixtures/atlas/data.json parses', () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          '..', '..', '..', 'web', 'public', 'fixtures', 'atlas', 'data.json',
        ),
        'utf8',
      ),
    ) as unknown
    const atlas = atlasSchema.parse(fixture)
    expect(atlas.trips.length).toBeGreaterThan(1)
    expect(atlas.strays.length).toBeGreaterThan(1)
    // the fixture exercises the location-less stray path
    expect(atlas.strays.some((s) => s.coords === null)).toBe(true)
  })
})

describe('atlas contract (atlas.v1, friend-facing, CLAUDE.md privacy invariant)', () => {
  it('accepts the documented shape', () => {
    const parsed = atlasSchema.safeParse({
      schema: 'atlas.v1',
      generatedAt: GEN,
      trips: [tripEntry()],
      strays: [stray()],
    })
    expect(parsed.success).toBe(true)
  })

  it('is strict: device metadata and unknown keys are structurally rejected', () => {
    expect(
      atlasTripSchema.safeParse({ ...tripEntry(), deviceId: 'iphone-15' }).success,
    ).toBe(false)
    expect(atlasStraySchema.safeParse({ ...stray(), idfv: 'ABC' }).success).toBe(false)
    expect(
      atlasSchema.safeParse({
        schema: 'atlas.v1',
        generatedAt: GEN,
        trips: [],
        strays: [],
        meta: {},
      }).success,
    ).toBe(false)
  })

  it('strays carry only whitelisted types — llm_exchange stays out', () => {
    expect(atlasStraySchema.safeParse(stray({ type: 'llm_exchange' })).success).toBe(false)
    expect(atlasStraySchema.safeParse(stray({ type: 'location_stream' })).success).toBe(false)
    expect(atlasStraySchema.safeParse(stray({ type: 'photo' })).success).toBe(true)
  })

  it('a stray voice note may carry its playable file', () => {
    const media = { kind: 'audio', src: `assets/e-stray-1.m4a`, durationSec: 3 }
    expect(atlasStraySchema.safeParse(stray({ type: 'audio', media })).success).toBe(true)
    expect(
      atlasStraySchema.safeParse(stray({ type: 'audio', media: { ...media, make: 'Apple' } })).success,
    ).toBe(false)
  })

  it('a bot reply may name the stray it answers, and one stored without the key stays valid', () => {
    const reply = stray({ eventId: 'e-stray-2', type: 'bot_reply' })
    expect(atlasStraySchema.parse(reply)).toEqual(reply)
    const named = { ...reply, replyTo: 'e-stray-1' }
    expect(atlasStraySchema.parse(named)).toEqual(named)
    for (const replyTo of ['', null, 7]) {
      expect(atlasStraySchema.safeParse({ ...reply, replyTo }).success).toBe(false)
    }
  })

  it('location-less strays are valid (coords null) and text is capped', () => {
    expect(atlasStraySchema.safeParse(stray({ coords: null })).success).toBe(true)
    expect(
      atlasStraySchema.safeParse(stray({ text: 'x'.repeat(ATLAS_STRAY_TEXT_MAX + 1) })).success,
    ).toBe(false)
  })

  it('a trip route is capped at the atlas budget', () => {
    const long = Array.from({ length: ATLAS_ROUTE_POINTS + 1 }, (_, i) => [
      -122.4 + i * 1e-4,
      37.78,
    ])
    expect(atlasTripSchema.safeParse(tripEntry({ route: long as never })).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// atlasTripEntryFrom — derived from the ALREADY-scrubbed data.json content,
// never from pre-scrub snapshots.
// ---------------------------------------------------------------------------

describe('atlasTripEntryFrom (derives from published data.json content)', () => {
  it('copies the header, decimates the route and computes the bbox', () => {
    const entry = atlasTripEntryFrom(dataFor(), at(10))
    expect(entry.id).toBe('test-trip-1')
    expect(entry.status).toBe('live')
    expect(entry.lastEventAt).toBe(at(10)) // lets the homepage retire a silent trip
    expect(entry.route).toEqual([
      [-122.4021, 37.7833],
      [-122.4, 37.785],
    ])
    // bbox spans route AND event coords (both already scrubbed): the e1
    // event at [-122.41, 37.782] widens west AND south past the route extent
    expect(entry.bbox).toEqual([-122.41, 37.782, -122.4, 37.785])
    expect(entry.counts).toEqual({ events: 2, photos: 1 })
  })

  it('caps the route at the atlas budget', () => {
    const coordinates = Array.from(
      { length: 500 },
      (_, i) => [-122.4 + i * 1e-4, 37.78] as [number, number],
    )
    const entry = atlasTripEntryFrom(dataFor({ route: { type: 'LineString', coordinates } }), at(10))
    expect(entry.route!.length).toBeLessThanOrEqual(ATLAS_ROUTE_POINTS)
    expect(entry.route![0]).toEqual(coordinates[0])
    expect(entry.route!.at(-1)).toEqual(coordinates.at(-1))
  })

  it('a coordinate-free trip still lists — route and bbox null', () => {
    const entry = atlasTripEntryFrom(
      dataFor({
        route: { type: 'LineString', coordinates: [] },
        events: [
          { id: 'e1', type: 'note', t: at(10), text: 'hi', coords: null, asset: null, replyTo: null },
        ],
      }),
      at(10),
    )
    expect(entry.route).toBeNull()
    expect(entry.bbox).toBeNull()
    expect(entry.counts).toEqual({ events: 1, photos: 0 })
  })
})

// ---------------------------------------------------------------------------
// upsertAtlasTrip / replaceAtlasStrays — same defensive read-modify-write +
// changed-gate pattern as tripsIndex.ts.
// ---------------------------------------------------------------------------

describe('upsertAtlasTrip', () => {
  it('creates the atlas from nothing', () => {
    const { atlas, changed } = upsertAtlasTrip(null, 'test-trip-1', tripEntry(), GEN)
    expect(changed).toBe(true)
    expect(atlas).toEqual({ schema: 'atlas.v1', generatedAt: GEN, trips: [tripEntry()], strays: [] })
  })

  it('is idempotent: an identical re-upsert reports no change and keeps generatedAt', () => {
    const first = upsertAtlasTrip(null, 'test-trip-1', tripEntry(), GEN)
    const second = upsertAtlasTrip(first.atlas, 'test-trip-1', tripEntry(), GEN_LATER)
    expect(second.changed).toBe(false)
    expect(second.atlas).toEqual(first.atlas)
    expect(second.atlas.generatedAt).toBe(GEN)
  })

  it('bumps generatedAt only when the content actually changed', () => {
    const first = upsertAtlasTrip(null, 'test-trip-1', tripEntry(), GEN)
    const ended = tripEntry({ status: 'archived', endedAt: at(720) })
    const second = upsertAtlasTrip(first.atlas, 'test-trip-1', ended, GEN_LATER)
    expect(second.changed).toBe(true)
    expect(second.atlas.generatedAt).toBe(GEN_LATER)
    expect(second.atlas.trips).toEqual([ended])
  })

  it('entry=null removes the trip (hidden trips leave the atlas)', () => {
    const first = upsertAtlasTrip(null, 'test-trip-1', tripEntry(), GEN)
    const { atlas, changed } = upsertAtlasTrip(first.atlas, 'test-trip-1', null, GEN_LATER)
    expect(changed).toBe(true)
    expect(atlas.trips).toEqual([])
  })

  it('keeps newest-first order by startedAt and preserves the strays half', () => {
    const older = tripEntry({ id: 'test-older', startedAt: at(-86_400) })
    const withStrays = replaceAtlasStrays(
      upsertAtlasTrip(null, 'test-older', older, GEN).atlas,
      [stray()],
      GEN,
    ).atlas
    const { atlas } = upsertAtlasTrip(withStrays, 'test-trip-1', tripEntry(), GEN_LATER)
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-trip-1', 'test-older'])
    expect(atlas.strays).toEqual([stray()])
  })

  it('keeps stored strays with and without a playable file, and a reply with and without its question', () => {
    const voiceNote = stray({
      eventId: 'e-stray-2',
      type: 'audio',
      t: at(20),
      media: { kind: 'audio', src: 'assets/e-stray-2.m4a', durationSec: 10.7 },
    })
    const older = stray({ eventId: 'e-stray-3', type: 'bot_reply', t: at(30) })
    const reply = stray({ eventId: 'e-stray-4', type: 'bot_reply', t: at(40), replyTo: 'e-stray-1' })
    const strays = [stray(), voiceNote, older, reply]
    const stored = { schema: 'atlas.v1', generatedAt: GEN, trips: [], strays }
    const { atlas } = upsertAtlasTrip(stored, 'test-trip-1', tripEntry(), GEN_LATER)
    expect(atlas.strays).toEqual(strays)
  })

  it('salvages valid entries from a corrupt or foreign object', () => {
    const survivor = tripEntry({ id: 'test-survivor' })
    const corrupt = { schema: 'atlas.v1', generatedAt: GEN, trips: [survivor, { junk: 1 }], strays: 'nope' }
    const { atlas, changed } = upsertAtlasTrip(corrupt, 'test-trip-1', tripEntry(), GEN_LATER)
    expect(changed).toBe(true)
    expect(atlas.trips.map((t) => t.id).sort()).toEqual(['test-survivor', 'test-trip-1'])
    expect(atlas.strays).toEqual([])
    expect(parseAtlas('garbage').trips).toEqual([])
  })
})

describe('replaceAtlasStrays', () => {
  it('rewrites the strays half without touching trips', () => {
    const base = upsertAtlasTrip(null, 'test-trip-1', tripEntry(), GEN).atlas
    const { atlas, changed } = replaceAtlasStrays(base, [stray()], GEN_LATER)
    expect(changed).toBe(true)
    expect(atlas.trips).toEqual([tripEntry()])
    expect(atlas.strays).toEqual([stray()])
    expect(atlas.generatedAt).toBe(GEN_LATER)
  })

  it('an empty strays set is valid — never a throw, never a phantom write', () => {
    const base = replaceAtlasStrays(null, [], GEN)
    expect(base.changed).toBe(true) // first materialization
    expect(base.atlas.strays).toEqual([])
    const again = replaceAtlasStrays(base.atlas, [], GEN_LATER)
    expect(again.changed).toBe(false)
    expect(again.atlas.generatedAt).toBe(GEN)
  })
})

// ---------------------------------------------------------------------------
// publishTrip wiring — the shared core maintains atlas/data.json right beside
// trips/index.json, so BOTH cadences keep the homepage current.
// ---------------------------------------------------------------------------

const snapshot = (over: Partial<TripSnapshot> = {}): TripSnapshot => ({
  tripId: 'test-trip-1',
  name: 'SF · Jul 2026',
  startedAt: at(0),
  endedAt: null,
  summary: null,
  status: 'live',
  tzOffsetMin: -420,
  track: [
    { id: 'f1', type: 'location', lat: 37.7833, lon: -122.4021, t: Date.parse(at(5)), seq: null },
    { id: 'f2', type: 'location', lat: 37.785, lon: -122.4, t: Date.parse(at(60)), seq: null },
  ],
  trackMeters: 264,
  stays: [],
  events: [
    { id: 'e1', type: 'note', t: at(10), seq: null, text: 'hello', lat: null, lon: null, s3Key: null, replyTo: null },
  ],
  others: [],
  totalEvents: 3,
  ...over,
})

const portsFor = (
  writer: PublishPorts['writer'],
  snap: TripSnapshot,
  over: Partial<PublishPorts> = {},
): PublishPorts => ({
  source: { load: async () => snap },
  loadZones: async () => [],
  assets: { publishPhoto: async () => null },
  writer,
  ...over,
})

describe('publishTrip maintains atlas/data.json (PRD §9.7)', () => {
  it('upserts the trip half beside trips/index.json with the 30 s cache class', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))

    const put = writer.puts.find((p) => p.key === ATLAS_KEY)
    expect(put).toBeDefined()
    expect(put!.cacheControl).toBe(ATLAS_CACHE)
    const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
    expect(atlas.trips.map((t) => t.id)).toEqual(['test-trip-1'])
    expect(atlas.trips[0]!.route).toEqual([
      [-122.4021, 37.7833],
      [-122.4, 37.785],
    ])
    expect(atlas.strays).toEqual([])
  })

  it('re-publishing an unchanged trip rewrites nothing (duplicate-delivery safe)', async () => {
    const writer = memoryWebWriter()
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    await publishTrip('test-trip-1', portsFor(writer, snapshot()))
    expect(writer.puts.filter((p) => p.key === ATLAS_KEY)).toHaveLength(1)
  })

  it.each(['hidden', 'held'] as const)(
    'a %s trip is excluded — and removed if it was already listed',
    async (reason) => {
      const writer = memoryWebWriter()
      await publishTrip('test-trip-1', portsFor(writer, snapshot()))
      await publishTrip(
        'test-trip-1',
        portsFor(writer, snapshot(), { withheldReason: async () => reason }),
      )
      const atlas = atlasSchema.parse(writer.files.get(ATLAS_KEY))
      expect(atlas.trips).toEqual([])
    },
  )

  it('a failing visibility read fails the publish — never silently visible', async () => {
    // Fail CLOSED: a throttled/denied ledger read must fail the attempt (the
    // ESM/CLI retries), not re-add an owner-hidden trip to the public atlas.
    const writer = memoryWebWriter()
    await expect(
      publishTrip(
        'test-trip-1',
        portsFor(writer, snapshot(), {
          withheldReason: async () => {
            throw new Error('ledger read throttled')
          },
        }),
      ),
    ).rejects.toThrow('ledger read throttled')
    expect(writer.files.get(ATLAS_KEY)).toBeUndefined()
  })

  it('never exposes device metadata or zone-interior coordinates', async () => {
    const writer = memoryWebWriter()
    const zone = {
      id: 'f2b7c1e2-0000-4000-8000-000000000001',
      name: 'hotel',
      center: { lat: 37.785, lon: -122.4 },
      radiusM: 150,
      kind: 'lodging' as const,
    }
    await publishTrip(
      'test-trip-1',
      portsFor(memoryWebWriter(), snapshot(), {}), // warm-up unrelated writer
    )
    await publishTrip('test-trip-1', {
      ...portsFor(writer, snapshot()),
      loadZones: async () => [zone],
    })
    const raw = JSON.stringify(writer.files.get(ATLAS_KEY))
    expect(raw).not.toContain('37.785')
    expect(raw).not.toContain('device')
  })
})
