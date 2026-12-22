import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { haversineMeters, newSeq, type Envelope } from '@wos/shared'
import { writeEnvelope, type TripState, type WriterPorts } from '../src/writer.js'
import {
  dockerUp,
  eid,
  makeEnvelope,
  seededRandom,
  shuffled,
  startHarness,
  type Harness,
} from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined
const BASE = Date.UTC(2026, 5, 7, 17, 0, 0)
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString()
const tOf = (env: Envelope): number => Date.parse(env.createdAt)

/** Everything the writer maintains for a trip, in a form two trips can be compared by. */
async function readTrip(h: Harness, tripId: string) {
  const q = (cypher: string) => h.graph.read(cypher, { tripId })
  const trip = `MATCH (t:Trip {tripId:$tripId})`
  return {
    events: await q(
      `${trip}-[:INCLUDES]->(e:Event) WITH e ORDER BY e.t, e.eventId
       RETURN e.eventId AS id, e.text AS text`,
    ),
    next: await q(
      `${trip}-[:INCLUDES]->(a:Event)-[r:NEXT]->(b:Event) WITH a, b, r ORDER BY a.t, b.t
       RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec`,
    ),
    track: await q(
      `${trip}-[:INCLUDES]->(a:Event)-[r:TRACK]->(b:Event) WITH a, b, r ORDER BY a.t, b.t
       RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec, r.meters AS meters`,
    ),
    anchors: await q(
      `${trip}-[:INCLUDES]->(e:Event)-[r:AT]->(g:Event) WITH e, g, r ORDER BY e.eventId
       RETURN e.eventId AS e, g.eventId AS g, r.dtSec AS dtSec`,
    ),
    first: await q(`${trip}-[:FIRST]->(e) RETURN e.eventId AS id`),
    days: await q(`${trip}-[:COVERS]->(d:Day) WITH d ORDER BY d.date RETURN d.date AS date`),
    dayChain: await q(
      `${trip}-[:COVERS]->(a:Day)-[:NEXT]->(b:Day) WITH a, b ORDER BY a.date
       RETURN a.date AS a, b.date AS b`,
    ),
    trip: await q(`${trip} RETURN t.name AS name, t.summary AS summary, t.status AS status`),
  }
}

