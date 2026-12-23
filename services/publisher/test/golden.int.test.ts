import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { geoOf, haversineMeters, type Envelope } from '@wos/shared'
import { writeEnvelope } from '../../graph-writer/src/writer.js'
import { startHarness, dockerUp, type Harness } from '../../graph-writer/test/harness.js'
import type { AssetStore } from '../src/assets.js'
import { createComparingStraySource, createComparingTripSource } from '../src/compare.js'
import {
  buildSnapshotFromEnvelopes,
  createGraphStraySource,
  createGraphTripSource,
  strayEventsFromEnvelopes,
  type TripSource,
} from '../src/source.js'
import { dataJsonSchema, liveJsonSchema } from '../src/schema.js'
import { publishTrip, dataKeyFor, liveKeyFor } from '../src/core.js'
import { reviseSnapshot, reviseStrays } from '../src/revisions.js'
import { at, eid, makeEnvelope, memoryWebWriter } from './helpers.js'
import { comparable, ledgerOf, randomTrip, type RandomTrip } from './randomTrips.js'

const external = process.env.WOS_GRAPH_URI !== undefined
const TRIP = 'test-wb6-golden'
const STAYS_TRIP = 'test-wb6-golden-stays'
const MOVED_TRIP = 'test-wb6-golden-moved'
const CAPTURED_TRIP = 'test-wb6-golden-captured'
const REPLIES_TRIP = 'test-wb6-golden-replies'
const PLACES_TRIP = 'test-wb6-golden-places'
const ANCHORS_TRIP = 'test-wb6-golden-anchors'
const SUMMARIES_TRIP = 'test-wb6-golden-summaries'
const MOMENT_TRIP = 'test-wb6-golden-moment'

const fixes = [
  { lat: 37.7833, lon: -122.4021 },
  { lat: 37.785, lon: -122.4 },
  { lat: 37.7862, lon: -122.3985 },
  { lat: 37.7887, lon: -122.3947 },
  { lat: 37.7913, lon: -122.3908 },
]

/**
 * data.json golden (PRD §15): seed a real graph through the graph-writer's own
 * writeEnvelope (so the publisher reads exactly what production writes), then
 * publish and validate against the §9.2 contract schema — the same schema the
 * committed web fixtures validate against, so publisher and viewer can't drift.
 */
