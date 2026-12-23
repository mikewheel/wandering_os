import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { haversineMeters, isHeld } from '@wos/shared'
import { writeEnvelope } from '../src/writer.js'
import { startHarness, makeEnvelope, eid, dockerUp, type Harness } from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined

describe.skipIf(!dockerUp && !external)('graph-writer vs a real Cypher engine (PRD §6)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await startHarness()
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('fast path: a live trip builds both spines with no graph reads', async () => {
    const ports = h.makePorts()
    const trip = 'test-fast-1'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 3, 18, min)).toISOString()

    await writeEnvelope(
      makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: trip, text: 'SF · Jun 2026', createdAt: at(0) }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(2), type: 'location_stream', tripId: trip, createdAt: at(1),
        meta: { lat: 37.7839, lon: -122.401, hAcc: 5 },
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(3), type: 'photo', tripId: trip, createdAt: at(2),
        text: 'coffee line', meta: { width: 100, height: 100 },
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(4), type: 'location_stream', tripId: trip, createdAt: at(3),
        meta: { lat: 37.7845, lon: -122.4025, hAcc: 4 },
      }),
      ports,
    )

    const [trips] = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip}) RETURN t.name AS name, t.status AS status`,
      { trip },
    )
    expect(trips).toMatchObject({ name: 'SF · Jun 2026', status: 'live' })

    const next = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip})-[:INCLUDES]->(a)-[r:NEXT]->(b)
       WITH a, b, r ORDER BY a.t
       RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec`,
      { trip },
    )
    expect(next.map((r) => [r.a, r.b])).toEqual([
      [eid(1), eid(2)],
      [eid(2), eid(3)],
      [eid(3), eid(4)],
    ])
    expect(next.every((r) => (r.dtSec as number) === 60)).toBe(true)

    const track = await h.graph.read(
      `MATCH (a:Geo)-[r:TRACK]->(b:Geo) WHERE a.eventId IN [$e2,$e4] OR b.eventId IN [$e2,$e4]
       RETURN a.eventId AS a, b.eventId AS b, r.meters AS meters`,
      { e2: eid(2), e4: eid(4) },
    )
    expect(track).toHaveLength(1)
    expect(track[0]).toMatchObject({ a: eid(2), b: eid(4) })
    const expectedMeters = haversineMeters(37.7839, -122.401, 37.7845, -122.4025)
    expect(Math.abs((track[0]!.meters as number) - expectedMeters)).toBeLessThan(0.001)

    // the photo anchors to its temporally nearest fix (60 s to either; tie → earlier)
    const at_ = await h.graph.read(
      `MATCH (p:Event {eventId:$photo})-[at:AT]->(g) RETURN g.eventId AS g, at.dtSec AS dtSec`,
      { photo: eid(3) },
    )
    expect(at_).toHaveLength(1)
    expect(at_[0]).toMatchObject({ g: eid(2), dtSec: 60 })

    const [first] = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip})-[:FIRST]->(e) RETURN e.eventId AS id`,
      { trip },
    )
    expect(first).toMatchObject({ id: eid(1) })

    const [labels] = await h.graph.read(
      `MATCH (e:Event {eventId:$id}) RETURN labels(e) AS labels`,
      { id: eid(2) },
    )
    expect((labels!.labels as string[]).sort()).toEqual(['Event', 'Geo', 'Location'])
  })

  it('duplicate delivery is a no-op (at-least-once cashed)', async () => {
    const ports = h.makePorts()
    const trip = 'test-dup-1'
    const env = makeEnvelope({ eventId: eid(10), tripId: trip, text: 'once', createdAt: '2026-06-03T18:00:00.000Z' })
    expect(await writeEnvelope(env, ports)).toBe('graphed')
    expect(await writeEnvelope(env, ports)).toBe('duplicate')
    const [count] = await h.graph.read(
      `MATCH (e:Event {eventId:$id}) RETURN count(e) AS n`,
      { id: eid(10) },
    )
    expect(count).toMatchObject({ n: 1 })
  })

  it('redelivery after a crash before markGraphed never self-loops the spine', async () => {
    // The hazard: tripState pointers were persisted (lastEventId = this event)
    // but graphedAt never landed — e.g. a crash, or a stale read. Reprocessing
    // must not wire (e)-[:NEXT]->(e) / (e)-[:TRACK]->(e).
    const ports = h.makePorts()
    const trip = 'test-redeliver-1'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 3, 15, min)).toISOString()
    const first = makeEnvelope({
      eventId: eid(50), type: 'location_stream', tripId: trip, createdAt: at(0),
      meta: { lat: 37.7, lon: -122.4 },
    })
    const second = makeEnvelope({
      eventId: eid(51), type: 'location_stream', tripId: trip, createdAt: at(1),
      meta: { lat: 37.701, lon: -122.401 },
    })
    await writeEnvelope(first, ports)
    await writeEnvelope(second, ports)
    // simulate the crash window: pointers persisted, graphed marker lost
    ports.ledger.graphed.delete(eid(51))
    expect(await writeEnvelope(second, ports)).toBe('graphed')

    const loops = await h.graph.read(
      `MATCH (e:Event)-[r:NEXT|TRACK]->(e) WHERE e.eventId IN [$a, $b] RETURN count(r) AS n`,
      { a: eid(50), b: eid(51) },
    )
    expect(loops[0]).toMatchObject({ n: 0 })
    const chain = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip})-[:INCLUDES]->(:Event)-[r:NEXT]->(:Event) RETURN count(r) AS n`,
      { trip },
    )
    expect(chain[0]).toMatchObject({ n: 1 })
  })

  it('produces the bot job BEFORE the graphed marker (crash-safe ordering)', async () => {
    const ports = h.makePorts()
    const order: string[] = []
    const failingPorts = {
      ...ports,
      ledger: {
        ...ports.ledger,
        markGraphed: async (id: string) => {
          order.push('markGraphed')
          await ports.ledger.markGraphed(id)
        },
      },
      produceBotJob: async () => {
        order.push('produceBotJob')
      },
    }
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(60), tripId: 'test-botorder-1', text: '@bot hello?',
        createdAt: '2026-06-03T16:00:00.000Z',
      }),
      failingPorts,
    )
    expect(order).toEqual(['produceBotJob', 'markGraphed'])
  })

  it('stays only touch the atomic counter, never the pointer state', async () => {
    const ports = h.makePorts()
    const trip = 'test-staycount-1'
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(70), type: 'location_stream', tripId: trip,
        createdAt: '2026-06-03T17:00:00.000Z', meta: { lat: 37.7, lon: -122.4 },
      }),
      ports,
    )
    const before = await ports.ledger.getTripState(trip)
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(71), type: 'stay', tripId: trip,
        createdAt: '2026-06-03T17:30:00.000Z',
        meta: { lat: 37.7, lon: -122.4, durationMin: 20 },
      }),
      ports,
    )
    const after = await ports.ledger.getTripState(trip)
    expect(after?.lastEventId).toBe(before?.lastEventId)
    expect(after?.lastGeoEventId).toBe(before?.lastGeoEventId)
    expect(ports.ledger.counts.get(`${trip}/Stay`)).toBe(1)
  })

  it('a stay dropped behind a deleted fix reaches neither the counter nor the pointer state', async () => {
    const ports = h.makePorts()
    const trip = 'test-staycount-2'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 3, 17, min)).toISOString()
    const fix = (n: number, min: number) =>
      makeEnvelope({
        eventId: eid(n), type: 'location_stream', tripId: trip,
        createdAt: at(min), meta: { lat: 37.7, lon: -122.4 },
      })
    const stay = (n: number, startMin: number, endMin: number) =>
      makeEnvelope({
        eventId: eid(n), type: 'stay', tripId: trip, tzOffsetMin: null, createdAt: at(startMin),
        meta: { lat: 37.7, lon: -122.4, start: at(startMin), end: at(endMin), durationMin: endMin - startMin },
      })
    await writeEnvelope(fix(72, 0), ports)
    await writeEnvelope(fix(73, 10), ports)
    await writeEnvelope(stay(74, 60, 80), ports)
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(75), type: 'event_delete', tripId: trip,
        createdAt: at(300), meta: { targetEventId: eid(73) },
      }),
      ports,
    )
    const before = await ports.ledger.getTripState(trip)
    const counted: [string, number | undefined][] = []
    const watching = {
      ...ports,
      ledger: {
        ...ports.ledger,
        incrementTripCount: async (tripId: string, label: string, by?: number) => {
          counted.push([label, by])
          await ports.ledger.incrementTripCount(tripId, label, by)
        },
      },
    }

    expect(await writeEnvelope(stay(76, 0, 20), watching)).toBe('ignored')

    expect(counted).toEqual([])
    expect(ports.ledger.counts.get(`${trip}/Stay`)).toBe(1)
    expect(await ports.ledger.getTripState(trip)).toEqual(before)
    const stays = await h.graph.read(
      `MATCH (:Trip {tripId:$trip})-[:INCLUDES]->(s:Stay) RETURN s.eventId AS id`,
      { trip },
    )
    expect(stays).toEqual([{ id: eid(74) }])
    // the next stay, clear of the deleted fix, is counted as before
    expect(await writeEnvelope(stay(77, 100, 120), watching)).toBe('graphed')
    expect(counted).toEqual([['Stay', undefined]])
    expect(ports.ledger.counts.get(`${trip}/Stay`)).toBe(2)
  })

  it('type specials: summary, end, bot_reply REPLIES_TO, stay off the chains', async () => {
    const ports = h.makePorts()
    const trip = 'test-specials-1'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 4, 12, min)).toISOString()

    await writeEnvelope(
      makeEnvelope({
        eventId: eid(20), type: 'photo', tripId: trip, createdAt: at(0),
        text: '@bot what is this?', meta: { lat: 37.78, lon: -122.4 },
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(21), type: 'bot_reply', tripId: trip, createdAt: at(1),
        text: 'A very fine wall.', meta: { replyTo: eid(20) },
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(22), type: 'stay', tripId: trip, createdAt: at(2),
        meta: { lat: 37.781, lon: -122.401, durationMin: 25 },
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({ eventId: eid(23), type: 'trip_summary', tripId: trip, createdAt: at(3), text: 'short walk' }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({ eventId: eid(24), type: 'trip_end', tripId: trip, createdAt: at(4) }),
      ports,
    )

    // @bot fired for the photo, never for the reply
    expect(ports.botJobs.map((j) => j.eventId)).toEqual([eid(20)])

    const [reply] = await h.graph.read(
      `MATCH (r:Reply {eventId:$id})-[:REPLIES_TO]->(q) RETURN q.eventId AS q`,
      { id: eid(21) },
    )
    expect(reply).toMatchObject({ q: eid(20) })

    const [stay] = await h.graph.read(
      `MATCH (s:Stay {eventId:$id}) RETURN labels(s) AS labels`,
      { id: eid(22) },
    )
    expect((stay!.labels as string[]).sort()).toEqual(['Derived', 'Event', 'Geo', 'Stay'])
    const stayChains = await h.graph.read(
      `MATCH (s:Stay {eventId:$id})-[r:NEXT|TRACK]-() RETURN count(r) AS n`,
      { id: eid(22) },
    )
    expect(stayChains[0]).toMatchObject({ n: 0 })

    const [tripRow] = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip}) RETURN t.summary AS summary, t.status AS status, t.endedAt AS endedAt`,
      { trip },
    )
    expect(tripRow).toMatchObject({ summary: 'short walk', status: 'archived' })
    expect(tripRow!.endedAt).toBeTruthy()
  })

  it('Day bucketing: a late-evening PDT event lands on the local Day (acceptance §6.5)', async () => {
    const ports = h.makePorts()
    const trip = 'test-days-1'
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(30), tripId: trip, createdAt: '2026-06-04T05:30:00.000Z', tzOffsetMin: -420, text: 'late night',
      }),
      ports,
    )
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(31), tripId: trip, createdAt: '2026-06-04T17:30:00.000Z', tzOffsetMin: -420, text: 'next morning',
      }),
      ports,
    )
    const days = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip})-[:COVERS]->(d:Day) RETURN d.date AS date ORDER BY d.date`,
      { trip },
    )
    expect(days.map((d) => d.date)).toEqual(['2026-06-03', '2026-06-04'])

    const dayNext = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip})-[:COVERS]->(a:Day)-[:NEXT]->(b:Day)
       RETURN a.date AS a, b.date AS b`,
      { trip },
    )
    expect(dayNext).toEqual([{ a: '2026-06-03', b: '2026-06-04' }])

    const [on] = await h.graph.read(
      `MATCH (e:Event {eventId:$id})-[:ON]->(d:Day) RETURN d.date AS date`,
      { id: eid(30) },
    )
    expect(on).toMatchObject({ date: '2026-06-03' })
  })

  it('untripped events become standalone nodes', async () => {
    const ports = h.makePorts()
    await writeEnvelope(
      makeEnvelope({ eventId: eid(40), text: 'no trip', createdAt: '2026-06-05T10:00:00.000Z' }),
      ports,
    )
    const [row] = await h.graph.read(
      `MATCH (e:Event {eventId:$id}) OPTIONAL MATCH (e)-[r]-() RETURN e.text AS text, count(r) AS rels`,
      { id: eid(40) },
    )
    expect(row).toMatchObject({ text: 'no trip', rels: 0 })
  })

  it('never writes back trip fields another writer owns', async () => {
    const ports = h.makePorts()
    const trip = 'test-owned-fields'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 3, 18, min)).toISOString()
    await writeEnvelope(
      makeEnvelope({ eventId: eid(9100), type: 'trip_start', tripId: trip, text: 'Old', createdAt: at(0) }),
      ports,
    )
    const changes: object[] = []
    const ledger = {
      ...ports.ledger,
      getTripState: async (id: string) => {
        const state = await ports.ledger.getTripState(id)
        return { ...state!, visibility: 'hidden', name: 'Old' }
      },
      updateTripState: async (state: { tripId: string }) => {
        changes.push(state)
      },
    }
    await writeEnvelope(
      makeEnvelope({ eventId: eid(9101), type: 'note', tripId: trip, createdAt: at(1) }),
      { ...ports, ledger },
    )
    expect(changes).toHaveLength(1)
    expect(Object.keys(changes[0]!).sort()).toEqual(
      ['lastEventId', 'lastEventSeq', 'lastEventT', 'tripId'],
    )
  })

  it('a replayed trip_start with publishWhileLive false holds the trip; trip_end ends the hold', async () => {
    const ports = h.makePorts()
    const trip = 'test-held-replay'
    const at = (min: number) => new Date(Date.UTC(2026, 5, 6, 9, min)).toISOString()
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(9120), type: 'trip_start', tripId: trip, text: 'Coast', createdAt: at(0),
        meta: { publishWhileLive: false },
      }),
      ports,
    )
    await writeEnvelope(makeEnvelope({ eventId: eid(9121), tripId: trip, createdAt: at(1) }), ports)
    const held = await ports.ledger.getTripState(trip)
    expect(held).toMatchObject({ startedAt: at(0), publishWhileLive: false })
    expect(isHeld(held!)).toBe(true)

    await writeEnvelope(
      makeEnvelope({ eventId: eid(9122), type: 'trip_end', tripId: trip, createdAt: at(2) }),
      ports,
    )
    const ended = await ports.ledger.getTripState(trip)
    expect(ended).toMatchObject({ publishWhileLive: false, endedAt: at(2), status: 'archived' })
    expect(isHeld(ended!)).toBe(false)

    // the flag stays out of the graph, whose node properties come from an allowlist
    const [row] = await h.graph.read(
      `MATCH (t:Trip {tripId:$trip}) MATCH (s:Event {eventId:$id})
       RETURN t.publishWhileLive AS onTrip, s.publishWhileLive AS onEvent`,
      { trip, id: eid(9120) },
    )
    expect(row).toEqual({ onTrip: null, onEvent: null })
  })

  it('an imported trip is archived from the start', async () => {
    const ports = h.makePorts()
    const trip = 'test-imported-status'
    await writeEnvelope(
      makeEnvelope({
        eventId: eid(9110), type: 'trip_start', tripId: trip, text: 'Old trip', meta: { importedAt: '2026-07-01T00:00:00.000Z' },
      }),
      ports,
    )
    const [row] = await h.graph.read(`MATCH (t:Trip {tripId:$trip}) RETURN t.status AS status`, { trip })
    expect(row).toEqual({ status: 'archived' })
    expect((await ports.ledger.getTripState(trip))?.status).toBe('archived')
  })
})