describe.skipIf(!dockerUp && !external)('edits and deletes in the graph', () => {
  let h: Harness
  beforeAll(async () => {
    h = await startHarness()
  })
  afterAll(async () => {
    await h?.stop()
  })

  let receipt = 0
  const stamp = (env: Envelope): Envelope => ({
    ...env,
    seq: newSeq(1_780_000_000_000 + (receipt += 1) * 1000),
  })
  const edit = (n: number, tripId: string | null, target: string, text: string, minute = 500) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_edit',
      tripId,
      createdAt: at(minute),
      text,
      meta: { targetEventId: target },
    })
  const del = (n: number, tripId: string | null, target: string) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_delete',
      tripId,
      createdAt: at(510),
      meta: { targetEventId: target },
    })

  /** Three local days of fixes and notes; ids and trip differ per run so graphs never share nodes. */
  const scenario = (idBase: number, tripId: string) => {
    const id = (n: number) => eid(idBase + n)
    const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: id(n), type, tripId, createdAt: at(minute), text: null, ...over })
    const fix = (n: number, minute: number) =>
      event(n, 'location_stream', minute, {
        meta: { lat: 44.3 + n * 0.001, lon: -68.2 - n * 0.0007 },
      })
    const events = [
      event(0, 'trip_start', 0, { text: 'Maine' }),
      fix(1, 2),
      fix(2, 5),
      event(3, 'note', 6, { text: 'first note' }),
      fix(4, 9),
      event(5, 'photo', 10, { text: 'gull', meta: { lat: 44.31, lon: -68.21 } }),
      event(6, 'audio', 11, { text: 'waves' }),
      fix(7, 30),
      event(8, 'note', 24 * 60, { text: 'the only thing on day two' }),
      fix(9, 48 * 60),
      event(10, 'note', 48 * 60 + 5, { text: 'last note' }),
      event(11, 'trip_summary', 48 * 60 + 6, { text: 'A good trip' }),
    ]
    const deleted = [1, 4, 5, 8, 10].map(id)
    const revisions = [
      edit(idBase + 50, tripId, id(3), 'older edit', 500),
      edit(idBase + 51, tripId, id(3), 'first note, fixed', 501),
      edit(idBase + 52, tripId, id(0), 'Acadia', 502),
      edit(idBase + 53, tripId, id(11), 'A great trip', 503),
      edit(idBase + 54, tripId, id(6), '', 504), // clears the text
      ...deleted.map((target, i) => del(idBase + 60 + i, tripId, target)),
      edit(idBase + 70, tripId, id(5), 'edit after delete', 520),
      del(idBase + 71, tripId, id(0)), // not allowed: ignored
    ]
    const texts: Record<string, string | null> = {
      [id(0)]: 'Acadia',
      [id(3)]: 'first note, fixed',
      [id(11)]: 'A great trip',
      [id(6)]: null,
    }
    const expectedEvents = events
      .filter((env) => !deleted.includes(env.eventId))
      .map((env) => (env.eventId in texts ? { ...env, text: texts[env.eventId]! } : env))
    return { events, revisions, expectedEvents }
  }

  /** Rename ids so a trip can be compared with a reference trip written elsewhere. */
  const relative = (snapshot: unknown, idBase: number): unknown =>
    JSON.parse(
      JSON.stringify(snapshot).replace(/0197d2a6-0000-4000-8000-(\d{12})/g, (_, n: string) =>
        String(Number(n) - idBase),
      ),
    )

  const orders: [string, (s: ReturnType<typeof scenario>) => Envelope[]][] = [
    ['revisions last', (s) => [...s.events, ...s.revisions]],
    ['revisions first', (s) => [...s.revisions, ...s.events]],
    ...[7, 42, 1337].map(
      (seed) =>
        [
          `shuffled together, seed ${seed}`,
          (s: ReturnType<typeof scenario>) =>
            shuffled([...s.events, ...s.revisions], seededRandom(seed)),
        ] as [string, (s: ReturnType<typeof scenario>) => Envelope[]],
    ),
  ]

  it.each(orders)('%s: the graph equals one where the change was never needed', async (name, order) => {
    const slug = name.replace(/[^a-z0-9]+/gi, '-')
    const index = orders.findIndex(([n]) => n === name)
    const base = 200_000 + index * 1000

    const reference = scenario(base, `test-rev-ref-${slug}`)
    const refPorts = h.makePorts()
    for (const env of reference.expectedEvents) await writeEnvelope(stamp(env), refPorts)

    const actual = scenario(base + 500, `test-rev-${slug}`)
    const ports = h.makePorts()
    for (const env of order(actual)) await writeEnvelope(stamp(env), ports)

    // the next live event must attach to the surviving head
    const later = (n: number, tripId: string) =>
      makeEnvelope({
        eventId: eid(n),
        type: 'location',
        tripId,
        createdAt: at(49 * 60),
        meta: { lat: 44.4, lon: -68.3 },
      })
    await writeEnvelope(stamp(later(base + 90, `test-rev-ref-${slug}`)), refPorts)
    await writeEnvelope(stamp(later(base + 590, `test-rev-${slug}`)), ports)

    const want = relative(await readTrip(h, `test-rev-ref-${slug}`), base)
    const got = relative(await readTrip(h, `test-rev-${slug}`), base + 500)
    expect(got).toEqual(want)
  })

  it('duplicate delivery of an edit and a delete changes nothing', async () => {
    const tripId = 'test-rev-dup'
    const s = scenario(300_000, tripId)
    const ports = h.makePorts()
    for (const env of [...s.events, ...s.revisions]) await writeEnvelope(stamp(env), ports)
    const before = await readTrip(h, tripId)
    const counts = new Map(ports.ledger.counts)
    for (const env of [...s.events, ...s.revisions]) {
      expect(await writeEnvelope(env, ports)).toBe('duplicate')
    }
    // and after a crash that lost the graphed markers
    for (const env of s.revisions) ports.ledger.graphed.delete(env.eventId)
    for (const env of s.revisions) await writeEnvelope(env, ports)
    expect(await readTrip(h, tripId)).toEqual(before)
    expect(ports.ledger.counts).toEqual(counts)
  })

  it('a crash between the graph write and the pointer write is repaired on redelivery', async () => {
    const tripId = 'test-rev-crash'
    const s = scenario(301_000, tripId)
    const ports = h.makePorts()
    for (const env of s.events) await writeEnvelope(stamp(env), ports)
    const last = s.events.at(-2)! // the last note: the pointer moves when it goes
    const summary = s.events.at(-1)!
    const broken: WriterPorts = {
      ...ports,
      ledger: {
        ...ports.ledger,
        replaceRecomputed: async () => {
          throw new Error('crash')
        },
      },
    }
    const env = stamp(del(301_900, tripId, last.eventId))
    await expect(writeEnvelope(env, broken)).rejects.toThrow('crash')
    expect(await writeEnvelope(env, ports)).toBe('graphed')
    expect(await ports.ledger.getTripState(tripId)).toMatchObject({
      lastEventId: summary.eventId,
      lastGeoEventId: s.events[9]!.eventId,
      firstEventId: s.events[0]!.eventId,
    })
  })

  it('deleting the newest fix moves the track pointer back', async () => {
    const tripId = 'test-rev-head'
    const s = scenario(302_000, tripId)
    const ports = h.makePorts()
    for (const env of s.events) await writeEnvelope(stamp(env), ports)
    await writeEnvelope(stamp(del(302_900, tripId, s.events[9]!.eventId)), ports)
    const state = await ports.ledger.getTripState(tripId)
    expect(state?.lastGeoEventId).toBe(s.events[7]!.eventId)
    expect(state?.lastGeoEventT).toBe(tOf(s.events[7]!))
    const next = makeEnvelope({
      eventId: eid(302_901),
      type: 'location',
      tripId,
      createdAt: at(50 * 60),
      meta: { lat: 44.5, lon: -68.5 },
    })
    await writeEnvelope(stamp(next), ports)
    const [edge] = await h.graph.read(
      `MATCH (a:Event)-[r:TRACK]->(b:Event {eventId:$id}) RETURN a.eventId AS a, r.meters AS meters`,
      { id: next.eventId },
    )
    const from = s.events[7]!.meta as { lat: number; lon: number }
    expect(edge!.a).toBe(s.events[7]!.eventId)
    expect(edge!.meters).toBeCloseTo(haversineMeters(from.lat, from.lon, 44.5, -68.5), 3)
  })

  it('clears the pointers when nothing with a location is left', async () => {
    const tripId = 'test-rev-empty-track'
    const ports = h.makePorts()
    const only = makeEnvelope({
      eventId: eid(303_000),
      type: 'location',
      tripId,
      createdAt: at(1),
      meta: { lat: 44, lon: -68 },
    })
    await writeEnvelope(stamp(only), ports)
    await writeEnvelope(stamp(del(303_001, tripId, only.eventId)), ports)
    const state = await ports.ledger.getTripState(tripId)
    expect(state?.lastEventId).toBeUndefined()
    expect(state?.lastGeoEventId).toBeUndefined()
    expect(state?.firstEventId).toBeUndefined()
  })

  it('deleting a summary takes it off the trip and falls back to an earlier one', async () => {
    const tripId = 'test-rev-summary'
    const ports = h.makePorts()
    const summary = (n: number, text: string, minute: number) =>
      makeEnvelope({ eventId: eid(n), type: 'trip_summary', tripId, text, createdAt: at(minute) })
    await writeEnvelope(stamp(summary(303_100, 'first', 1)), ports)
    await writeEnvelope(stamp(summary(303_101, 'second', 2)), ports)
    const summaryNow = async () => [
      (await readTrip(h, tripId)).trip[0]!.summary,
      (await ports.ledger.getTripState(tripId))?.summary,
    ]
    expect(await summaryNow()).toEqual(['second', 'second'])
    await writeEnvelope(stamp(del(303_102, tripId, eid(303_101))), ports)
    expect(await summaryNow()).toEqual(['first', 'first'])
    await writeEnvelope(stamp(del(303_103, tripId, eid(303_100))), ports)
    expect(await summaryNow()).toEqual([null, undefined])
  })

  it('edits and deletes untripped events', async () => {
    const ports = h.makePorts()
    const note = (n: number) =>
      makeEnvelope({ eventId: eid(n), type: 'note', text: 'stray', createdAt: at(1) })
    await writeEnvelope(stamp(note(304_000)), ports)
    await writeEnvelope(stamp(note(304_001)), ports)
    await writeEnvelope(stamp(edit(304_002, null, eid(304_000), 'better')), ports)
    await writeEnvelope(stamp(del(304_003, null, eid(304_001))), ports)
    const rows = await h.graph.read(
      `MATCH (e:Event) WHERE e.eventId IN $ids RETURN e.eventId AS id, e.text AS text`,
      { ids: [eid(304_000), eid(304_001)] },
    )
    expect(rows).toEqual([{ id: eid(304_000), text: 'better' }])
  })

  // what `just replay --reset` does: clear the markers and positions, resend in receipt order
  it.each([
    ['kept', 306_000],
    ['lost', 307_000],
  ])('a replay gives the same trip when the graph was %s', async (graph, base) => {
    const tripId = `test-rev-replay-${graph}`
    const s = scenario(base, tripId)
    const ports = h.makePorts()
    const received = shuffled([...s.events, ...s.revisions], seededRandom(7)).map(stamp)
    for (const env of received) await writeEnvelope(env, ports)
    const before = await readTrip(h, tripId)
    const state = await ports.ledger.getTripState(tripId)
    const nonZero = () => [...ports.ledger.counts].filter(([, n]) => n !== 0).sort()
    const counts = nonZero()

    if (graph === 'lost') {
      await h.graph.transaction(async (run) => {
        await run(`MATCH (t:Trip {tripId:$tripId})-[:INCLUDES|COVERS]->(n) DETACH DELETE n`, { tripId })
        await run(`MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t`, { tripId })
      })
    }
    ports.ledger.graphed.clear()
    ports.ledger.counts.clear()
    const kept = Object.entries(state!).filter(([key]) => !/^(first|last)(Event|Geo)/.test(key))
    ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)

    for (const env of received) await writeEnvelope(env, ports)
    expect(await readTrip(h, tripId)).toEqual(before)
    expect(await ports.ledger.getTripState(tripId)).toEqual(state)
    expect(nonZero()).toEqual(counts)
  })

  it('a replay into a kept graph leaves FIRST on the earliest event when a delete comes before it', async () => {
    // Received out of capture order: the replay sends a later event first,
    // which takes FIRST, and then a delete, which reads the trip's first event
    // from the graph before that event is sent again.
    const tripId = 'test-rev-replay-first'
    const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: eid(308_000 + n), type, tripId, createdAt: at(minute), text: null, ...over })
    const start = event(0, 'trip_start', 0, { text: 'Maine' })
    const early = event(1, 'note', 10, { text: 'early' })
    const gone = event(2, 'note', 20, { text: 'gone' })
    const late = event(3, 'note', 30, { text: 'late' })
    const received = [late, early, del(308_009, tripId, gone.eventId), start, gone].map(stamp)
    const ports = h.makePorts()
    for (const env of received) await writeEnvelope(env, ports)
    const before = await readTrip(h, tripId)
    expect(before.first).toEqual([{ id: start.eventId }])

    const state = await ports.ledger.getTripState(tripId)
    ports.ledger.graphed.clear()
    ports.ledger.counts.clear()
    const kept = Object.entries(state!).filter(([key]) => !/^(first|last)(Event|Geo)/.test(key))
    ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)
    for (const env of received) await writeEnvelope(env, ports)

    expect(await readTrip(h, tripId)).toEqual(before)
    expect(await ports.ledger.getTripState(tripId)).toEqual(state)
  })

  it('never turns an edit into a bot job or a node', async () => {
    const ports = h.makePorts()
    await writeEnvelope(stamp(edit(305_000, null, eid(305_001), '@bot hello')), ports)
    expect(ports.botJobs).toHaveLength(0)
    const rows = await h.graph.read(`MATCH (e:Event {eventId:$id}) RETURN e`, { id: eid(305_000) })
    expect(rows).toHaveLength(0)
  })
})
