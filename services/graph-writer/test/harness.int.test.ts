import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { writeEnvelope } from '../src/writer.js'
import { dockerUp, eid, makeEnvelope, startHarness, type Harness } from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined

describe.skipIf(!dockerUp && !external)('a harness on a graph that outlives the tests', () => {
  /** Holds what was in the graph before, a trip and an event outside every trip. */
  let host: Harness
  beforeAll(async () => {
    host = await startHarness()
    if (host.container) {
      vi.stubEnv('WOS_GRAPH_URI', host.container.getBoltUri())
      vi.stubEnv('WOS_GRAPH_PASSWORD', host.container.getPassword())
    }
    const ports = host.makePorts()
    await writeEnvelope(makeEnvelope({ eventId: eid(990_001), tripId: 'test-harness-host' }), ports)
    await writeEnvelope(makeEnvelope({ eventId: eid(990_002) }), ports)
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await host?.stop()
  })

  /** Every trip, day and event of this file. */
  const nodes = async () =>
    (
      await host.graph.read(
        `MATCH (n) WHERE n.tripId STARTS WITH 'test-harness-' OR n.key STARTS WITH 'test-harness-' OR n.eventId IN $ids
         RETURN coalesce(n.eventId, n.key, n.tripId) AS id ORDER BY id`,
        { ids: Array.from({ length: 20 }, (_, n) => eid(990_000 + n)) },
      )
    ).map((row) => row.id)

  it('removes the trips, days and events its tests wrote, and leaves the others', async () => {
    const before = await nodes()
    expect(before).toEqual([
      eid(990_001),
      eid(990_002),
      'test-harness-host',
      expect.stringMatching(/^test-harness-host#/),
    ])

    const guest = await startHarness()
    const ports = guest.makePorts()
    const write = (n: number, tripId: string | null) => writeEnvelope(makeEnvelope({ eventId: eid(990_000 + n), tripId }), ports)
    await write(10, 'test-harness-guest')
    await write(11, null)
    // a test that loses the trip's node, and with it the way to its event and its day
    await write(12, 'test-harness-lost')
    await guest.graph.transaction((run) =>
      run(`MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t`, { tripId: 'test-harness-lost' }),
    )
    expect(await nodes()).toHaveLength(before.length + 6)

    await guest.stop()
    expect(await nodes()).toEqual(before)
  })
})