describe.skipIf(!dockerUp && !external)('publisher golden vs a seeded graph (PRD §9.2)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await startHarness()
    const ports = h.makePorts()
    const seed = [
      makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Golden · Jun 2026', createdAt: at(0) }),
      ...fixes.map((fix, i) =>
        makeEnvelope({
          eventId: eid(2 + i), type: 'location_stream', tripId: TRIP,
          createdAt: at(60 * (i + 1)), meta: { ...fix, hAcc: 5 },
        }),
      ),
      // photo without coords, 24 s past the 120 s fix → AT-anchors to it
      makeEnvelope({
        eventId: eid(7), type: 'photo', tripId: TRIP, createdAt: at(144),
        text: 'badge line', meta: { s3Key: `assets/${eid(7)}/attachment.jpg`, mime: 'image/jpeg' },
      }),
      // a note carrying its own coords is a :Geo — it joins the TRACK
      makeEnvelope({
        eventId: eid(8), type: 'note', tripId: TRIP, createdAt: at(600),
        text: 'own coords', meta: { lat: 37.7925, lon: -122.3905 },
      }),
      makeEnvelope({ eventId: eid(9), type: 'note', tripId: TRIP, text: '@bot what is this?', createdAt: at(360) }),
      makeEnvelope({ eventId: eid(10), type: 'bot_reply', tripId: TRIP, text: 'The Ferry Building.', createdAt: at(420), meta: { replyTo: eid(9) } }),
      makeEnvelope({ eventId: eid(11), type: 'stay', tripId: TRIP, createdAt: at(180), meta: { lat: 37.785, lon: -122.4, durationMin: 20 } }),
      // a voice note: the caption in text, the app's transcript in meta
      makeEnvelope({
        eventId: eid(14), type: 'audio', tripId: TRIP, createdAt: at(480), text: 'Sound of rain',
        meta: { s3Key: `assets/${eid(14)}/attachment.m4a`, mime: 'audio/mp4', transcript: 'rain on the tent' },
      }),
      // a video: the caption in text, the file and its cover art from the store
      makeEnvelope({
        eventId: eid(15), type: 'video', tripId: TRIP, createdAt: at(540), text: 'Ferry leaving',
        meta: { s3Key: `assets/${eid(15)}/attachment.mp4`, mime: 'video/mp4' },
      }),
      makeEnvelope({ eventId: eid(12), type: 'trip_summary', tripId: TRIP, text: 'One golden loop.', createdAt: at(660) }),
      makeEnvelope({ eventId: eid(13), type: 'trip_end', tripId: TRIP, createdAt: at(720) }),
    ]
    for (const envelope of seed) {
      await writeEnvelope(envelope, ports)
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  const assets: AssetStore = {
    async publishPhoto(_tripId, eventId) {
      return { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1600, h: 1067 }
    },
    async publishMedia(_tripId, eventId, _s3Key, kind) {
      if (kind === 'audio') {
        return { media: { kind, src: `assets/${eventId}.m4a`, durationSec: 10.7 }, poster: null }
      }
      return {
        media: { kind, src: `assets/${eventId}.mp4`, durationSec: 3, w: 320, h: 240 },
        poster: { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 320, h: 240 },
      }
    },
  }

  it('publishes a schema-valid data.json + live.json with graph-derived values', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, {
      source: createGraphTripSource(h.graph),
      loadZones: async () => [],
      assets,
      writer,
    })

    const data = dataJsonSchema.parse(writer.files.get(dataKeyFor(TRIP)))
    const live = liveJsonSchema.parse(writer.files.get(liveKeyFor(TRIP)))

    expect(data.trip).toMatchObject({
      id: TRIP,
      name: 'Golden · Jun 2026',
      startedAt: at(0),
      endedAt: at(720),
      tzOffsetMin: -420,
      summary: 'One golden loop.',
      status: 'archived',
    })

    // route = TRACK Geos in order: 5 fixes + the geo note; the stay is off the track
    const expectedTrack = [...fixes, { lat: 37.7925, lon: -122.3905 }]
    expect(data.route.coordinates).toEqual(expectedTrack.map((f) => [f.lon, f.lat]))

    // stats.km comes from the TRACK meters sum the writer computed edge by edge
    let meters = 0
    for (let i = 1; i < expectedTrack.length; i += 1) {
      meters += haversineMeters(
        expectedTrack[i - 1]!.lat, expectedTrack[i - 1]!.lon,
        expectedTrack[i]!.lat, expectedTrack[i]!.lon,
      )
    }
    expect(data.trip.stats.km).toBe(Math.round(meters / 100) / 10)
    expect(data.trip.stats.days).toBe(1)
    expect(data.trip.stats.events).toBe(15) // every INCLUDES event, raw ticks included

    // content events in t order — raw Geo ticks, sensor, stay excluded (§9.2)
    expect(data.events.map((e) => e.id)).toEqual(
      [eid(1), eid(7), eid(9), eid(10), eid(14), eid(15), eid(8), eid(12), eid(13)],
    )
    const byId = new Map(data.events.map((e) => [e.id, e]))
    // the photo inherited its coords from the AT-anchored 120 s fix, and says so
    expect(byId.get(eid(7))).toMatchObject({ coords: [fixes[1]!.lon, fixes[1]!.lat], coordsFrom: 'route' })
    expect(byId.get(eid(7))?.asset).toMatchObject({ src: `assets/${eid(7)}.jpg`, w: 1600, h: 1067 })
    expect(byId.get(eid(10))?.replyTo).toBe(eid(9))
    expect(byId.get(eid(8))?.coords).toEqual([-122.3905, 37.7925])
    expect(byId.get(eid(8))).not.toHaveProperty('coordsFrom')
    // the voice note's transcript comes from its node; the file from the store
    expect(byId.get(eid(14))).toMatchObject({
      text: 'Sound of rain',
      transcript: 'rain on the tent',
      media: { kind: 'audio', src: `assets/${eid(14)}.m4a`, durationSec: 10.7 },
    })
    expect(byId.get(eid(9))).not.toHaveProperty('transcript')
    // the video is read from its :Video node, with its file and poster from the store
    expect(byId.get(eid(15))).toEqual({
      id: eid(15),
      type: 'video',
      t: at(540),
      text: 'Ferry leaving',
      coords: [-122.3905, 37.7925], // AT-anchored to the geo note 60 s later
      coordsFrom: 'route',
      asset: { src: `assets/${eid(15)}.jpg`, thumb: `assets/${eid(15)}.thumb.jpg`, w: 320, h: 240 },
      replyTo: null,
      media: { kind: 'video', src: `assets/${eid(15)}.mp4`, durationSec: 3, w: 320, h: 240 },
    })

    expect(data.stays).toEqual([
      { coords: [-122.4, 37.785], start: at(180), end: at(180 + 20 * 60), durationMin: 20 },
    ])

    expect(live).toEqual({
      status: 'archived',
      lastEventAt: at(720),
      headEventId: eid(13),
      stats: data.trip.stats,
    })
    expect(result.status).toBe('archived')

    // idempotent: re-publishing overwrites the same keys with the same bytes
    await publishTrip(TRIP, {
      source: createGraphTripSource(h.graph),
      loadZones: async () => [],
      assets,
      writer,
    })
    expect(writer.puts.filter((p) => p.key === dataKeyFor(TRIP))).toHaveLength(2)
    expect(writer.files.get(dataKeyFor(TRIP))).toEqual(data)
  })

  it('publishes moved events at their new time and place, as if captured there', async () => {
    const pier = { lat: 37.7955, lon: -122.3937 }
    const wharf = { lat: 37.8087, lon: -122.4098 }
    const clip = { s3Key: 'assets/clip/attachment.mp4', mime: 'video/mp4' }
    const trip = (
      tripId: string,
      base: number,
      photo: Partial<Envelope>,
      note: Partial<Envelope>,
      video: Partial<Envelope>,
    ) => [
      makeEnvelope({ eventId: eid(base), type: 'trip_start', tripId, text: 'Moves', createdAt: at(0) }),
      ...fixes.map((fix, i) =>
        makeEnvelope({ eventId: eid(base + 1 + i), type: 'location_stream', tripId, createdAt: at(60 * (i + 1)), meta: fix }),
      ),
      makeEnvelope({ eventId: eid(base + 6), type: 'photo', tripId, text: 'ferry', createdAt: at(100), meta: {}, ...photo }),
      makeEnvelope({ eventId: eid(base + 7), type: 'note', tripId, text: 'coffee', createdAt: at(130), ...note }),
      makeEnvelope({ eventId: eid(base + 8), type: 'video', tripId, text: 'sea lions', createdAt: at(200), meta: clip, ...video }),
      makeEnvelope({ eventId: eid(base + 9), type: 'trip_end', tripId, createdAt: at(400) }),
    ]
    const move = (n: number, target: number, meta: Envelope['meta']) =>
      makeEnvelope({
        eventId: eid(n), type: 'event_edit', tripId: MOVED_TRIP, text: null, createdAt: at(500),
        meta: { targetEventId: eid(target), ...meta },
      })
    const ports = h.makePorts()
    const moved = [
      move(79, 67, { newCreatedAt: at(30) }), // arrives before the note
      ...trip(MOVED_TRIP, 60, {}, {}, {}),
      move(78, 66, { newCreatedAt: at(250), place: pier }),
      move(77, 68, { newCreatedAt: at(350), place: wharf }),
    ]
    for (const envelope of moved) await writeEnvelope(envelope, ports)
    const captured = trip(
      CAPTURED_TRIP,
      90,
      { createdAt: at(250), meta: pier },
      { createdAt: at(30) },
      { createdAt: at(350), meta: { ...clip, ...wharf } },
    )
    for (const envelope of captured) await writeEnvelope(envelope, ports)

    const page = async (tripId: string) => {
      const writer = memoryWebWriter()
      await publishTrip(tripId, {
        source: createGraphTripSource(h.graph),
        loadZones: async () => [],
        assets,
        writer,
      })
      const { trip: meta, route, events } = dataJsonSchema.parse(writer.files.get(dataKeyFor(tripId)))
      return {
        stats: meta.stats,
        route,
        // the file names hold the event ids, which differ between the two trips
        events: events.map(({ type, t, text, coords, coordsFrom, asset, media }) => ({
          type, t, text, coords, coordsFrom, poster: asset !== null, file: media?.kind ?? null,
        })),
      }
    }
    const fromMoves = await page(MOVED_TRIP)
    expect(fromMoves).toEqual(await page(CAPTURED_TRIP))
    expect(fromMoves.events.map((event) => [event.text, event.t])).toEqual([
      ['Moves', at(0)],
      ['coffee', at(30)],
      ['ferry', at(250)],
      ['sea lions', at(350)],
      [null, at(400)],
    ])
    expect(fromMoves.route.coordinates).toContainEqual([pier.lon, pier.lat])
    // the moved video keeps its file and poster
    expect(fromMoves.events[3]).toMatchObject({ coords: [wharf.lon, wharf.lat], poster: true, file: 'video' })
    // a place set by an edit is the event's own; the others come from the route
    expect(fromMoves.events.map((event) => event.coordsFrom)).toEqual([
      'route', 'route', undefined, undefined, 'route',
    ])
  })

  it('marks the places it takes from the route as the archive source does, and no own place', async () => {
    const own = { lat: 37.7925, lon: -122.3905 }
    const pier = { lat: 37.7955, lon: -122.3937 }
    const setPlace = (n: number, target: number, place: { lat: number; lon: number } | null) =>
      makeEnvelope({
        eventId: eid(n), type: 'event_edit', tripId: PLACES_TRIP, text: null, createdAt: at(500),
        meta: { targetEventId: eid(target), place },
      })
    const seed = [
      makeEnvelope({ eventId: eid(110), type: 'trip_start', tripId: PLACES_TRIP, text: 'Places', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(111), type: 'location_stream', tripId: PLACES_TRIP, createdAt: at(60), meta: fixes[0]! }),
      makeEnvelope({ eventId: eid(112), type: 'note', tripId: PLACES_TRIP, text: 'borrows', createdAt: at(65) }),
      makeEnvelope({ eventId: eid(113), type: 'note', tripId: PLACES_TRIP, text: 'geotagged', createdAt: at(100), meta: own }),
      makeEnvelope({ eventId: eid(114), type: 'note', tripId: PLACES_TRIP, text: 'given a place', createdAt: at(200) }),
      makeEnvelope({ eventId: eid(115), type: 'note', tripId: PLACES_TRIP, text: 'place removed', createdAt: at(210), meta: own }),
      setPlace(116, 114, pier),
      setPlace(117, 115, null),
    ]
    const ports = h.makePorts()
    for (const envelope of seed) await writeEnvelope(envelope, ports)

    const graph = createGraphTripSource(h.graph)
    const archive: TripSource = { load: async (tripId) => buildSnapshotFromEnvelopes(tripId, seed) }
    const eventsFrom = async (source: TripSource) => {
      const writer = memoryWebWriter()
      await publishTrip(PLACES_TRIP, { source, loadZones: async () => [], assets, writer })
      return dataJsonSchema.parse(writer.files.get(dataKeyFor(PLACES_TRIP))).events
    }
    const fromGraph = await eventsFrom(graph)
    expect(fromGraph.map(({ text, coords, coordsFrom }) => [text, coords, coordsFrom])).toEqual([
      ['Places', [fixes[0]!.lon, fixes[0]!.lat], 'route'],
      ['borrows', [fixes[0]!.lon, fixes[0]!.lat], 'route'],
      ['geotagged', [own.lon, own.lat], undefined],
      ['given a place', [pier.lon, pier.lat], undefined],
      ['place removed', [pier.lon, pier.lat], 'route'], // from the note 10 s earlier, now a fix
    ])
    expect(await eventsFrom(archive)).toEqual(fromGraph)

    // Graph writes that overlap can leave an AT edge on an event with its own
    // coordinates. They decide: the place is its own, and a delete of the fix
    // leaves it where it is.
    await h.graph.transaction((run) =>
      run(
        `MATCH (e:Event {eventId:$note}) MATCH (g:Event {eventId:$fix})
         CREATE (e)-[:AT {dtSec: 40.0}]->(g)`,
        { note: eid(113), fix: eid(111) },
      ),
    )
    const { events } = await graph.load(PLACES_TRIP)
    expect(events.find((event) => event.id === eid(113))).toMatchObject({ ...own, anchorId: null })
    expect(await eventsFrom(graph)).toEqual(fromGraph)
  })

  it('publishes the exact end of a stay, which its rounded duration misses', async () => {
    const ports = h.makePorts()
    const seed = [
      makeEnvelope({ eventId: eid(41), type: 'trip_start', tripId: STAYS_TRIP, text: 'Stays', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(42), type: 'location_stream', tripId: STAYS_TRIP, createdAt: at(60), meta: fixes[0]! }),
      makeEnvelope({
        eventId: eid(43), type: 'stay', tripId: STAYS_TRIP, createdAt: at(60), tzOffsetMin: null,
        meta: { ...fixes[0]!, start: at(60), end: at(60 + 19 * 60 + 40), durationMin: 20 },
      }),
    ]
    for (const envelope of seed) await writeEnvelope(envelope, ports)
    const writer = memoryWebWriter()
    await publishTrip(STAYS_TRIP, {
      source: createGraphTripSource(h.graph),
      loadZones: async () => [],
      assets: { publishPhoto: async () => null },
      writer,
    })
    expect(dataJsonSchema.parse(writer.files.get(dataKeyFor(STAYS_TRIP))).stays).toEqual([
      { coords: [fixes[0]!.lon, fixes[0]!.lat], start: at(60), end: at(60 + 19 * 60 + 40), durationMin: 20 },
    ])
  })

  it('names the question of every reply it reads, with or without the REPLIES_TO edge', async () => {
    const ports = h.makePorts()
    const note = (n: number, tripId: string | null, sec: number) =>
      makeEnvelope({ eventId: eid(n), type: 'note', tripId, text: '@bot where am I?', createdAt: at(sec) })
    const reply = (n: number, tripId: string | null, sec: number, question: number) =>
      makeEnvelope({
        eventId: eid(n), type: 'bot_reply', tripId, text: `Answer ${n}.`, createdAt: at(sec),
        meta: { replyTo: eid(question) },
      })
    const seed = [
      // untripped: one reply after its question, one written first, as a replay can
      note(101, null, 20_000),
      reply(102, null, 20_060, 101),
      reply(104, null, 20_160, 103),
      note(103, null, 20_100),
      // a trip whose reply is stored without its question
      makeEnvelope({ eventId: eid(105), type: 'trip_start', tripId: REPLIES_TRIP, text: 'Replies', createdAt: at(0) }),
      reply(107, REPLIES_TRIP, 60, 106),
    ]
    for (const envelope of seed) expect(await writeEnvelope(envelope, ports)).toBe('graphed')

    const { strays } = await createGraphStraySource(h.graph).loadStrays()
    expect(
      strays.filter((row) => row.type === 'bot_reply' && [eid(102), eid(104)].includes(row.id)),
    ).toMatchObject([
      { id: eid(102), replyTo: eid(101) },
      { id: eid(104), replyTo: eid(103) },
    ])
    const trip = await createGraphTripSource(h.graph).load(REPLIES_TRIP)
    expect(trip.events.find((event) => event.id === eid(107))).toMatchObject({ replyTo: eid(106) })
  })

  it('gives an event once, with the nearer of two anchors, and a reply once with two edges to its question', async () => {
    const ports = h.makePorts()
    const question = (n: number, tripId: string | null, sec: number) =>
      makeEnvelope({ eventId: eid(n), type: 'note', tripId, text: '@bot where am I?', createdAt: at(sec) })
    const answer = (n: number, tripId: string | null, sec: number, asked: number) =>
      makeEnvelope({
        eventId: eid(n), type: 'bot_reply', tripId, text: 'By the pier.', createdAt: at(sec),
        meta: { replyTo: eid(asked) },
      })
    const seed = [
      makeEnvelope({ eventId: eid(120), type: 'trip_start', tripId: ANCHORS_TRIP, text: 'Anchors', createdAt: at(0) }),
      makeEnvelope({ eventId: eid(121), type: 'location_stream', tripId: ANCHORS_TRIP, createdAt: at(60), meta: fixes[0]! }),
      question(122, ANCHORS_TRIP, 100),
      answer(123, ANCHORS_TRIP, 130, 122),
      makeEnvelope({ eventId: eid(124), type: 'location_stream', tripId: ANCHORS_TRIP, createdAt: at(300), meta: fixes[1]! }),
      question(125, null, 30_000),
      answer(126, null, 30_060, 125),
    ]
    for (const envelope of seed) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    // What graph writes that overlapped can leave behind.
    await h.graph.transaction(async (run) => {
      await run(
        `MATCH (e:Event {eventId:$note}) MATCH (g:Event {eventId:$fix}) CREATE (e)-[:AT {dtSec: 200.0}]->(g)`,
        { note: eid(122), fix: eid(124) },
      )
      for (const [reply, asked] of [[123, 122], [126, 125]] as const) {
        await run(
          `MATCH (r:Event {eventId:$reply}) MATCH (q:Event {eventId:$question}) CREATE (r)-[:REPLIES_TO]->(q)`,
          { reply: eid(reply), question: eid(asked) },
        )
      }
    })

    const { events } = await createGraphTripSource(h.graph).load(ANCHORS_TRIP)
    expect(events.map((event) => event.id)).toEqual([eid(120), eid(122), eid(123)])
    expect(events[1]).toMatchObject({ ...fixes[0]!, anchorId: eid(121) })
    expect(events[2]).toMatchObject({ replyTo: eid(122) })
    const { strays } = await createGraphStraySource(h.graph).loadStrays()
    expect(strays.filter((row) => row.id === eid(126))).toMatchObject([{ replyTo: eid(125) }])
  })

  it('takes the newest of two summaries, also when the older one was written last', async () => {
    const summary = (n: number, text: string, sec: number) =>
      makeEnvelope({ eventId: eid(n), type: 'trip_summary', tripId: SUMMARIES_TRIP, text, createdAt: at(sec) })
    const seed = [
      makeEnvelope({ eventId: eid(131), type: 'trip_start', tripId: SUMMARIES_TRIP, text: 'Summaries', createdAt: at(0) }),
      summary(132, 'the newer', 200),
      summary(133, 'the older', 100),
    ]
    const ports = h.makePorts()
    for (const envelope of seed) await writeEnvelope(envelope, ports)
    expect((await createGraphTripSource(h.graph).load(SUMMARIES_TRIP)).summary).toBe('the newer')
    expect(buildSnapshotFromEnvelopes(SUMMARIES_TRIP, seed).summary).toBe('the newer')
  })

  it('gives an event without `seq` after the others of its moment, as the archive source does', async () => {
    const note = (n: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: eid(n), type: 'note', tripId: MOMENT_TRIP, text: `note ${n}`, createdAt: at(60), ...over })
    const seed = [
      makeEnvelope({ eventId: eid(141), type: 'trip_start', tripId: MOMENT_TRIP, text: 'Moment', createdAt: at(0) }),
      note(142, { seq: undefined }),
      note(143),
      note(144),
    ]
    const ports = h.makePorts()
    for (const envelope of seed) await writeEnvelope(envelope, ports)
    const order = [eid(141), eid(143), eid(144), eid(142)]
    const { events } = await createGraphTripSource(h.graph).load(MOMENT_TRIP)
    expect(events.map((event) => event.id)).toEqual(order)
    expect(buildSnapshotFromEnvelopes(MOMENT_TRIP, seed).events.map((event) => event.id)).toEqual(order)
  })

  describe('a graph that lacks some of the edits and deletes in the ledger', () => {
    /** What a source gives once the graph has the first few of the trip's revisions, and once it has all. */
    const readBehindAndAfter = async <T>({ events, revisions }: RandomTrip, read: () => Promise<T>) => {
      const ports = h.makePorts()
      const write = async (envelopes: Envelope[]) => {
        for (const env of envelopes) {
          // the row the API keeps of the event as captured
          ports.ledger.received.set(env.eventId, { createdAt: env.createdAt, located: geoOf(env) !== null })
          await writeEnvelope(env, ports)
        }
      }
      const applied = events.length % (revisions.length + 1)
      await write([...events, ...revisions.slice(0, applied)])
      const behind = await read()
      await write(revisions.slice(applied))
      return { behind, after: await read() }
    }

    it('gives the trip it gives once it has them, which is the trip of the archive', async () => {
      const source = createGraphTripSource(h.graph)
      for (let seed = 1; seed <= 16; seed += 1) {
        const tripId = `test-wb6-golden-random-${seed}`
        const trip = randomTrip(seed, { tripId, idBase: 10_000 + seed * 100 })
        const ledger = await ledgerOf(trip)
        const { behind, after } = await readBehindAndAfter(trip, () => source.load(tripId))
        const archived = buildSnapshotFromEnvelopes(tripId, [...trip.events, ...trip.revisions])
        const overlaid = reviseSnapshot(behind, ledger)
        for (const [snapshot, name] of [[overlaid, 'overlaid'], [after, 'after']] as const) {
          expect(comparable(snapshot), `${tripId} ${name}`).toEqual(comparable(archived))
          expect(snapshot.trackMeters, `${tripId} ${name}`).toBeCloseTo(archived.trackMeters, 6)
        }
        // an overlay of what the graph has changes nothing, its own length of the route included
        expect(reviseSnapshot(after, ledger), tripId).toEqual(after)
        // the comparison finds no event of the archive missing, and takes the graph's answer
        const archive: TripSource = { load: async () => ({ ...archived, staysIncomplete: true }) }
        const compared = createComparingTripSource(source, archive, async () => ledger)
        expect(await compared.load(tripId), tripId).toEqual(after)
      }
    })

    it('gives the strays it gives once it has them', async () => {
      const source = createGraphStraySource(h.graph)
      for (let seed = 1; seed <= 6; seed += 1) {
        const strays = randomTrip(seed, { tripId: null, idBase: 20_000 + seed * 100 })
        const ledger = await ledgerOf(strays)
        const own = new Set(strays.events.map((env) => env.eventId))
        const { behind, after } = await readBehindAndAfter(strays, async () =>
          (await source.loadStrays()).strays.filter(({ id }) => own.has(id)),
        )
        expect(reviseStrays(behind, ledger)).toEqual(after)
        const archived = strayEventsFromEnvelopes([...strays.events, ...strays.revisions])
        expect(after).toEqual(archived)
        // the graph has the strays of the other tests as well, which the comparison returns
        const compared = createComparingStraySource(
          source,
          { loadStrays: async () => ({ strays: archived }) },
          async () => ledger,
        )
        expect(await compared.loadStrays()).toEqual(await source.loadStrays())
      }
    })
  })
})
