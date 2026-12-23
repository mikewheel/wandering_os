import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canMove, haversineMeters, newSeq, type Envelope } from '@wos/shared'
import { removeTrip } from '../src/revise.js'
import { writeEnvelope } from '../src/writer.js'
import {
  deliverInBatches,
  dockerUp,
  eid,
  readGraph,
  resetForReplay,
  seededRandom,
  shuffled,
  startHarness,
  type Harness,
} from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined

/** Blueprint of a synthetic trip — times are seconds from base. */
interface Blueprint {
  id: string
  type: Envelope['type']
  atSec: number
  lat?: number
  lon?: number
  text?: string
}

const BASE = Date.UTC(2026, 5, 7, 17, 0, 0)
const min = (m: number): number => Math.round(m * 60)

/**
 * Every permutation gets its own eventId namespace — eventIds are globally
 * unique in reality, and reusing them across trips would make MERGE share
 * nodes between the permutation subgraphs.
 */
const makeBlueprint = (idBase: number): Blueprint[] => {
  const fixes: Blueprint[] = [2, 5, 9, 14, 20, 26, 33, 41, 50, 60, 71, 83].map((m, i) => ({
    id: eid(idBase + 1 + i),
    type: 'location_stream',
    atSec: min(m),
    lat: 37.78 + i * 0.0007 + (i % 3) * 0.0002,
    lon: -122.41 + i * 0.0009 - (i % 2) * 0.0003,
  }))
  return [
    { id: eid(idBase), type: 'trip_start', atSec: min(0), text: 'Splice City · Jun 2026' },
    ...fixes,
    { id: eid(idBase + 20), type: 'note', atSec: min(7.5), text: 'good light' },
    { id: eid(idBase + 21), type: 'photo', atSec: min(21), text: 'mural' },
    { id: eid(idBase + 22), type: 'audio', atSec: min(47), text: 'street music' },
    { id: eid(idBase + 23), type: 'note', atSec: min(120), text: 'written far from any fix' },
    { id: eid(idBase + 24), type: 'photo', atSec: min(36), lat: 37.7841, lon: -122.4062, text: 'geotagged' },
    { id: eid(idBase + 30), type: 'trip_end', atSec: min(125) },
  ]
}

const tOf = (b: Blueprint): number => BASE + b.atSec * 1000
const isGeo = (b: Blueprint): boolean => b.lat !== undefined

/** Reference chains computed from the sorted blueprint — the ground truth every insertion order must converge to. */
const expectedFor = (blueprint: Blueprint[]) => {
  const sorted = [...blueprint].sort((a, b) => tOf(a) - tOf(b))
  const sortedGeo = sorted.filter(isGeo)
  return {
    sorted,
    next: sorted.slice(0, -1).map((a, i) => ({
      a: a.id,
      b: sorted[i + 1]!.id,
      dtSec: (tOf(sorted[i + 1]!) - tOf(a)) / 1000,
    })),
    track: sortedGeo.slice(0, -1).map((a, i) => ({
      a: a.id,
      b: sortedGeo[i + 1]!.id,
      meters: haversineMeters(a.lat!, a.lon!, sortedGeo[i + 1]!.lat!, sortedGeo[i + 1]!.lon!),
    })),
    at: sorted
      .filter((b) => !isGeo(b))
      .map((b) => {
        let best: Blueprint | undefined
        for (const g of sortedGeo) {
          const dt = Math.abs(tOf(g) - tOf(b))
          if (dt > 900_000) continue
          if (!best || dt < Math.abs(tOf(best) - tOf(b))) best = g
        }
        return { id: b.id, anchor: best?.id ?? null }
      }),
  }
}

const toEnvelope = (b: Blueprint, tripId: string, receiptIndex: number): Envelope => ({
  schema: 1,
  eventId: b.id,
  type: b.type,
  createdAt: new Date(tOf(b)).toISOString(),
  tzOffsetMin: -420,
  tripId,
  streamSessionId: null,
  text: b.text ?? null,
  meta: b.lat !== undefined ? { lat: b.lat, lon: b.lon! } : {},
  seq: newSeq(1_751_600_000_000 + receiptIndex * 1000),
  receivedAt: new Date(1_751_600_000_000 + receiptIndex * 1000).toISOString(),
})

