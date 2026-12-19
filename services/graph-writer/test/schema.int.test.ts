import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ensureGraphRules } from '../src/schema.js'
import { writeEnvelope } from '../src/writer.js'
import { dockerUp, eid, makeEnvelope, startHarness, type Harness } from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined
const tripId = 'test-schema-overlap'

describe.skipIf(!dockerUp && !external)('uniqueness rules on a new database', () => {
  let h: Harness
  beforeAll(async () => {
    h = await startHarness()
    await ensureGraphRules(h.graph, 'aura')
    await ensureGraphRules(h.graph, 'aura')
  }, 120_000)
  afterAll(async () => {
    await h?.graph.transaction((run) =>
      run('MATCH (n) WHERE n.tripId = $tripId OR n.key STARTS WITH $tripId DETACH DELETE n', { tripId }),
    )
    await h?.stop()
  })

  it('stores an event once when a timed-out batch overlaps its retry', async () => {
    const events = [1, 2, 3].map((n) =>
      makeEnvelope({
        eventId: eid(770_000 + n),
        tripId,
        type: 'location_stream',
        createdAt: `2026-06-03T18:0${n}:00.000Z`,
        meta: { lat: 42.3 + n / 1000, lon: -71.1 },
      }),
    )
    // Separate ledgers: neither run knows what the other has written.
    const overlap = Array.from({ length: 6 }, () => h.makePorts())
    for (const env of events) await Promise.all(overlap.map((ports) => writeEnvelope(env, ports)))

    const [row] = await h.graph.read(
      'MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event) RETURN count(e) AS nodes, count(DISTINCT e.eventId) AS ids',
      { tripId },
    )
    expect(row).toEqual({ nodes: 3, ids: 3 })
    const links = await h.graph.read(
      'MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(a)-[:NEXT]->(b) WITH a, b ORDER BY a.t RETURN a.eventId AS a, b.eventId AS b',
      { tripId },
    )
    expect(links).toEqual([
      { a: eid(770_001), b: eid(770_002) },
      { a: eid(770_002), b: eid(770_003) },
    ])
  }, 60_000)
})
