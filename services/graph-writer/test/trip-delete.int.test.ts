import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newSeq, type Envelope, type GraphClient, type Logger, type RunFn } from '@wos/shared'
import { TRIP_REMOVAL_BATCH } from '../src/revise.js'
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
const BASE = Date.UTC(2026, 7, 10, 15, 0, 0)
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString()

/** Trips of this file share the prefix, so a run against an external database can remove them. */
const PREFIX = 'test-del-'

describe.skipIf(!dockerUp && !external)('trip_delete in the graph', () => {
  let h: Harness
  const untrippedIds: string[] = []
  beforeAll(async () => {
    h = await startHarness()
  })
  afterAll(async () => {
    if (h && external) {
      await h.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip) WHERE t.tripId STARTS WITH $prefix
           OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n) DETACH DELETE n, t`,
          { prefix: PREFIX },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, { prefix: PREFIX })
        await run(`MATCH (e:Event) WHERE e.eventId IN $ids DETACH DELETE e`, { ids: untrippedIds })
      })
    }
    await h?.stop()
  })

  type Ports = ReturnType<Harness['makePorts']>

  let receipt = 0
  const stamp = (env: Envelope): Envelope => ({
    ...env,
    seq: newSeq(1_790_000_000_000 + (receipt += 1) * 1000),
  })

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

  const edit = (n: number, tripId: string, target: string, text: string) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_edit',
      tripId,
      createdAt: at(5000),
      text,
      meta: { targetEventId: target },
    })
  const del = (n: number, tripId: string, target: string) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_delete',
      tripId,
      createdAt: at(5001),
      meta: { targetEventId: target },
    })
  /** An edit that leaves the text and gives the target a new time (minutes from BASE) and place. */
  const move = (n: number, tripId: string, target: string, minute: number, place: { lat: number; lon: number }) =>
    makeEnvelope({
      eventId: eid(n),
      type: 'event_edit',
      tripId,
      createdAt: at(5002),
      text: null,
      meta: { targetEventId: target, newCreatedAt: at(minute), place },
    })

  /** Two local days: fixes, a located photo, notes, a summary, the end, a stay, and the trip's delete. */
  const tripOf = (idBase: number, tripId = `${PREFIX}${idBase}`) => {
    const id = (n: number) => eid(idBase + n)
    const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: id(n), type, tripId, createdAt: at(minute), text: null, ...over })
    const fix = (n: number, minute: number) =>
      event(n, 'location_stream', minute, {
        meta: { lat: 44.3 + n * 0.0002, lon: -68.2 - n * 0.0001 },
      })
    const events = [
      event(0, 'trip_start', 0, { text: 'Maine' }),
      fix(1, 2),
      fix(2, 20),
      event(3, 'note', 27, { text: 'coffee' }),
      event(4, 'photo', 40, { text: 'harbor', meta: { lat: 44.3004, lon: -68.2003 } }),
      fix(5, 50),
      fix(6, 52),
      event(7, 'note', 24 * 60 + 5, { text: 'next morning' }),
      fix(8, 24 * 60 + 10),
      event(9, 'trip_summary', 24 * 60 + 30, { text: 'Two good days' }),
      event(10, 'trip_end', 24 * 60 + 31),
    ]
    const stay = makeEnvelope({
      eventId: id(20),
      type: 'stay',
      tripId,
      createdAt: at(20),
      tzOffsetMin: null,
      meta: { lat: 44.3004, lon: -68.2004, start: at(20), end: at(50), durationMin: 30 },
    })
    const deletion = makeEnvelope({ eventId: id(30), type: 'trip_delete', tripId, createdAt: at(3 * 24 * 60) })
    return { tripId, id, event, events, stay, deletion, captured: [...events, stay] }
  }
  type Trip = ReturnType<typeof tripOf>

  /** What the graph still holds of a trip: its node, its days, and any of its events, with their trip or without. */
  const traceOf = async (s: Pick<Trip, 'tripId' | 'captured'>, more: Envelope[] = []) => ({
    trip: (
      await h.graph.read(`MATCH (t:Trip {tripId:$tripId}) RETURN t.tripId AS id`, { tripId: s.tripId })
    ).map((r) => r.id),
    days: (
      await h.graph.read(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix RETURN d.key AS key ORDER BY key`, {
        prefix: `${s.tripId}#`,
      })
    ).map((r) => r.key),
    events: (
      await h.graph.read(`MATCH (e:Event) WHERE e.eventId IN $ids RETURN e.eventId AS id ORDER BY id`, {
        ids: [...s.captured, ...more].map((env) => env.eventId),
      })
    ).map((r) => r.id),
  })
  const GONE = { trip: [], days: [], events: [] }

  /** Everything the writer keeps for a trip: its node, what hangs off it, and every edge between them. */
  const snapshotOf = (tripId: string) =>
    h.graph.read(
      `MATCH (t:Trip {tripId:$tripId})
       OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n)
       WITH t, collect(n) AS attached
       UNWIND attached + [t] AS a
       OPTIONAL MATCH (a)-[r]->(b) WHERE b IN attached OR b = t
       WITH a, r, b,
            coalesce(a.eventId, a.key, a.tripId) AS aId,
            coalesce(b.eventId, b.key, b.tripId) AS bId
       ORDER BY aId, type(r), bId
       RETURN aId, properties(a) AS props, type(r) AS edge, properties(r) AS edgeProps, bId`,
      { tripId },
    )

  const pointersOf = (state: TripState | undefined) =>
    Object.keys(state ?? {}).filter((key) => /^(first|last)(Event|Geo)/.test(key))

  /** Another graph client over the same database, with hooks around each transaction. */
  const graphWith = (around: {
    before?: (n: number) => Promise<void>
    after?: (n: number) => Promise<void>
  }): GraphClient => {
    let n = 0
    return {
      read: (cypher, params) => h.graph.read(cypher, params),
      close: () => h.graph.close(),
      async transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T> {
        const index = (n += 1)
        await around.before?.(index)
        const result = await h.graph.transaction(fn)
        await around.after?.(index)
        return result
      },
    }
  }

  /**
   * A trip of `fixes` located captures over several days, written straight
   * into the graph in the writer's shape: through the writer it would take
   * minutes. Returns the ids of its events.
   */
  const bulkTrip = async (tripId: string, idBase: number, fixes: number): Promise<string[]> => {
    const rows = Array.from({ length: fixes }, (_, i) => {
      const t = BASE + i * 5 * 60_000
      return {
        eventId: eid(idBase + i),
        t,
        day: new Date(t - 7 * 3_600_000).toISOString().slice(0, 10),
        lat: 44 + i * 0.00001,
        lon: -68,
      }
    })
    const ids = rows.map((row) => row.eventId)
    await h.graph.transaction(async (run) => {
      await run(`MERGE (:Trip {tripId:$tripId})`, { tripId })
      await run(
        `UNWIND $rows AS row
         MATCH (t:Trip {tripId:$tripId})
         MERGE (d:Day {key: $tripId + '#' + row.day}) ON CREATE SET d.date = row.day
         MERGE (t)-[:COVERS]->(d)
         CREATE (e:Event:Location:Geo {eventId: row.eventId, type: 'location_stream', t: row.t, lat: row.lat, lon: row.lon})
         CREATE (t)-[:INCLUDES]->(e)
         CREATE (e)-[:ON]->(d)`,
        { tripId, rows },
      )
      await run(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WITH t, e ORDER BY e.t
         WITH t, collect(e) AS chain
         WITH t, chain, chain[0] AS first
         CREATE (t)-[:FIRST]->(first)
         WITH chain
         UNWIND range(1, size(chain) - 1) AS i
         WITH chain[i - 1] AS a, chain[i] AS b
         CREATE (a)-[:NEXT {dtSec: 300}]->(b), (a)-[:TRACK {dtSec: 300, meters: 1.1}]->(b)`,
        { tripId },
      )
    })
    return ids
  }

  it('duplicate delivery changes nothing', async () => {
    const s = tripOf(800_000)
    const other = tripOf(800_100)
    const ports = h.makePorts()
    for (const env of [...s.events, s.stay, ...other.captured]) await deliver(stamp(env), ports)
    const deletion = stamp(s.deletion)
    expect(await deliver(deletion, ports)).toBe('graphed')
    const graphAfter = { deleted: await traceOf(s), other: await snapshotOf(other.tripId) }
    const stateAfter = await ports.ledger.getTripState(s.tripId)
    expect(graphAfter.deleted).toEqual(GONE)
    expect(stateAfter?.deletedAt).toBe(s.deletion.createdAt)

    // the same record again
    expect(await deliver(deletion, ports)).toBe('duplicate')
    // after a crash that lost its graphed marker, or with no ledger row to hold one
    ports.ledger.graphed.delete(deletion.eventId)
    expect(await deliver(deletion, ports)).toBe('graphed')
    // a second trip_delete of the same trip, with its own eventId and a later time
    const second = makeEnvelope({ ...s.deletion, eventId: s.id(31), createdAt: at(4 * 24 * 60) })
    expect(await deliver(stamp(second), ports)).toBe('graphed')

    expect({ deleted: await traceOf(s), other: await snapshotOf(other.tripId) }).toEqual(graphAfter)
    expect(await ports.ledger.getTripState(s.tripId)).toEqual(stateAfter)
  })

  it('removes the trip, its events, days and stays, and leaves other trips and untripped events', async () => {
    const s = tripOf(801_000)
    const other = tripOf(801_100)
    const untripped = [
      makeEnvelope({ eventId: eid(801_200), type: 'note', text: 'stray', createdAt: at(30) }),
      makeEnvelope({ eventId: eid(801_201), type: 'location', createdAt: at(31), meta: { lat: 44.3, lon: -68.2 } }),
    ]
    untrippedIds.push(...untripped.map((env) => env.eventId))
    const removals: unknown[] = []
    const log: Logger = {
      debug: () => {},
      info: (msg, fields) => {
        if (msg === 'trip removed') removals.push(fields)
      },
      warn: () => {},
      error: () => {},
    }
    const ports = h.makePorts()
    for (const env of [...s.captured, ...untripped, ...other.captured]) await deliver(stamp(env), ports)
    const before = await traceOf(s)
    expect(before.trip).toEqual([s.tripId])
    expect(before.events).toHaveLength(s.captured.length)
    expect(before.days).toHaveLength(2)
    const otherBefore = await snapshotOf(other.tripId)
    const otherState = await ports.ledger.getTripState(other.tripId)

    expect(await deliver(stamp(s.deletion), ports, { ...ports, log })).toBe('graphed')

    expect(await traceOf(s)).toEqual(GONE)
    expect(await snapshotOf(other.tripId)).toEqual(otherBefore)
    expect(await ports.ledger.getTripState(other.tripId)).toEqual(otherState)
    const strays = await h.graph.read(
      `MATCH (e:Event) WHERE e.eventId IN $ids
       OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
       RETURN e.eventId AS id, t IS NULL AS untripped ORDER BY id`,
      { ids: untrippedIds.slice(-2) },
    )
    expect(strays).toEqual(untripped.map((env) => ({ id: env.eventId, untripped: true })))

    const state = await ports.ledger.getTripState(s.tripId)
    expect(state).toMatchObject({ tripId: s.tripId, deletedAt: s.deletion.createdAt })
    expect(pointersOf(state)).toEqual([])
    expect(state?.summary).toBeUndefined()
    expect(ports.ledger.graphed.has(s.deletion.eventId)).toBe(true)
    // the trip node, eleven events, the stay and two days
    expect(removals).toEqual([{ tripId: s.tripId, eventId: s.deletion.eventId, nodes: 15 }])
  })

  it(`removes a trip larger than one batch, at most ${TRIP_REMOVAL_BATCH} nodes per transaction`, async () => {
    const tripId = `${PREFIX}large`
    const fixes = 2 * TRIP_REMOVAL_BATCH + 500
    const ids = await bulkTrip(tripId, 850_000, fixes)
    const held = async () => {
      const [row] = await h.graph.read(
        `OPTIONAL MATCH (t:Trip {tripId:$tripId})
         OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n)
         RETURN count(DISTINCT t) + count(DISTINCT n) AS held`,
        { tripId },
      )
      return row!.held as number
    }
    const total = await held()
    expect(total).toBeGreaterThan(fixes + 1)

    const removed: number[] = []
    let heldBefore = total
    const ports = h.makePorts()
    const measured: WriterPorts = {
      ...ports,
      graph: graphWith({
        after: async () => {
          const now = await held()
          removed.push(heldBefore - now)
          heldBefore = now
        },
      }),
    }
    const deletion = makeEnvelope({ eventId: eid(849_999), type: 'trip_delete', tripId, createdAt: at(20_000) })
    expect(await writeEnvelope(stamp(deletion), measured)).toBe('graphed')

    expect(removed.length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...removed)).toBeLessThanOrEqual(TRIP_REMOVAL_BATCH)
    expect(removed.reduce((sum, n) => sum + n, 0)).toBe(total)
    expect(await traceOf({ tripId, captured: ids.map((eventId) => makeEnvelope({ eventId })) })).toEqual(GONE)
  })

  it('a crash between two batches is repaired by the redelivery, and no event is left without its trip', async () => {
    const tripId = `${PREFIX}crash-between`
    const ids = await bulkTrip(tripId, 860_000, TRIP_REMOVAL_BATCH + 300)
    const captured = ids.map((eventId) => makeEnvelope({ eventId }))
    const ports = h.makePorts()
    const crashing: WriterPorts = {
      ...ports,
      graph: graphWith({
        before: async (n) => {
          if (n === 2) throw new Error('crash')
        },
      }),
    }
    const deletion = stamp(
      makeEnvelope({ eventId: eid(859_999), type: 'trip_delete', tripId, createdAt: at(20_000) }),
    )
    await expect(writeEnvelope(deletion, crashing)).rejects.toThrow('crash')

    // The first batch is gone. The rest still hangs off the trip, which the tombstone already hides.
    expect((await ports.ledger.getTripState(tripId))?.deletedAt).toBe(deletion.createdAt)
    expect(ports.ledger.graphed.has(deletion.eventId)).toBe(false)
    const [left] = await h.graph.read(
      `MATCH (e:Event) WHERE e.eventId IN $ids
       OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
       RETURN count(e) AS events, count(t) AS tripped`,
      { ids },
    )
    expect(left!.events).toBeGreaterThan(0)
    expect(left!.events).toBeLessThan(ids.length)
    expect(left!.tripped).toBe(left!.events)
    // an event of the trip that arrives in between is ignored
    const late = makeEnvelope({ eventId: eid(859_998), type: 'note', tripId, text: 'late', createdAt: at(30) })
    expect(await deliver(stamp(late), ports)).toBe('ignored')

    expect(await writeEnvelope(deletion, ports)).toBe('graphed')
    expect(await traceOf({ tripId, captured }, [late])).toEqual(GONE)
  })

  it('a crash after the removal is repaired by the redelivery', async () => {
    const s = tripOf(802_000)
    const ports = h.makePorts()
    for (const env of s.captured) await deliver(stamp(env), ports)
    const deletion = stamp(s.deletion)
    const broken: WriterPorts = {
      ...ports,
      ledger: {
        ...ports.ledger,
        replaceRecomputed: async () => {
          throw new Error('crash')
        },
      },
    }
    await expect(writeEnvelope(deletion, broken)).rejects.toThrow('crash')
    expect(await traceOf(s)).toEqual(GONE)
    expect(pointersOf(await ports.ledger.getTripState(s.tripId))).not.toEqual([])

    expect(await writeEnvelope(deletion, ports)).toBe('graphed')
    expect(pointersOf(await ports.ledger.getTripState(s.tripId))).toEqual([])
    expect(await traceOf(s)).toEqual(GONE)
  })

  it('ignores every event, edit and stay of the trip that arrives after the delete', async () => {
    const s = tripOf(803_000)
    const ports = h.makePorts()
    const early = s.events.slice(1, 4)
    for (const env of early) await deliver(stamp(env), ports)
    expect(await deliver(stamp(s.deletion), ports)).toBe('graphed')
    const stateAfter = await ports.ledger.getTripState(s.tripId)
    const countsAfter = new Map(ports.ledger.counts)

    const ask = s.event(40, 'note', 24 * 60 + 40, { text: '@bot what was that island?' })
    const late = [
      // the trip_start, which the outbox held back, sent with "Publish while live" off: no hold is stored
      { ...s.events[0]!, meta: { publishWhileLive: false } },
      ...s.events.slice(4),
      s.stay,
      ask,
      edit(803_041, s.tripId, s.id(3), 'better coffee'),
      del(803_042, s.tripId, s.id(2)),
    ]
    for (const env of late) expect(await deliver(stamp(env), ports)).toBe('ignored')

    expect(await traceOf(s, [ask])).toEqual(GONE)
    expect(ports.botJobs).toEqual([])
    expect(await ports.ledger.getTripState(s.tripId)).toEqual(stateAfter)
    expect(ports.ledger.counts).toEqual(countsAfter)
    for (const env of late.filter((env) => env.type !== 'stay')) {
      expect(ports.ledger.graphed.has(env.eventId)).toBe(true)
    }
  })

  it('ignores a new time or place for an event of the trip, and an event whose move came before the delete', async () => {
    const s = tripOf(803_500)
    const ports = h.makePorts()
    for (const env of s.events.slice(0, 4)) await deliver(stamp(env), ports)
    const harbor = { lat: 44.31, lon: -68.21 }
    // the API stores an edit before it reaches Kafka, so the photo it moves finds it when it arrives
    const early = stamp(move(803_541, s.tripId, s.id(4), 30, harbor))
    await ports.revisions.record(early)
    expect(await deliver(stamp(s.deletion), ports)).toBe('graphed')
    const stateAfter = await ports.ledger.getTripState(s.tripId)
    const countsAfter = new Map(ports.ledger.counts)

    const late = [
      move(803_542, s.tripId, s.id(3), 45, harbor), // the note, which the delete removed
      s.events[4]!, // the photo, still where it was captured
      early,
    ]
    for (const env of late) expect(await deliver(stamp(env), ports)).toBe('ignored')

    expect(await traceOf(s)).toEqual(GONE)
    expect(await ports.ledger.getTripState(s.tripId)).toEqual(stateAfter)
    expect(ports.ledger.counts).toEqual(countsAfter)
  })

  it('a trip whose every event arrives after the delete never reaches the graph', async () => {
    const s = tripOf(804_000)
    const ports = h.makePorts()
    // a trip the ledger has not seen
    expect(await deliver(stamp(s.deletion), ports)).toBe('graphed')
    expect(await ports.ledger.getTripState(s.tripId)).toMatchObject({ deletedAt: s.deletion.createdAt })
    for (const env of shuffled(s.captured, seededRandom(5))) {
      expect(await deliver(stamp(env), ports)).toBe('ignored')
    }
    expect(await traceOf(s)).toEqual(GONE)
  })

  describe('a stay handled at the same moment as the delete, by the other Kafka trigger', () => {
    /** Ports that run `between` after the stay's n-th read of the trip's ledger row. */
    const afterRead = (ports: Ports, nth: number, between: () => Promise<unknown>): WriterPorts => {
      let reads = 0
      return {
        ...ports,
        ledger: {
          ...ports.ledger,
          getTripState: async (tripId) => {
            const state = await ports.ledger.getTripState(tripId)
            if ((reads += 1) === nth) await between()
            return state
          },
        },
      }
    }

    it('the delete is handled after the stay read the trip and before the stay was stored', async () => {
      const s = tripOf(805_000)
      const ports = h.makePorts()
      for (const env of s.events) await deliver(stamp(env), ports)
      const racing = afterRead(ports, 1, () => writeEnvelope(stamp(s.deletion), ports))
      // the stay's transaction brings the :Trip node back, and its second read removes it
      expect(await deliver(stamp(s.stay), ports, racing)).toBe('ignored')
      expect(await traceOf(s)).toEqual(GONE)
    })

    it('the delete is handled after the stay was stored', async () => {
      const s = tripOf(806_000)
      const ports = h.makePorts()
      for (const env of s.events) await deliver(stamp(env), ports)
      const racing: WriterPorts = {
        ...ports,
        graph: graphWith({
          after: async (n) => {
            if (n === 1) expect(await writeEnvelope(stamp(s.deletion), ports)).toBe('graphed')
          },
        }),
      }
      expect(await deliver(stamp(s.stay), ports, racing)).toBe('ignored')
      expect(await traceOf(s)).toEqual(GONE)
    })

    it('a stay that the delete left without its trip is removed too', async () => {
      // The delete's last transaction can take the :Trip node away while the
      // stay's transaction runs, which leaves the stay and its day behind.
      const s = tripOf(807_000)
      const ports = h.makePorts()
      for (const env of s.events) await deliver(stamp(env), ports)
      const racing: WriterPorts = {
        ...afterRead(ports, 1, () => writeEnvelope(stamp(s.deletion), ports)),
        graph: graphWith({
          after: async (n) => {
            if (n !== 1) return
            await h.graph.transaction((run) =>
              run(`MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t`, { tripId: s.tripId }),
            )
          },
        }),
      }
      expect(await deliver(stamp(s.stay), ports, racing)).toBe('ignored')
      expect(await traceOf(s)).toEqual(GONE)
    })

    it('a stay whose second read failed after its commit is removed by the redelivery', async () => {
      const s = tripOf(808_000)
      const ports = h.makePorts()
      for (const env of s.events) await deliver(stamp(env), ports)
      const racing = afterRead(ports, 1, () => writeEnvelope(stamp(s.deletion), ports))
      let reads = 0
      const failing: WriterPorts = {
        ...racing,
        ledger: {
          ...racing.ledger,
          getTripState: async (tripId) => {
            if ((reads += 1) === 2) throw new Error('throttled')
            return racing.ledger.getTripState(tripId)
          },
        },
      }
      const stay = stamp(s.stay)
      await expect(deliver(stay, ports, failing)).rejects.toThrow('throttled')
      // the stay's transaction brought the :Trip node back, with the stay and its day
      expect(await traceOf(s)).toEqual({ trip: [s.tripId], days: [`${s.tripId}#2026-08-10`], events: [s.stay.eventId] })

      expect(await deliver(stay, ports)).toBe('ignored')
      expect(await traceOf(s)).toEqual(GONE)
    })

    it('a crash between the removal of the stay and that of the trip is repaired by the redelivery', async () => {
      const s = tripOf(809_000)
      const ports = h.makePorts()
      for (const env of s.events) await deliver(stamp(env), ports)
      // the stay's transactions: 1 stores it, 2 removes it, 3 starts the trip's removal
      const crashing: WriterPorts = {
        ...afterRead(ports, 1, () => writeEnvelope(stamp(s.deletion), ports)),
        graph: graphWith({
          before: async (n) => {
            if (n === 3) throw new Error('crash')
          },
        }),
      }
      const stay = stamp(s.stay)
      await expect(deliver(stay, ports, crashing)).rejects.toThrow('crash')
      expect(await traceOf(s)).toEqual({ ...GONE, trip: [s.tripId] })

      expect(await deliver(stay, ports)).toBe('ignored')
      expect(await traceOf(s)).toEqual(GONE)
    })
  })

  describe('just replay', () => {
    /** What `--reset` does: graphed markers, chain positions and counts cleared, the rest of the row kept. */
    const reset = async (ports: Ports, tripIds: string[]) => {
      ports.ledger.graphed.clear()
      ports.ledger.counts.clear()
      for (const tripId of tripIds) {
        const state = await ports.ledger.getTripState(tripId)
        const kept = Object.entries(state ?? { tripId }).filter(([key]) => !/^(first|last)(Event|Geo)/.test(key))
        ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)
      }
    }

    const cases = [
      ['the graph kept and the ledger kept', 'kept', 'kept'],
      ['the graph kept and the ledger lost', 'kept', 'lost'],
      ['the graph lost and the ledger kept', 'lost', 'kept'],
      ['the graph lost and the ledger lost', 'lost', 'lost'],
      ['a graph restored from before the delete and the ledger kept', 'restored', 'kept'],
      ['a graph restored from before the delete and the ledger lost', 'restored', 'lost'],
    ] as const

    it.each(cases)('with %s, the trip stays absent and the others come back', async (name, graph, ledger) => {
      const base = 810_000 + cases.findIndex(([n]) => n === name) * 1000
      const s = tripOf(base)
      const other = tripOf(base + 100)
      // Receipt order: part of the trip, its delete, the rest the phone uploaded later, and another trip.
      const archive = [
        ...s.events.slice(0, 6),
        s.deletion,
        ...s.events.slice(6),
        ...other.events,
      ].map(stamp)
      let ports = h.makePorts()
      for (const env of [...archive.slice(0, 5), stamp(s.stay), ...archive.slice(5)]) await deliver(env, ports)
      expect(await traceOf(s)).toEqual(GONE)
      const otherBefore = await snapshotOf(other.tripId)

      if (graph === 'lost') {
        await h.graph.transaction((run) =>
          run(
            `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n) DETACH DELETE n, t`,
            { tripId: other.tripId },
          ),
        )
      }
      if (graph === 'restored') {
        // a backup taken before the delete was handled
        const backup = h.makePorts()
        for (const env of s.captured) await deliver(stamp(env), backup)
        expect((await traceOf(s)).events).toHaveLength(s.captured.length)
      }
      if (ledger === 'lost') ports = h.makePorts()
      else await reset(ports, [s.tripId, other.tripId])

      // The replay records the tombstone of every archived trip_delete first,
      // then sends the archive without the deleted trip's other events. Flink,
      // when running, reports the stay again in between.
      for (const env of archive) {
        if (env.type === 'trip_delete') await ports.ledger.recordTripDeleted(env.tripId!, env.createdAt)
      }
      const sent = archive.filter((env) => env.tripId !== s.tripId || env.type === 'trip_delete')
      for (const env of [stamp(s.stay), ...sent, stamp(s.stay)]) await deliver(env, ports)

      expect(await traceOf(s)).toEqual(GONE)
      expect(await snapshotOf(other.tripId)).toEqual(otherBefore)
      expect((await ports.ledger.getTripState(s.tripId))?.deletedAt).toBe(s.deletion.createdAt)
      // the trip's other events, sent again as an older replay did, are ignored
      const ofTrip = archive.filter((env) => env.tripId === s.tripId)
      for (const env of ofTrip) ports.ledger.graphed.delete(env.eventId)
      for (const env of ofTrip) {
        expect(await deliver(env, ports)).toBe(env.type === 'trip_delete' ? 'graphed' : 'ignored')
      }
      expect(await traceOf(s)).toEqual(GONE)
      expect(await snapshotOf(other.tripId)).toEqual(otherBefore)
    })
  })
})