describe.skipIf(!dockerUp && !external)(
  'splice property: any insertion order ≡ the sorted chains (PRD §6.5, §15)',
  () => {
    let h: Harness

    beforeAll(async () => {
      h = await startHarness()
    })

    afterAll(async () => {
      await h?.stop()
    })

    const orders: { name: string; blueprint: Blueprint[]; events: Blueprint[] }[] = [
      (() => {
        const bp = makeBlueprint(1000)
        return { name: 'chronological (fast-path baseline)', blueprint: bp, events: expectedFor(bp).sorted }
      })(),
      (() => {
        const bp = makeBlueprint(2000)
        return { name: 'reversed (pure splice)', blueprint: bp, events: [...expectedFor(bp).sorted].reverse() }
      })(),
      ...[7, 42, 1337].map((seed, i) => {
        const bp = makeBlueprint(3000 + i * 1000)
        return { name: `seeded shuffle ${seed}`, blueprint: bp, events: shuffled(bp, seededRandom(seed)) }
      }),
    ]

    it.each(orders)('$name', async ({ name, blueprint, events }) => {
      const tripId = `test-splice-${name.replace(/[^a-z0-9]+/gi, '-')}`
      const ports = h.makePorts()
      const received = events.map((event, index) => toEnvelope(event, tripId, index))
      for (const env of received) await writeEnvelope(env, ports)
      await expectChains(tripId, blueprint)
      await replayIntoKeptGraph(ports, tripId, received)
      await expectChains(tripId, blueprint)
      await expectSameInBatches(tripId, received, blueprint)
    })

    it.each([
      ['after', 7, 6000],
      ['before', 2, 7000],
    ])('a late event that a replay sends again once a new one has taken the place %s it', async (where, minute, idBase) => {
      const tripId = `test-splice-since-${where}`
      const fixAt = (n: number, m: number): Blueprint => ({
        id: eid(idBase + n),
        type: 'location',
        atSec: min(m),
        lat: 37.78 + n * 0.001,
        lon: -122.41 - n * 0.001,
      })
      const blueprint = [fixAt(1, 1), fixAt(2, 10), fixAt(3, 4), fixAt(4, minute)]
      const [from, to, late, since] = blueprint.map((b, i) => toEnvelope(b, tripId, i))
      const ports = h.makePorts()
      for (const env of [from!, to!, late!]) await writeEnvelope(env, ports)
      await resetForReplay(ports, tripId)
      // The new event and the end of the gap take the fast path from the reset pointers.
      for (const env of [from!, since!, to!, late!]) await writeEnvelope(env, ports)
      await expectChains(tripId, blueprint)
    })

    /**
     * Kafka hands the events over in batches, in which fixes can be stored
     * together (src/runs.ts), also when a replay sends them to a graph that
     * still holds the trip.
     */
    const expectSameInBatches = async (tripId: string, received: Envelope[], blueprint: Blueprint[]) => {
      const deliver = async (size: number) => {
        await removeTrip(h.graph, tripId)
        const ports = h.makePorts()
        const read = async () => ({
          graph: await readGraph(h.graph, tripId),
          state: await ports.ledger.getTripState(tripId),
          counts: [...ports.ledger.counts].sort(),
        })
        await deliverInBatches(ports, received, size)
        await expectChains(tripId, blueprint)
        const delivered = await read()
        await resetForReplay(ports, tripId)
        await deliverInBatches(ports, received, size)
        expect([size, await read()]).toEqual([size, delivered])
        return delivered
      }
      const oneByOne = await deliver(1)
      for (const size of [4, 9, 25]) expect([size, await deliver(size)]).toEqual([size, oneByOne])
    }

    /**
     * Moved events: the content events and every third fix, sent as single
     * positions, get random new times inside the trip, some through two edits
     * of which the older arrives in any order. The edits are shuffled among
     * the events, or follow them all so that every edit moves a node already
     * in the graph, and the chains must equal those of the trip captured at
     * the final times.
     */
    it.each([
      [5, 'shuffled among the events'],
      [19, 'shuffled among the events'],
      [77, 'shuffled among the events'],
      [23, 'after every event'],
      [61, 'after every event'],
    ] as const)('random new times delivered as edits, seed %i, %s', async (seed, when) => {
      const random = seededRandom(seed)
      const idBase = 60_000 + seed * 1000
      const captured = makeBlueprint(idBase).map((b, i) =>
        b.type === 'location_stream' && i % 3 === 0 ? { ...b, type: 'location' as const } : b,
      )
      const taken = new Set(captured.map((b) => b.atSec))
      const newTime = (): number => {
        for (;;) {
          const atSec = 30 + Math.floor(random() * 124 * 60)
          if (!taken.has(atSec)) {
            taken.add(atSec)
            return atSec
          }
        }
      }
      const tripId = `test-splice-moves-${seed}`
      const edits: Envelope[] = []
      const edit = (target: Blueprint, toSec: number, minute: number): Envelope => ({
        ...toEnvelope(target, tripId, 0),
        eventId: eid(idBase + 100 + edits.length),
        type: 'event_edit',
        createdAt: new Date(BASE + 86_400_000 + minute * 60_000).toISOString(),
        text: null,
        meta: { targetEventId: target.id, newCreatedAt: new Date(BASE + toSec * 1000).toISOString() },
      })
      const final = captured.map((b) => {
        if (!canMove(b.type) || random() < 0.2) return b
        // an older edit, sent in any order, loses to the newer one
        if (random() < 0.5) edits.push(edit(b, newTime(), edits.length))
        const atSec = newTime()
        edits.push(edit(b, atSec, 100 + edits.length))
        return { ...b, atSec }
      })
      expect(final.filter((b, i) => b.atSec !== captured[i]!.atSec).length).toBeGreaterThanOrEqual(5)
      const ports = h.makePorts()
      const events = captured.map((b) => toEnvelope(b, tripId, 0))
      const all =
        when === 'after every event'
          ? [...shuffled(events, random), ...shuffled(edits, random)]
          : shuffled([...events, ...edits], random)
      const received = all.map((env, index) => ({ ...env, seq: newSeq(1_751_700_000_000 + index * 1000) }))
      for (const env of received) await writeEnvelope(env, ports)
      await expectChains(tripId, final)
      await replayIntoKeptGraph(ports, tripId, received)
      await expectChains(tripId, final)
      await expectSameInBatches(tripId, received, final)
    })

    /** `just replay --trip <id> --reset` with the graph kept: the same envelopes again, in receipt order. */
    const replayIntoKeptGraph = async (
      ports: ReturnType<Harness['makePorts']>,
      tripId: string,
      received: Envelope[],
    ) => {
      await resetForReplay(ports, tripId)
      for (const env of received) await writeEnvelope(env, ports)
    }

    const expectChains = async (tripId: string, blueprint: Blueprint[]) => {
      const { sorted, next: expectedNext, track: expectedTrack, at: expectedAt } = expectedFor(blueprint)

      // no duplicate nodes
      const [count] = await h.graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event) RETURN count(e) AS n`,
        { tripId },
      )
      expect(count).toMatchObject({ n: blueprint.length })

      // temporal spine ≡ sorted order, exactly n-1 edges, weights recomputed
      const next = await h.graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(a)-[r:NEXT]->(b)
         WITH a, b, r ORDER BY a.t, a.seq
         RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec`,
        { tripId },
      )
      expect(next).toEqual(expectedNext)

      // spatial track ≡ sorted Geo order with haversine weights
      const track = await h.graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(a)-[r:TRACK]->(b)
         WITH a, b, r ORDER BY a.t, a.seq
         RETURN a.eventId AS a, b.eventId AS b, r.meters AS meters`,
        { tripId },
      )
      expect(track.map((r) => ({ a: r.a, b: r.b }))).toEqual(
        expectedTrack.map((r) => ({ a: r.a, b: r.b })),
      )
      for (const [i, row] of track.entries()) {
        expect(Math.abs((row.meters as number) - expectedTrack[i]!.meters)).toBeLessThan(0.001)
      }

      // FIRST is the earliest event regardless of arrival order
      const [first] = await h.graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:FIRST]->(e) RETURN e.eventId AS id`,
        { tripId },
      )
      expect(first).toMatchObject({ id: sorted[0]!.id })

      // AT anchors: every non-Geo event anchored to its nearest-in-time fix
      // within 15 min — and only those
      const at = await h.graph.read(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e)
         WHERE NOT e:Geo
         OPTIONAL MATCH (e)-[:AT]->(g)
         RETURN e.eventId AS id, g.eventId AS anchor ORDER BY e.t`,
        { tripId },
      )
      expect(at).toEqual(expectedAt.map((e) => ({ id: e.id, anchor: e.anchor })))
    }
  },
)
