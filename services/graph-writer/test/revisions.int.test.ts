import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  applyRevisions,
  geoOf,
  haversineMeters,
  newSeq,
  type Envelope,
  type Logger,
} from '@wos/shared'
import { writeEnvelope, type TripState, type WriterPorts } from '../src/writer.js'
import {
  dockerUp,
  eid,
  makeEnvelope,
  resetForReplay,
  seededRandom,
  shuffled,
  startHarness,
  statementByStatement,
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
       RETURN e.eventId AS id, e.text AS text, e.createdAt AS createdAt, e.t AS t,
              e:Geo AS geo, e.lat AS lat, e.lon AS lon, e.hAcc AS hAcc`,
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
    stays: await q(
      `${trip}-[:INCLUDES]->(s:Stay) WITH s ORDER BY s.t, s.eventId
       RETURN s.eventId AS id, s.t AS t, s.endT AS endT`,
    ),
    on: await q(
      `${trip}-[:INCLUDES]->(e:Event)-[:ON]->(d:Day) WITH e, d ORDER BY e.t, e.eventId, d.date
       RETURN e.eventId AS e, d.date AS date`,
    ),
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
  type Place = { lat: number; lon: number } // a type alias, assignable to Envelope['meta']
  /** An edit that leaves the text and gives the target a new time (minutes from BASE), a new place, or both. */
  const move = (
    n: number,
    tripId: string | null,
    target: string,
    change: { minute?: number; place?: Place | null },
    minute = 500,
  ) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_edit',
      tripId,
      createdAt: at(minute),
      text: null,
      meta: {
        targetEventId: target,
        ...(change.minute === undefined ? {} : { newCreatedAt: at(change.minute) }),
        ...(change.place === undefined ? {} : { place: change.place }),
      },
    })

  /**
   * Fixes and notes over four local days, three after they are edited, moved
   * and deleted; ids and trip differ per run so graphs never share nodes.
   * `expectedEvents` is the trip as if captured with the final text, time and
   * place.
   */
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
      event(12, 'note', 20, { text: 'written on day two' }),
      event(13, 'photo', 12, { text: 'boat', meta: { lat: 44.305, lon: -68.205, alt: 3, hAcc: 8 } }),
      event(14, 'photo', 25, { text: 'wrong clock', meta: { lat: 44.306, lon: -68.206 } }),
      event(15, 'location', 15, { meta: { lat: 44.31, lon: -68.22, hAcc: 12 } }),
      event(16, 'note', -5, { text: 'before the start' }),
      event(17, 'note', 48 * 60 + 10, { text: 'the very end' }),
      // at its own offset (UTC+9) alone on the day after the trip's last day
      event(18, 'note', 47 * 60, { text: 'written abroad', tzOffsetMin: 540 }),
      event(19, 'location', 28, { meta: { lat: 44.318, lon: -68.214, hAcc: 9 } }),
    ]
    const deleted = [1, 4, 5, 8, 10].map(id)
    const notePlace = { lat: 44.302, lon: -68.202 }
    const fixPlace = { lat: 44.312, lon: -68.223 }
    const revisions = [
      move(idBase + 80, tripId, id(3), { place: notePlace }, 499), // its text edits come later
      edit(idBase + 50, tripId, id(3), 'older edit', 500),
      edit(idBase + 51, tripId, id(3), 'first note, fixed', 501),
      edit(idBase + 52, tripId, id(0), 'Acadia', 502),
      edit(idBase + 53, tripId, id(11), 'A great trip', 503),
      edit(idBase + 54, tripId, id(6), '', 504), // clears the text
      move(idBase + 81, tripId, id(6), { minute: 14 }, 506), // two time edits, the newer first
      move(idBase + 82, tripId, id(6), { minute: 13 }, 505),
      move(idBase + 83, tripId, id(12), { minute: 25 * 60 }), // to another day
      move(idBase + 84, tripId, id(13), { minute: 40 }), // across two fixes, keeping its place
      move(idBase + 85, tripId, id(14), { minute: 3, place: null }), // to the track at its new time
      move(idBase + 86, tripId, id(15), { place: fixPlace }), // a position set by hand
      move(idBase + 87, tripId, id(16), { minute: 45 }), // the first event, later
      move(idBase + 88, tripId, id(17), { minute: 35 }), // the last event, earlier
      move(idBase + 89, tripId, id(10), { minute: 100 }, 505), // then deleted
      move(idBase + 91, tripId, id(0), { minute: 1 }), // a trip marker: ignored
      move(idBase + 92, tripId, id(18), { minute: 23 * 60 }), // to the day its own offset gives
      move(idBase + 93, tripId, id(19), { place: null }), // a location keeps its place: ignored
      ...deleted.map((target, i) => del(idBase + 60 + i, tripId, target)),
      edit(idBase + 70, tripId, id(5), 'edit after delete', 520),
      del(idBase + 71, tripId, id(0)), // not allowed: ignored
    ]
    const finals: Record<string, Partial<Envelope>> = {
      [id(0)]: { text: 'Acadia' },
      [id(3)]: { text: 'first note, fixed', meta: notePlace },
      [id(6)]: { text: null, createdAt: at(14) },
      [id(11)]: { text: 'A great trip' },
      [id(12)]: { createdAt: at(25 * 60) },
      [id(13)]: { createdAt: at(40) },
      [id(14)]: { createdAt: at(3), meta: {} },
      [id(15)]: { meta: fixPlace },
      [id(16)]: { createdAt: at(45) },
      [id(17)]: { createdAt: at(35) },
      [id(18)]: { createdAt: at(23 * 60) },
    }
    const expectedEvents = events
      .filter((env) => !deleted.includes(env.eventId))
      .map((env) => ({ ...env, ...finals[env.eventId] }))
      .sort((a, b) => tOf(a) - tOf(b))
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
    const last = s.events[17]! // the last note: the pointer moves when it goes
    const summary = s.events[11]!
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
      firstEventId: s.events[16]!.eventId,
    })
  })

  it('duplicate delivery of a move changes nothing', async () => {
    const tripId = 'test-move-dup'
    const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: eid(309_000 + n), type, tripId, createdAt: at(minute), text: null, ...over })
    const events = [
      event(0, 'trip_start', 0, { text: 'Maine' }),
      event(1, 'location', 5, { meta: { lat: 44.3, lon: -68.2 } }),
      event(2, 'note', 10, { text: 'moved' }),
      event(3, 'location', 30, { meta: { lat: 44.31, lon: -68.21 } }),
    ]
    const ports = h.makePorts()
    const received = events.map(stamp)
    for (const env of received) await writeEnvelope(env, ports)
    const place = { lat: 44.32, lon: -68.22 }
    const change = stamp(move(309_010, tripId, eid(309_002), { minute: 40, place }))
    expect(await writeEnvelope(change, ports)).toBe('graphed')
    const before = await readTrip(h, tripId)
    const state = await ports.ledger.getTripState(tripId)
    expect(before.next.at(-1)).toMatchObject({ a: eid(309_003), b: eid(309_002), dtSec: 600 })
    expect(before.track.at(-1)).toMatchObject({ a: eid(309_003), b: eid(309_002) })
    expect(state).toMatchObject({ lastEventId: eid(309_002), lastGeoEventId: eid(309_002) })

    expect(await writeEnvelope(change, ports)).toBe('duplicate')
    // after a crash that lost the graphed marker
    ports.ledger.graphed.delete(change.eventId)
    expect(await writeEnvelope(change, ports)).toBe('graphed')
    // and the moved event itself again, as a replay sends it
    ports.ledger.graphed.delete(eid(309_002))
    await writeEnvelope(received[2]!, ports)
    expect(await readTrip(h, tripId)).toEqual(before)
    expect(await ports.ledger.getTripState(tripId)).toEqual(state)
  })

  it.each([
    ['to the end of the trip', 40, 309_100],
    ['between two fixes', 20, 309_200],
  ])('a moved event sent again after `just replay --reset` cleared the pointers changes nothing: %s', async (_, minute, idBase) => {
    // The move recomputes the pointers from the graph, and the write that
    // follows links the event from those.
    const tripId = `test-move-reset-${idBase}`
    const event = (n: number, type: Envelope['type'], m: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: eid(idBase + n), type, tripId, createdAt: at(m), text: null, ...over })
    const received = [
      event(0, 'trip_start', 0, { text: 'Maine' }),
      event(1, 'location', 5, { meta: { lat: 44.3, lon: -68.2 } }),
      event(2, 'note', 10, { text: 'moved' }),
      event(3, 'location', 30, { meta: { lat: 44.31, lon: -68.21 } }),
    ].map(stamp)
    const ports = h.makePorts()
    for (const env of received) await writeEnvelope(env, ports)
    const place = { lat: 44.32, lon: -68.22 }
    await writeEnvelope(stamp(move(idBase + 10, tripId, eid(idBase + 2), { minute, place })), ports)
    const before = await readTrip(h, tripId)
    const state = await ports.ledger.getTripState(tripId)
    expect(before.first).toEqual([{ id: eid(idBase) }])

    await resetForReplay(ports, tripId)
    await writeEnvelope(received[2]!, ports)
    expect(await readTrip(h, tripId)).toEqual(before)
    expect(await ports.ledger.getTripState(tripId)).toEqual(state)
  })

  it('a move interrupted after the graph write is repaired on redelivery', async () => {
    const build = async (idBase: number, tripId: string, via?: (ports: WriterPorts) => WriterPorts) => {
      const s = scenario(idBase, tripId)
      const ports = h.makePorts()
      for (const env of s.events) await writeEnvelope(stamp(env), ports)
      const change = stamp(move(idBase + 900, tripId, s.events[17]!.eventId, { minute: 35 }))
      if (via) await expect(writeEnvelope(change, via(ports))).rejects.toThrow('crash')
      expect(await writeEnvelope(change, ports)).toBe('graphed')
      const state = await ports.ledger.getTripState(tripId)
      const pointers = Object.entries(state!).filter(([key]) =>
        /^(first|last)(Event|Geo)(Id|T|Lat|Lon)$/.test(key),
      )
      return relative({ graph: await readTrip(h, tripId), pointers }, idBase)
    }
    const crashing = (ports: WriterPorts): WriterPorts => ({
      ...ports,
      ledger: {
        ...ports.ledger,
        replaceRecomputed: async () => {
          throw new Error('crash')
        },
      },
    })
    const repaired = await build(301_500, 'test-move-crash', crashing)
    expect(repaired).toEqual(await build(301_700, 'test-move-crash-ref'))
    expect(JSON.stringify(repaired)).toContain('"lastEventId","11"')
  })

  it('a move cut short after any statement, each committed alone, is repaired on redelivery', async () => {
    // Neptune commits every statement on its own (shared/src/graph.ts), so a
    // Lambda that dies in the middle of a move leaves it half done.
    const place = { lat: 44.32, lon: -68.22 }
    const trip = (idBase: number, tripId: string, fixMinute: number, fixPlace: Place) => {
      const event = (n: number, type: Envelope['type'], m: number, over: Partial<Envelope> = {}) =>
        makeEnvelope({ eventId: eid(idBase + n), type, tripId, createdAt: at(m), text: null, ...over })
      const stream = (n: number, m: number) =>
        event(n, 'location_stream', m, { meta: { lat: 44.3 + n * 0.001, lon: -68.2 - n * 0.001 } })
      return [
        event(0, 'trip_start', 0, { text: 'Maine' }),
        stream(1, 2),
        stream(4, 30),
        event(5, 'note', 32, { text: 'at the fix of minute 30' }),
        stream(6, 24 * 60 + 30),
        event(7, 'note', 24 * 60 + 45, { text: 'taken over by the moved fix' }),
        stream(8, 37 * 60 + 43),
        event(3, 'note', 37 * 60 + 55, { text: 'handed to the fix of 23:43' }),
        // alone on its local day, after midnight, and the trip's last event
        event(2, 'location', fixMinute, { meta: fixPlace }),
      ]
    }
    const captured = { lat: 44.31, lon: -68.21 }
    const changeOf = (idBase: number, tripId: string) =>
      stamp(move(idBase + 9, tripId, eid(idBase + 2), { minute: 24 * 60 + 40, place }))
    const stateOf = async (idBase: number, tripId: string, ports: ReturnType<Harness['makePorts']>) => {
      const state = await ports.ledger.getTripState(tripId)
      const pointers = Object.entries(state!).filter(([key]) =>
        /^(first|last)(Event|Geo)(Id|T|Lat|Lon)$/.test(key),
      )
      return relative({ graph: await readTrip(h, tripId), pointers: Object.fromEntries(pointers) }, idBase)
    }

    const refPorts = h.makePorts()
    for (const env of trip(698_000, 'test-move-cut-ref', 24 * 60 + 40, place)) {
      await writeEnvelope(stamp(env), refPorts)
    }
    const want = await stateOf(698_000, 'test-move-cut-ref', refPorts)
    expect(JSON.stringify(want)).toContain('{"e":"3","g":"8","dtSec":720}')

    const whole = statementByStatement(h.graph)
    const wholePorts = h.makePorts()
    for (const env of trip(698_100, 'test-move-cut-whole', 38 * 60 + 5, captured)) {
      await writeEnvelope(stamp(env), wholePorts)
    }
    await writeEnvelope(changeOf(698_100, 'test-move-cut-whole'), { ...wholePorts, graph: whole.graph })
    expect(await stateOf(698_100, 'test-move-cut-whole', wholePorts)).toEqual(want)

    for (let limit = 1; limit <= whole.statements(); limit += 1) {
      const idBase = 700_000 + limit * 100
      const tripId = `test-move-cut-${limit}`
      const ports = h.makePorts()
      for (const env of trip(idBase, tripId, 38 * 60 + 5, captured)) await writeEnvelope(stamp(env), ports)
      const change = changeOf(idBase, tripId)
      const cut = { ...ports, graph: statementByStatement(h.graph, limit).graph }
      await expect(writeEnvelope(change, cut)).rejects.toThrow('cut short')
      expect(await writeEnvelope(change, ports)).toBe('graphed')
      expect([limit, await stateOf(idBase, tripId, ports)]).toEqual([limit, want])
    }
  })

  it('a new place alone leaves an event on its day, also when its node has no offset of its own', async () => {
    const tripId = 'test-move-place-day'
    const start = makeEnvelope({
      eventId: eid(317_000),
      type: 'trip_start',
      tripId,
      text: 'East',
      createdAt: '2026-06-07T17:00:00.000Z',
      tzOffsetMin: -420,
    })
    // 00:30 on June 8 where it was written, 21:30 on June 7 at the trip's offset
    const note = makeEnvelope({
      eventId: eid(317_001),
      type: 'note',
      tripId,
      text: 'after midnight',
      createdAt: '2026-06-08T04:30:00.000Z',
      tzOffsetMin: -240,
    })
    const ports = h.makePorts()
    for (const env of [start, note]) await writeEnvelope(stamp(env), ports)
    // as a node written before nodes kept their offset
    await h.graph.transaction((run) =>
      run(`MATCH (e:Event {eventId:$id}) REMOVE e.tzOffsetMin`, { id: note.eventId }),
    )
    const days = async () => {
      const trip = await readTrip(h, tripId)
      return { days: trip.days.map((day) => day.date), on: trip.on.map((row) => row.date) }
    }
    const filed = { days: ['2026-06-07', '2026-06-08'], on: ['2026-06-07', '2026-06-08'] }
    expect(await days()).toEqual(filed)

    await writeEnvelope(stamp(move(317_002, tripId, note.eventId, { place: { lat: 44.3, lon: -68.2 } })), ports)
    expect(await days()).toEqual(filed)
    // a text edit applies the merged place again
    await writeEnvelope(stamp(edit(317_003, tripId, note.eventId, 'after midnight, east', 501)), ports)
    expect(await days()).toEqual(filed)
  })

  it('moves an untripped event, which has no spines', async () => {
    const ports = h.makePorts()
    const photo = makeEnvelope({
      eventId: eid(304_100),
      type: 'photo',
      text: 'stray',
      createdAt: at(1),
      meta: { lat: 44.3, lon: -68.2, hAcc: 5 },
    })
    const node = async () =>
      (
        await h.graph.read(
          `MATCH (e:Event {eventId:$id}) OPTIONAL MATCH (e)-[r]-()
           RETURN e.createdAt AS createdAt, e.t AS t, e:Geo AS geo, e.lat AS lat, e.lon AS lon,
                  e.hAcc AS hAcc, count(r) AS edges`,
          { id: photo.eventId },
        )
      )[0]
    await writeEnvelope(stamp(photo), ports)
    await writeEnvelope(stamp(move(304_101, null, photo.eventId, { minute: 7, place: { lat: 1, lon: 2 } })), ports)
    expect(await node()).toEqual({
      createdAt: at(7),
      t: Date.parse(at(7)),
      geo: true,
      lat: 1,
      lon: 2,
      hAcc: null,
      edges: 0,
    })
    await writeEnvelope(stamp(move(304_102, null, photo.eventId, { place: null }, 501)), ports)
    expect(await node()).toMatchObject({ geo: false, lat: null, lon: null, t: Date.parse(at(7)) })
  })

  it.each([
    ['more than 15 minutes away', 40, 313_000],
    ['farther than another fix', 20, 313_500],
  ])('an event that borrowed its place from a fix moved %s takes the nearest fix', async (_, minute, base) => {
    const trip = (idBase: number, tripId: string, fixMinute: number) => {
      const event = (n: number, type: Envelope['type'], m: number, over: Partial<Envelope> = {}) =>
        makeEnvelope({ eventId: eid(idBase + n), type, tripId, createdAt: at(m), text: null, ...over })
      return [
        event(0, 'trip_start', 0, { text: 'Maine' }),
        event(1, 'location_stream', 0, { meta: { lat: 44.3, lon: -68.2 } }),
        event(2, 'location', fixMinute, { meta: { lat: 44.31, lon: -68.21 } }),
        event(3, 'note', 9, { text: 'nearer the fix at minute 10' }),
      ]
    }
    const tripId = `test-move-anchors-${base}`
    const ports = h.makePorts()
    for (const env of trip(base, tripId, 10)) await writeEnvelope(stamp(env), ports)
    const [anchor] = await h.graph.read(
      `MATCH (:Event {eventId:$id})-[:AT]->(g) RETURN g.eventId AS id`,
      { id: eid(base + 3) },
    )
    expect(anchor).toEqual({ id: eid(base + 2) })
    await writeEnvelope(stamp(move(base + 9, tripId, eid(base + 2), { minute })), ports)

    const refPorts = h.makePorts()
    for (const env of trip(base + 100, `${tripId}-ref`, minute)) await writeEnvelope(stamp(env), refPorts)
    const got = relative(await readTrip(h, tripId), base)
    expect(got).toEqual(relative(await readTrip(h, `${tripId}-ref`), base + 100))
    expect((got as { anchors: unknown[] }).anchors).toContainEqual({ e: '3', g: '1', dtSec: 540 })
  })

  it('a node written before its move was applied moves when its event arrives again', async () => {
    // As in a replay into a kept graph after a consumer on an older build
    // sent the edits to the dead-letter queue.
    const trip = (idBase: number, tripId: string) => {
      const s = scenario(idBase, tripId)
      const moves = s.revisions.filter((env) => env.type === 'event_edit' && env.text === null)
      return { events: s.events.map(stamp), moves: moves.map(stamp) }
    }
    const s = trip(310_000, 'test-move-again')
    const ports = h.makePorts()
    for (const env of s.events) await writeEnvelope(env, ports)
    for (const env of s.moves) await ports.revisions.record(env)
    ports.ledger.graphed.clear()
    for (const env of s.events) await writeEnvelope(env, ports)

    const reference = trip(310_500, 'test-move-again-ref')
    const refPorts = h.makePorts()
    const captured = applyRevisions([...reference.events, ...reference.moves])
    for (const env of captured.sort((a, b) => tOf(a) - tOf(b))) await writeEnvelope(env, refPorts)
    expect(relative(await readTrip(h, 'test-move-again'), 310_000)).toEqual(
      relative(await readTrip(h, 'test-move-again-ref'), 310_500),
    )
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

  it.each([
    ['arrived late', 311_000],
    ['were moved there', 312_000],
  ])('a replay into a kept graph gives the same chains when two events of one gap %s', async (how, idBase) => {
    // The replay sends both ends of the gap first. Each takes the fast path
    // from the reset pointers, which links them to each other although the
    // graph still holds the two events between them.
    const tripId = `test-rev-replay-gap-${idBase}`
    const located = (n: number, type: Envelope['type'], minute: number) =>
      makeEnvelope({
        eventId: eid(idBase + n),
        type,
        tripId,
        createdAt: at(minute),
        meta: { lat: 44.3 + n * 0.001, lon: -68.2 - n * 0.001 },
      })
    const [from, to] = [located(1, 'location', 1), located(2, 'location', 10)]
    const moved = how === 'were moved there'
    const between = moved
      ? [located(3, 'photo', 20), located(4, 'photo', 30)]
      : [located(3, 'location', 4), located(4, 'location', 7)]
    const moves = moved
      ? between.map((env, i) => move(idBase + 5 + i, tripId, env.eventId, { minute: 4 + 3 * i }))
      : []
    const received = [from!, to!, ...between, ...moves].map(stamp)
    const ports = h.makePorts()
    for (const env of received) await writeEnvelope(env, ports)
    const before = await readTrip(h, tripId)
    const chain = [from!, ...between, to!].map((env) => env.eventId)
    const links = chain.slice(1).map((b, i) => ({ a: chain[i], b }))
    expect(before.next.map(({ a, b }) => ({ a, b }))).toEqual(links)
    expect(before.track.map(({ a, b }) => ({ a, b }))).toEqual(links)

    await resetForReplay(ports, tripId)
    for (const env of received) await writeEnvelope(env, ports)
    expect(await readTrip(h, tripId)).toEqual(before)
  })

  describe('the events on either side of a deleted or moved one', () => {
    const cases: [string, number][] = [
      ['delete', 318_000],
      ['move', 319_000],
    ]
    const start = (how: string, idBase: number, tripId: string) => ({
      located: (n: number, minute: number) =>
        stamp(
          makeEnvelope({
            eventId: eid(idBase + n),
            type: 'location',
            tripId,
            createdAt: at(minute),
            meta: { lat: 44.3 + n * 0.001, lon: -68.2 - n * 0.001 },
          }),
        ),
      change: (n: number, target: Envelope, minute: number) =>
        stamp(
          how === 'delete'
            ? del(idBase + n, tripId, target.eventId)
            : move(idBase + n, tripId, target.eventId, { minute }),
        ),
      expectChains: async (order: number[]) => {
        const ids = order.map((n) => eid(idBase + n))
        const links = ids.slice(1).map((b, i) => ({ a: ids[i], b }))
        const trip = await readTrip(h, tripId)
        expect(trip.next.map(({ a, b }) => ({ a, b }))).toEqual(links)
        expect(trip.track.map(({ a, b }) => ({ a, b }))).toEqual(links)
        expect(trip.first).toEqual([{ id: ids[0] }])
      },
    })

    it.each(cases)('are linked after a new %s during a replay into a kept graph', async (how, idBase) => {
      // The first new event takes the fast path from the reset pointers, so no
      // edge leads from it to the target. The last one is spliced in behind the
      // target. Both lie beside it in time when the delete or the move arrives.
      const tripId = `test-rev-beside-replay-${how}`
      const { located, change, expectChains } = start(how, idBase, tripId)
      const kept = [located(1, 0), located(2, 10), located(3, 20), located(4, 60)]
      const since = [located(5, 15), located(6, 50), located(7, 25)]
      const ports = h.makePorts()
      for (const env of kept) await writeEnvelope(env, ports)
      await resetForReplay(ports, tripId)
      for (const env of [...since, change(8, kept[2]!, 5), ...kept]) await writeEnvelope(env, ports)
      await expectChains(how === 'delete' ? [1, 2, 5, 7, 6, 4] : [1, 3, 2, 5, 7, 6, 4])
    })

    it.each(cases)('are linked in the order of receipt after a %s among events of one time', async (how, idBase) => {
      const tripId = `test-rev-beside-tie-${how}`
      const { located, change, expectChains } = start(how, idBase + 100, tripId)
      const events = [located(1, 0), located(2, 10), located(3, 10), located(4, 10), located(5, 20)]
      const ports = h.makePorts()
      for (const env of [...events, change(6, events[2]!, 15)]) await writeEnvelope(env, ports)
      await expectChains(how === 'delete' ? [1, 2, 4, 5] : [1, 2, 4, 3, 5])
    })
  })

  it('never turns an edit into a bot job or a node', async () => {
    const ports = h.makePorts()
    await writeEnvelope(stamp(edit(305_000, null, eid(305_001), '@bot hello')), ports)
    expect(ports.botJobs).toHaveLength(0)
    const rows = await h.graph.read(`MATCH (e:Event {eventId:$id}) RETURN e`, { id: eid(305_000) })
    expect(rows).toHaveLength(0)
  })

  describe('a stay behind a deleted fix', () => {
    type Ports = ReturnType<Harness['makePorts']>

    /**
     * A stay has no ledger row in production, so the writer handles every
     * delivery of one in full. The memory ledger would call the second one a
     * duplicate, so its marker is taken away again.
     */
    const deliver = async (env: Envelope, ports: Ports, via: WriterPorts = ports) => {
      const outcome = await writeEnvelope(env, via)
      if (env.type === 'stay') ports.ledger.graphed.delete(env.eventId)
      return outcome
    }

    const stayAt = (
      n: number,
      tripId: string | null,
      startMin: number,
      endMin: number,
      over: Partial<Envelope> = {},
    ) =>
      makeEnvelope({
        eventId: eid(n),
        type: 'stay',
        tripId,
        createdAt: at(startMin),
        tzOffsetMin: null,
        meta: {
          lat: 44.3004,
          lon: -68.2004,
          start: at(startMin),
          end: at(endMin),
          durationMin: Math.round(endMin - startMin),
        },
        ...over,
      })

    /**
     * Minutes from BASE to 2100, where untripped captures are dated so that no
     * real one can be: an untripped node has no trip id to scope a test by, and
     * a delete removes every untripped stay around its capture time.
     */
    const UNTRIPPED_FROM = (Date.UTC(2100, 0, 1) - BASE) / 60_000

    /** A morning stop: fixes around one spot, the stay Flink reports for them, and the fix that closed it. */
    const stop = (idBase: number, tripId = `test-stay-${idBase}`) => {
      const id = (n: number) => eid(idBase + n)
      const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
        makeEnvelope({ eventId: id(n), type, tripId, createdAt: at(minute), text: null, ...over })
      const fix = (n: number, minute: number) =>
        event(n, 'location_stream', minute, {
          meta: { lat: 44.3 + n * 0.0002, lon: -68.2 - n * 0.0001 },
        })
      const others = [
        event(0, 'trip_start', 0, { text: 'Maine' }),
        fix(1, 2),
        fix(2, 20), // the first fix of the stay
        event(3, 'note', 27, { text: 'coffee' }), // borrows its place from the fix at minute 30
        event(5, 'photo', 40, { text: 'harbor', meta: { lat: 44.3004, lon: -68.2003 } }),
        fix(6, 50), // the last fix of the stay
        fix(7, 52), // the first fix outside the radius: it closed the stay
        event(8, 'note', 60, { text: 'on the road' }),
        event(9, 'note', 24 * 60 + 5, { text: 'next morning' }),
      ]
      const deleted = fix(4, 30)
      const stay = stayAt(idBase + 20, tripId, 20, 50)
      const deletion = del(idBase + 30, tripId, deleted.eventId)
      return { tripId, idBase, id, others, deleted, stay, deletion }
    }
    type Stop = ReturnType<typeof stop>

    /** The graph, the chain pointers and the counts of a trip, with ids relative to its base. */
    const stateOf = async (s: Pick<Stop, 'tripId' | 'idBase'>, ports: Ports) => {
      const state = await ports.ledger.getTripState(s.tripId)
      const pointers = Object.entries(state ?? {}).filter(([key]) =>
        /^(first|last)(Event|Geo)(Id|T|Lat|Lon)$/.test(key),
      )
      const counts = [...ports.ledger.counts]
        .filter(([key, n]) => key.startsWith(`${s.tripId}/`) && n !== 0)
        .map(([key, n]) => [key.slice(s.tripId.length + 1), n])
        .sort()
      return relative(
        { graph: await readTrip(h, s.tripId), pointers: Object.fromEntries(pointers), counts },
        s.idBase,
      )
    }

    /** The same trip, captured without the fix and never given the stay. */
    const referenceFor = async (s: Stop) => {
      const reference = stop(s.idBase + 500, `${s.tripId}-ref`)
      const ports = h.makePorts()
      for (const env of reference.others) await writeEnvelope(stamp(env), ports)
      return { reference, ports }
    }

    const laterFix = (n: number, tripId: string) =>
      makeEnvelope({
        eventId: eid(n),
        type: 'location',
        tripId,
        createdAt: at(49 * 60),
        meta: { lat: 44.4, lon: -68.3 },
      })

    /** Both trips take one more live event, which must attach to the same head, and are then compared. */
    const expectSameAsReference = async (
      s: Stop,
      ports: Ports,
      ref: Awaited<ReturnType<typeof referenceFor>>,
    ) => {
      await writeEnvelope(stamp(laterFix(s.idBase + 90, s.tripId)), ports)
      await writeEnvelope(stamp(laterFix(ref.reference.idBase + 90, ref.reference.tripId)), ref.ports)
      const got = await stateOf(s, ports)
      expect(got).toEqual(await stateOf(ref.reference, ref.ports))
      expect((got as { graph: { stays: unknown[] } }).graph.stays).toEqual([])
    }

    it('duplicate delivery of the delete and of the stay changes nothing', async () => {
      const s = stop(400_000)
      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
      expect((await readTrip(h, s.tripId)).stays).toHaveLength(1)
      const deletion = stamp(s.deletion)
      expect(await deliver(deletion, ports)).toBe('graphed')
      const before = await stateOf(s, ports)
      expect((before as { graph: { stays: unknown[] } }).graph.stays).toEqual([])

      expect(await writeEnvelope(deletion, ports)).toBe('duplicate')
      // after a crash that lost the delete's marker
      ports.ledger.graphed.delete(deletion.eventId)
      expect(await writeEnvelope(deletion, ports)).toBe('graphed')
      // the stay again, twice: Flink emits it on every replay
      expect(await deliver(stamp(s.stay), ports)).toBe('ignored')
      expect(await deliver(stamp(s.stay), ports)).toBe('ignored')
      // the deleted fix again, as a replay sends it
      ports.ledger.graphed.delete(s.deleted.eventId)
      expect(await writeEnvelope(stamp(s.deleted), ports)).toBe('ignored')

      expect(await stateOf(s, ports)).toEqual(before)
    })

    it('duplicate delivery of a stay that stands leaves one node', async () => {
      const s = stop(401_000)
      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted]) await deliver(stamp(env), ports)
      expect(await deliver(stamp(s.stay), ports)).toBe('graphed')
      const before = await readTrip(h, s.tripId)
      expect(before.stays).toEqual([{ id: s.stay.eventId, t: tOf(s.stay), endT: Date.parse(at(50)) }])
      expect(await deliver(stamp(s.stay), ports)).toBe('graphed')
      expect(await writeEnvelope(s.stay, ports)).toBe('graphed')
      expect(await writeEnvelope(s.stay, ports)).toBe('duplicate')
      expect(await readTrip(h, s.tripId)).toEqual(before)
    })

    const arrivals: [string, (s: Stop) => Envelope[]][] = [
      ['fix, stay, delete', (s) => [s.deleted, s.stay, s.deletion]],
      ['fix, delete, stay', (s) => [s.deleted, s.deletion, s.stay]],
      ['stay, fix, delete', (s) => [s.stay, s.deleted, s.deletion]],
      ['stay, delete, fix', (s) => [s.stay, s.deletion, s.deleted]],
      ['delete, fix, stay', (s) => [s.deletion, s.deleted, s.stay]],
      ['delete, stay, fix', (s) => [s.deletion, s.stay, s.deleted]],
    ]

    it.each(arrivals)(
      '%s: the graph equals one built without the fix and the stay',
      async (name, order) => {
        const s = stop(410_000 + arrivals.findIndex(([n]) => n === name) * 1000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, ...order(s)]) await deliver(stamp(env), ports)

        expect(await ports.revisions.get(s.tripId, s.deleted.eventId)).toEqual({
          deleted: true,
          fixT: tOf(s.deleted),
        })
        await expectSameAsReference(s, ports, ref)
        // Flink reports the stay again on a replay
        expect(await deliver(stamp(s.stay), ports)).toBe('ignored')
        expect(await stateOf(s, ports)).toEqual(await stateOf(ref.reference, ref.ports))
      },
    )

    it.each([3, 11, 29, 101])(
      'fix, delete and stay shuffled among the other events, seed %i: the same graph',
      async (seed) => {
        const s = stop(420_000 + seed * 1000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        const all = shuffled([...s.others, s.deleted, s.stay, s.deletion], seededRandom(seed))
        for (const env of all) await deliver(stamp(env), ports)
        await expectSameAsReference(s, ports, ref)
      },
    )

    it('the fix that closed the stay, and an event without coordinates inside it, leave it', async () => {
      const s = stop(530_000)
      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
      const [, before, , note, , , closing] = s.others
      for (const [n, target] of [before!, note!, closing!].entries()) {
        await deliver(stamp(del(s.idBase + 40 + n, s.tripId, target.eventId)), ports)
      }
      expect((await readTrip(h, s.tripId)).stays.map((stay) => stay.id)).toEqual([s.stay.eventId])
      // only an event that had coordinates leaves a capture time behind
      expect(await ports.revisions.get(s.tripId, note!.eventId)).toEqual({ deleted: true, fixT: null })
      expect(await ports.revisions.get(s.tripId, closing!.eventId)).toEqual({
        deleted: true,
        fixT: tOf(closing!),
      })
      // and the stay is stored again when Flink reports it again
      expect(await deliver(stamp(s.stay), ports)).toBe('graphed')
      expect((await readTrip(h, s.tripId)).stays).toHaveLength(1)
    })

    it('a located photo inside the stay removes it like a fix', async () => {
      const s = stop(531_000)
      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
      const photo = s.others[4]!
      await deliver(stamp(del(s.idBase + 40, s.tripId, photo.eventId)), ports)
      expect((await readTrip(h, s.tripId)).stays).toEqual([])
    })

    it('a new time or place for an event inside the stay leaves the stay', async () => {
      const s = stop(539_000)
      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
      const photo = s.others[4]! // located, inside the stay
      const place = { lat: 44.4, lon: -68.4 }
      await deliver(stamp(move(s.idBase + 40, s.tripId, photo.eventId, { minute: 100, place })), ports)
      await deliver(stamp(move(s.idBase + 41, s.tripId, photo.eventId, { place: null }, 501)), ports)
      expect((await readTrip(h, s.tripId)).stays.map((stay) => stay.id)).toEqual([s.stay.eventId])
      expect(await ports.revisions.get(s.tripId, photo.eventId)).not.toHaveProperty('fixT')
    })

    it('a moved event that is deleted leaves its time and place as captured', async () => {
      const s = stop(547_000)
      const ports = h.makePorts()
      const event = (n: number, type: Envelope['type'], minute: number, meta: Envelope['meta']) =>
        makeEnvelope({ eventId: eid(s.idBase + n), type, tripId: s.tripId, createdAt: at(minute), meta })
      const photo = s.others[4]! // located, inside the stay
      const outside = event(10, 'location', 70, { lat: 44.3, lon: -68.2 })
      const unlocated = event(11, 'note', 45, {})
      const placeless = event(12, 'photo', 110, { lat: 44.3, lon: -68.2 })
      const later = stayAt(s.idBase + 21, s.tripId, 100, 130)
      for (const env of [...s.others, s.deleted, outside, unlocated, placeless, s.stay, later]) {
        // the EV# row the API writes on receipt; a stay has none
        const located = geoOf(env) !== null
        if (env.type !== 'stay') {
          ports.ledger.received.set(env.eventId, { createdAt: env.createdAt, located })
        }
        await deliver(stamp(env), ports)
      }
      const place = { lat: 44.3001, lon: -68.2001 }
      const changes = [
        move(s.idBase + 40, s.tripId, photo.eventId, { minute: 200 }),
        move(s.idBase + 41, s.tripId, outside.eventId, { minute: 35 }),
        move(s.idBase + 42, s.tripId, unlocated.eventId, { place }),
        move(s.idBase + 43, s.tripId, placeless.eventId, { place: null }),
      ]
      for (const env of changes) await deliver(stamp(env), ports)
      const stays = async () => (await readTrip(h, s.tripId)).stays.map((stay) => stay.id)
      expect(await stays()).toEqual([s.stay.eventId, later.eventId])
      const remove = async (n: number, env: Envelope) => {
        await deliver(stamp(del(s.idBase + n, s.tripId, env.eventId)), ports)
        return { fixT: (await ports.revisions.get(s.tripId, env.eventId))?.fixT, stays: await stays() }
      }

      // moved into the stay, captured outside it
      expect(await remove(50, outside)).toEqual({
        fixT: tOf(outside),
        stays: [s.stay.eventId, later.eventId],
      })
      // given a place inside the stay, captured without one
      expect(await remove(51, unlocated)).toEqual({
        fixT: null,
        stays: [s.stay.eventId, later.eventId],
      })
      // moved out of the stay, captured inside it
      expect(await remove(52, photo)).toEqual({ fixT: tOf(photo), stays: [later.eventId] })
      // captured inside the later stay with coordinates, which an edit removed
      expect(await remove(53, placeless)).toEqual({ fixT: tOf(placeless), stays: [] })
    })

    it('an event whose row predates `located` is judged as captured when an edit changed its place', async () => {
      const s = stop(548_000)
      const ports = h.makePorts()
      const event = (n: number, type: Envelope['type'], minute: number, meta: Envelope['meta']) =>
        makeEnvelope({ eventId: eid(s.idBase + n), type, tripId: s.tripId, createdAt: at(minute), meta })
      const unlocated = event(11, 'note', 45, {}) // inside the stop's stay
      const placeless = event(12, 'photo', 110, { lat: 44.3, lon: -68.2 })
      const late = event(13, 'note', 210, {}) // reaches the writer after its edit, as on a replay
      const stays = [s.stay, stayAt(s.idBase + 21, s.tripId, 100, 130), stayAt(s.idBase + 22, s.tripId, 200, 230)]
      const place = { lat: 44.3001, lon: -68.2001 }
      const placeLate = stamp(move(s.idBase + 42, s.tripId, late.eventId, { place }))
      for (const env of [...s.others, s.deleted, unlocated, placeless, placeLate, late, ...stays]) {
        // EV# rows the API wrote before it recorded whether an event came with coordinates
        if (env.type !== 'stay' && env.type !== 'event_edit') {
          ports.ledger.received.set(env.eventId, { createdAt: env.createdAt })
        }
        await deliver(env === placeLate ? env : stamp(env), ports)
      }
      await deliver(stamp(move(s.idBase + 40, s.tripId, unlocated.eventId, { place })), ports)
      await deliver(stamp(move(s.idBase + 41, s.tripId, placeless.eventId, { place: null })), ports)
      const located = (env: Envelope) => ports.ledger.received.get(env.eventId)?.located
      expect([unlocated, placeless, late].map(located)).toEqual([false, true, false])

      const remove = async (n: number, env: Envelope) => {
        await deliver(stamp(del(s.idBase + n, s.tripId, env.eventId)), ports)
        const left = (await readTrip(h, s.tripId)).stays.map((stay) => stay.id)
        return { fixT: (await ports.revisions.get(s.tripId, env.eventId))?.fixT, left }
      }
      const ids = stays.map((stay) => stay.eventId)
      expect(await remove(50, unlocated)).toEqual({ fixT: null, left: ids })
      expect(await remove(51, late)).toEqual({ fixT: null, left: ids })
      expect(await remove(52, placeless)).toEqual({ fixT: tOf(placeless), left: [ids[0], ids[2]] })
    })

    describe('a delete that brings the capture time, as the API records it', () => {
      const stayIds = async (s: Stop) => (await readTrip(h, s.tripId)).stays.map((stay) => stay.id)
      const recordAsApi = async (deletion: Envelope, target: Envelope, ports: Ports) => {
        await ports.revisions.record(deletion, { t: tOf(target), located: geoOf(target) !== null })
        return deletion
      }

      it('decides by it, whatever edits did to the node, and reads no row of the event', async () => {
        const s = stop(620_000)
        const ports = h.makePorts()
        const photo = s.others[4]! // located, inside the stay
        const note = s.others[3]! // not located, inside the stay
        for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
        const place = { lat: 44.3001, lon: -68.2001 }
        await deliver(stamp(move(s.idBase + 40, s.tripId, note.eventId, { place })), ports)
        await deliver(stamp(move(s.idBase + 41, s.tripId, photo.eventId, { minute: 200, place: null })), ports)

        const captureOf = () => Promise.reject(new Error('the row was read'))
        const unread: WriterPorts = { ...ports, ledger: { ...ports.ledger, captureOf } }
        for (const [n, target, left] of [
          [50, note, [s.stay.eventId]],
          [51, photo, []],
        ] as const) {
          const deletion = await recordAsApi(stamp(del(s.idBase + n, s.tripId, target.eventId)), target, ports)
          expect(await deliver(deletion, ports, unread)).toBe('graphed')
          expect(await stayIds(s)).toEqual(left)
        }
      })

      it('takes the stay also while the event is missing from the graph', async () => {
        const s = stop(621_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, s.stay]) await deliver(stamp(env), ports)
        await deliver(await recordAsApi(stamp(s.deletion), s.deleted, ports), ports)
        expect(await stayIds(s)).toEqual([])
        expect(await deliver(stamp(s.deleted), ports)).toBe('ignored')
        await expectSameAsReference(s, ports, ref)
      })

      it('keeps out a stay that arrives before the delete does', async () => {
        const s = stop(622_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, s.deleted]) await deliver(stamp(env), ports)
        const deletion = await recordAsApi(stamp(s.deletion), s.deleted, ports)
        expect(await deliver(stamp(s.stay), ports)).toBe('ignored')
        await deliver(deletion, ports)
        await expectSameAsReference(s, ports, ref)
      })
    })

    it('a deleted event that arrives after its delete completes the row, with or without coordinates', async () => {
      const s = stop(623_000)
      const ports = h.makePorts()
      const [, , , note, photo] = s.others
      const early = [note!, photo!].map((env, i) => stamp(del(s.idBase + 40 + i, s.tripId, env.eventId)))
      for (const env of early) await deliver(env, ports)
      expect(await ports.revisions.get(s.tripId, note!.eventId)).toEqual({ deleted: true })
      for (const env of s.others.filter((other) => other !== photo)) await deliver(stamp(env), ports)
      expect(await deliver(stamp(s.stay), ports)).toBe('graphed') // the note alone leaves it
      expect(await deliver(stamp(photo!), ports)).toBe('ignored')

      const rows = [
        [note!.eventId, { deleted: true, fixT: null }],
        [photo!.eventId, { deleted: true, fixT: tOf(photo!) }],
      ]
      expect([...(await ports.revisions.list(s.tripId))].sort()).toEqual(rows)
      expect((await readTrip(h, s.tripId)).stays).toEqual([])
      // a replay sends the events and the deletes again
      ports.ledger.graphed.clear()
      for (const env of [...early, note!, photo!]) await deliver(stamp(env), ports)
      expect([...(await ports.revisions.list(s.tripId))].sort()).toEqual(rows)
    })

    it('the exact end decides, to the second', async () => {
      const tripId = 'test-stay-exact-end'
      const ports = h.makePorts()
      const fixAt = (n: number, minute: number) =>
        makeEnvelope({
          eventId: eid(n),
          type: 'location_stream',
          tripId,
          createdAt: at(minute),
          meta: { lat: 44.3, lon: -68.2 },
        })
      // ends 40 s past minute 50: the rounded duration, 31 minutes, would end it at minute 51
      const exact = stayAt(532_020, tripId, 20, 50 + 40 / 60)
      const afterEnd = fixAt(532_001, 50 + 50 / 60)
      const atEnd = fixAt(532_002, 50 + 40 / 60)
      for (const env of [fixAt(532_000, 20), atEnd, afterEnd, exact]) await deliver(stamp(env), ports)
      expect(exact.meta.durationMin).toBe(31)

      await deliver(stamp(del(532_030, tripId, afterEnd.eventId)), ports)
      expect((await readTrip(h, tripId)).stays).toHaveLength(1)
      await deliver(stamp(del(532_031, tripId, atEnd.eventId)), ports)
      expect((await readTrip(h, tripId)).stays).toEqual([])
    })

    it('a stay stored without endT matches by its rounded duration', async () => {
      const tripId = 'test-stay-rounded'
      const ports = h.makePorts()
      const fixAt = (n: number, minute: number) =>
        makeEnvelope({
          eventId: eid(n),
          type: 'location_stream',
          tripId,
          createdAt: at(minute),
          meta: { lat: 44.3, lon: -68.2 },
        })
      const legacy = (n: number, startMin: number) =>
        stayAt(n, tripId, startMin, startMin + 31, { meta: { lat: 44.3, lon: -68.2, durationMin: 31 } })
      const inside = fixAt(533_001, 51)
      const outside = fixAt(533_002, 200 + 31 + 1 / 60)
      const events = [fixAt(533_000, 20), inside, outside, legacy(533_020, 20), legacy(533_021, 200)]
      for (const env of events) await deliver(stamp(env), ports)
      expect((await readTrip(h, tripId)).stays.map((stay) => stay.endT)).toEqual([null, null])

      await deliver(stamp(del(533_030, tripId, inside.eventId)), ports)
      await deliver(stamp(del(533_031, tripId, outside.eventId)), ports)
      expect((await readTrip(h, tripId)).stays.map((stay) => stay.id)).toEqual([eid(533_021)])
      // the rule on arrival reads the same window
      expect(await deliver(stamp(legacy(533_020, 20)), ports)).toBe('ignored')
      expect(await deliver(stamp(legacy(533_021, 200)), ports)).toBe('graphed')
    })

    it('removes the day when the stay was the last event on it', async () => {
      const build = (idBase: number, tripId: string) => {
        const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
          makeEnvelope({ eventId: eid(idBase + n), type, tripId, createdAt: at(minute), text: null, ...over })
        return {
          tripId,
          idBase,
          others: [
            event(0, 'trip_start', 0, { text: 'Maine' }),
            event(1, 'note', 10, { text: 'day one' }),
            event(2, 'note', 48 * 60, { text: 'day three' }),
          ],
          // the only capture of day two, and the stay around it
          deleted: event(3, 'location', 24 * 60, { meta: { lat: 44.3, lon: -68.2 } }),
          stay: stayAt(idBase + 20, tripId, 24 * 60, 24 * 60 + 30),
        }
      }
      const s = build(534_000, 'test-stay-day')
      const reference = build(534_500, 'test-stay-day-ref')
      const refPorts = h.makePorts()
      for (const env of reference.others) await writeEnvelope(stamp(env), refPorts)

      const ports = h.makePorts()
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports)
      expect((await readTrip(h, s.tripId)).days.map((day) => day.date)).toEqual([
        '2026-06-07',
        '2026-06-08',
        '2026-06-09',
      ])
      await deliver(stamp(del(534_030, s.tripId, s.deleted.eventId)), ports)

      const got = await readTrip(h, s.tripId)
      expect(got.days.map((day) => day.date)).toEqual(['2026-06-07', '2026-06-09'])
      expect(got.dayChain).toEqual([{ a: '2026-06-07', b: '2026-06-09' }])
      expect(await stateOf(s, ports)).toEqual(await stateOf(reference, refPorts))
    })

    it('removes a day that held nothing but the stay', async () => {
      // A stay has no offset of its own. One that arrives before its trip's
      // first event is filed under its UTC date, which here no capture is on.
      const tripId = 'test-stay-lone-day'
      const ports = h.makePorts()
      const evening = 8 * 60 // 01:00 UTC on the 8th, 18:00 on the 7th where the trip is
      const fix = makeEnvelope({
        eventId: eid(535_001),
        type: 'location',
        tripId,
        createdAt: at(evening),
        meta: { lat: 44.3, lon: -68.2 },
      })
      await deliver(stamp(stayAt(535_020, tripId, evening, evening + 30)), ports)
      await deliver(stamp(makeEnvelope({ eventId: eid(535_000), type: 'trip_start', tripId, createdAt: at(0), text: 'Maine' })), ports)
      await deliver(stamp(fix), ports)
      expect((await readTrip(h, tripId)).days.map((day) => day.date)).toEqual(['2026-06-07', '2026-06-08'])

      await deliver(stamp(del(535_030, tripId, fix.eventId)), ports)
      const got = await readTrip(h, tripId)
      expect(got.days.map((day) => day.date)).toEqual(['2026-06-07'])
      expect(got.dayChain).toEqual([])
      expect(got.events.map((event) => event.id)).toEqual([eid(535_000)])
    })

    it('untripped stays follow the same rule, apart from every trip', async () => {
      const ports = h.makePorts()
      const far = UNTRIPPED_FROM
      const tripId = 'test-stay-beside-untripped'
      const fixAt = (n: number, trip: string | null, minute: number) =>
        makeEnvelope({
          eventId: eid(n),
          type: 'location',
          tripId: trip,
          createdAt: at(far + minute),
          meta: { lat: 44.3, lon: -68.2 },
        })
      const first = fixAt(536_000, null, 10)
      const second = fixAt(536_001, null, 100)
      const inTrip = fixAt(536_002, tripId, 500)
      const around = {
        first: stayAt(536_020, null, far, far + 30),
        second: stayAt(536_021, null, far + 90, far + 120),
        firstButInTrip: stayAt(536_022, tripId, far, far + 30),
        inTrip: stayAt(536_023, tripId, far + 490, far + 520),
        inTripButUntripped: stayAt(536_024, null, far + 490, far + 520),
      }
      const idOf = (stay: Envelope) => stay.eventId
      const present = async () =>
        (
          await h.graph.read(
            `MATCH (s:Stay) WHERE s.eventId IN $ids WITH s ORDER BY s.eventId RETURN s.eventId AS id`,
            { ids: Object.values(around).map(idOf) },
          )
        ).map((row) => row.id)

      // fix, stay, delete
      for (const env of [first, inTrip, ...Object.values(around)]) await deliver(stamp(env), ports)
      expect(await present()).toEqual(Object.values(around).map(idOf))
      await deliver(stamp(del(536_030, null, first.eventId)), ports)
      expect(await present()).toEqual(
        [around.second, around.firstButInTrip, around.inTrip, around.inTripButUntripped].map(idOf),
      )
      expect(await ports.revisions.get(null, first.eventId)).toEqual({ deleted: true, fixT: tOf(first) })
      expect(await ports.revisions.get(tripId, first.eventId)).toBeUndefined()
      expect(await deliver(stamp(around.first), ports)).toBe('ignored')

      // delete, then the fix, with the stay already stored
      await deliver(stamp(del(536_031, null, second.eventId)), ports)
      expect(await present()).toContain(idOf(around.second))
      expect(await deliver(stamp(second), ports)).toBe('ignored')
      expect(await present()).toEqual(
        [around.firstButInTrip, around.inTrip, around.inTripButUntripped].map(idOf),
      )
      expect(await deliver(stamp(around.second), ports)).toBe('ignored')

      // a deleted fix of the trip takes the trip's stay and leaves the untripped one
      await deliver(stamp(del(536_032, tripId, inTrip.eventId)), ports)
      expect(await present()).toEqual([around.firstButInTrip, around.inTripButUntripped].map(idOf))

      await h.graph.transaction((run) =>
        run(`MATCH (e:Event) WHERE e.eventId IN $ids DETACH DELETE e`, {
          ids: [idOf(around.inTripButUntripped)],
        }),
      )
    })

    /** Ports that read the ledger the way a version without capture times did. */
    const hidingFixTimes = (ports: Ports): WriterPorts => ({
      ...ports,
      revisions: {
        ...ports.revisions,
        recordDeletedFix: async () => {},
        list: async (tripId) =>
          new Map(
            [...(await ports.revisions.list(tripId))].map(([id, { fixT: _fixT, ...rest }]) => [id, rest]),
          ),
      },
    })

    it('logs each stay it removes, with the event that removed it', async () => {
      const removals: unknown[] = []
      const log: Logger = {
        debug: () => {},
        info: (msg, fields) => {
          if (msg === 'stays removed') removals.push(fields)
        },
        warn: () => {},
        error: () => {},
      }
      const removal = (env: Envelope, stays: Envelope[], fixT?: number) => ({
        tripId: env.tripId,
        eventId: env.eventId,
        ...(fixT === undefined ? {} : { fixT }),
        stayIds: stays.map((stay) => stay.eventId),
      })

      // the delete of a fix inside a stored stay
      const s = stop(537_000)
      const ports = h.makePorts()
      const logging = { ...ports, log }
      for (const env of [...s.others, s.deleted, s.stay]) await deliver(stamp(env), ports, logging)
      expect(removals).toEqual([])
      await deliver(stamp(s.deletion), ports, logging)
      expect(removals).toEqual([removal(s.deleted, [s.stay], tOf(s.deleted))])
      // a stay dropped before it is stored removes nothing
      expect(await deliver(stamp(s.stay), ports, logging)).toBe('ignored')
      expect(removals).toHaveLength(1)
      // a stay stored by a writer that could not see the capture time, then delivered again
      expect(await deliver(stamp(s.stay), ports, hidingFixTimes(ports))).toBe('graphed')
      expect(await deliver(stamp(s.stay), ports, logging)).toBe('ignored')
      expect(removals.slice(1)).toEqual([removal(s.stay, [s.stay])])

      // the deleted fix arriving after its delete
      const late = stop(538_000)
      const latePorts = h.makePorts()
      for (const env of [...late.others, late.stay, late.deletion]) await deliver(stamp(env), latePorts)
      expect(await deliver(stamp(late.deleted), latePorts, { ...latePorts, log })).toBe('ignored')
      expect(removals.slice(2)).toEqual([removal(late.deleted, [late.stay], tOf(late.deleted))])
    })

    describe('handled at the same moment as the delete, by the other Kafka trigger', () => {
      /** Ports whose n-th read of the trip's revisions lets `between` run first or afterwards. */
      const interleaved = (
        ports: Ports,
        nth: number,
        when: 'before' | 'after',
        between: () => Promise<unknown>,
      ): WriterPorts => {
        let reads = 0
        return {
          ...ports,
          revisions: {
            ...ports.revisions,
            list: async (tripId) => {
              reads += 1
              if (reads === nth && when === 'before') await between()
              const revisions = await ports.revisions.list(tripId)
              if (reads === nth && when === 'after') await between()
              return revisions
            },
          },
        }
      }

      it.each([
        ['after the stay looked for deleted fixes and before it was stored', 1, 'after'],
        ['after the stay was stored and before it looked again', 2, 'before'],
      ] as const)('the delete is handled %s', async (name, nth, when) => {
        const s = stop(540_000 + nth * 1000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, s.deleted]) await deliver(stamp(env), ports)
        const racing = interleaved(ports, nth, when, () => writeEnvelope(stamp(s.deletion), ports))
        expect(await deliver(stamp(s.stay), ports, racing)).toBe('ignored')
        await expectSameAsReference(s, ports, ref)
      })

      it.each([
        ['after the stay looked for deleted fixes and before it was stored', 1, 'after'],
        ['after the stay was stored and before it looked again', 2, 'before'],
      ] as const)('an untripped stay: the delete is handled %s', async (name, nth, when) => {
        const base = 546_000 + nth * 100
        const start = UNTRIPPED_FROM + nth * 1000
        const fix = makeEnvelope({
          eventId: eid(base),
          type: 'location',
          createdAt: at(start + 10),
          meta: { lat: 44.3, lon: -68.2 },
        })
        const stay = stayAt(base + 20, null, start, start + 30)
        const ports = h.makePorts()
        await deliver(stamp(fix), ports)
        const racing = interleaved(ports, nth, when, () =>
          writeEnvelope(stamp(del(base + 30, null, fix.eventId)), ports),
        )
        expect(await deliver(stamp(stay), ports, racing)).toBe('ignored')
        const left = await h.graph.read(`MATCH (e:Event) WHERE e.eventId IN $ids RETURN e.eventId AS id`, {
          ids: [fix.eventId, stay.eventId],
        })
        expect(left).toEqual([])
        expect(await ports.revisions.get(null, fix.eventId)).toEqual({ deleted: true, fixT: tOf(fix) })
      })

      it('the stay is stored while the delete is being applied', async () => {
        const s = stop(543_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, s.deleted]) await deliver(stamp(env), ports)
        // the stay commits after the delete read its target and before the capture time is in the ledger
        const racing: WriterPorts = {
          ...ports,
          revisions: {
            ...ports.revisions,
            recordDeletedFix: async (tripId, eventId, t) => {
              expect(await deliver(stamp(s.stay), ports)).toBe('graphed')
              await ports.revisions.recordDeletedFix(tripId, eventId, t)
            },
          },
        }
        await writeEnvelope(stamp(s.deletion), racing)
        await expectSameAsReference(s, ports, ref)
      })

      it('a crash after the stay was stored is repaired when the stay is delivered again', async () => {
        const s = stop(544_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        for (const env of [...s.others, s.deleted]) await deliver(stamp(env), ports)
        // The delete finds no stay yet. The stay is then stored, and its
        // Lambda dies before it looks for deleted fixes a second time.
        let reads = 0
        const dying: WriterPorts = {
          ...ports,
          revisions: {
            ...ports.revisions,
            list: async (tripId) => {
              reads += 1
              if (reads === 2) throw new Error('crash')
              const revisions = await ports.revisions.list(tripId)
              await writeEnvelope(stamp(s.deletion), ports)
              return revisions
            },
          },
        }
        const stay = stamp(s.stay)
        await expect(writeEnvelope(stay, dying)).rejects.toThrow('crash')
        expect((await readTrip(h, s.tripId)).stays).toHaveLength(1)
        expect(await deliver(stay, ports)).toBe('ignored')
        await expectSameAsReference(s, ports, ref)
      })

      it('a redelivered delete removes a stay that is still behind its fix', async () => {
        const s = stop(545_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        const deletion = stamp(s.deletion)
        for (const env of [...s.others, s.deleted].map(stamp)) await deliver(env, ports)
        await deliver(deletion, ports)
        // a stay stored by a writer that could not see the capture time
        expect(await deliver(stamp(s.stay), ports, hidingFixTimes(ports))).toBe('graphed')
        expect((await readTrip(h, s.tripId)).stays).toHaveLength(1)

        ports.ledger.graphed.delete(deletion.eventId)
        expect(await writeEnvelope(deletion, ports)).toBe('graphed')
        await expectSameAsReference(s, ports, ref)
      })
    })

    describe('just replay --reset', () => {
      /** Clear the markers, the chain positions and the counts, as `prepareLedger` does. */
      const reset = async (tripId: string, ports: Ports) => {
        const state = await ports.ledger.getTripState(tripId)
        ports.ledger.graphed.clear()
        ports.ledger.counts.clear()
        const kept = Object.entries(state ?? { tripId }).filter(
          ([key]) => !/^(first|last)(Event|Geo)/.test(key),
        )
        ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)
      }
      const loseGraph = (tripId: string) =>
        h.graph.transaction(async (run) => {
          await run(`MATCH (t:Trip {tripId:$tripId})-[:INCLUDES|COVERS]->(n) DETACH DELETE n`, { tripId })
          await run(`MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t`, { tripId })
        })

      /** What the archive holds, in receipt order. A stay is absent from it. */
      const archiveOf = (s: Stop) =>
        shuffled([...s.others, s.deleted, s.deletion], seededRandom(7)).map(stamp)

      /** The events as the writer sees them, with the stay from Flink arriving before `position`. */
      const withStayAt = (archive: Envelope[], stay: Envelope, position: number) => [
        ...archive.slice(0, position),
        stay,
        ...archive.slice(position),
      ]

      /** Flink reports the stay on another topic, so it can land anywhere among the replayed events. */
      const stayPositions = (archive: Envelope[], s: Stop) => {
        const fixAt = archive.findIndex((env) => env.eventId === s.deleted.eventId)
        const deleteAt = archive.findIndex((env) => env.eventId === s.deletion.eventId)
        return [...new Set([0, fixAt, fixAt + 1, deleteAt, deleteAt + 1, archive.length])]
      }

      const cases = [
        ['the graph kept and Flink stopped', false, false],
        ['the graph kept and Flink running', false, true],
        ['the graph lost and Flink stopped', true, false],
        ['the graph lost and Flink running', true, true],
      ] as const

      it.each(cases)('with %s, the trip comes back without the stay', async (name, lost, flink) => {
        const base = 550_000 + cases.findIndex(([n]) => n === name) * 10_000
        const positions = flink ? stayPositions(archiveOf(stop(base)), stop(base)) : [undefined]
        for (const [i, position] of positions.entries()) {
          const s = stop(base + i * 600, `test-stay-replay-${base + i * 600}`)
          const ref = await referenceFor(s)
          const ports = h.makePorts()
          const archive = archiveOf(s)
          for (const env of withStayAt(archive, stamp(s.stay), 9)) await deliver(env, ports)

          if (lost) await loseGraph(s.tripId)
          await reset(s.tripId, ports)
          const again =
            position === undefined ? archive : withStayAt(archive, stamp(s.stay), position)
          for (const env of again) await deliver(env, ports)
          await expectSameAsReference(s, ports, ref)
        }
      })

      it.each([
        ['Flink stopped', false],
        ['Flink running', true],
      ] as const)('after the ledger was lost, with %s', async (name, flink) => {
        const base = flink ? 600_000 : 590_000
        const positions = flink ? stayPositions(archiveOf(stop(base)), stop(base)) : [undefined]
        for (const [i, position] of positions.entries()) {
          const s = stop(base + i * 600, `test-stay-ledger-lost-${base + i * 600}`)
          const ref = await referenceFor(s)
          const archive = archiveOf(s)
          const before = h.makePorts()
          for (const env of withStayAt(archive, stamp(s.stay), 9)) await deliver(env, before)

          // a new table: the replay records the archived deletes before it sends anything
          const ports = h.makePorts()
          for (const env of archive) await ports.revisions.record(env)
          expect(await ports.revisions.get(s.tripId, s.deleted.eventId)).toEqual({ deleted: true })
          const again =
            position === undefined ? archive : withStayAt(archive, stamp(s.stay), position)
          for (const env of again) await deliver(env, ports)

          expect(await ports.revisions.get(s.tripId, s.deleted.eventId)).toEqual({
            deleted: true,
            fixT: tOf(s.deleted),
          })
          await expectSameAsReference(s, ports, ref)
        }
      })

      it('removes a stay that an earlier version left behind a deleted fix', async () => {
        const s = stop(610_000)
        const ref = await referenceFor(s)
        const ports = h.makePorts()
        const archive = [...s.others, s.deleted, s.deletion].map(stamp)
        // that version removed the fix, recorded no capture time and kept the stay
        const earlier = hidingFixTimes(ports)
        for (const env of [...archive, stamp(s.stay)]) await deliver(env, ports, earlier)
        expect(await ports.revisions.get(s.tripId, s.deleted.eventId)).toEqual({ deleted: true })
        expect((await readTrip(h, s.tripId)).stays).toHaveLength(1)

        await reset(s.tripId, ports)
        for (const env of archive) await deliver(env, ports)
        // The reset cleared the count of a stay that the replay does not send
        // again, so removing it takes the count below zero. Nothing reads it.
        expect(ports.ledger.counts.get(`${s.tripId}/Stay`)).toBe(-1)
        ports.ledger.counts.delete(`${s.tripId}/Stay`)
        await expectSameAsReference(s, ports, ref)
      })
    })
  })
})
