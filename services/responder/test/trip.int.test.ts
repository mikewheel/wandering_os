import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { writeEnvelope } from '../../graph-writer/src/writer.js'
import { dockerUp, eid, makeEnvelope, startHarness, type Harness } from '../../graph-writer/test/harness.js'
import { fetchRecentEvents } from '../src/trip.js'

const external = process.env.WOS_GRAPH_URI !== undefined
const TRIP = 'test-responder-trip'

const at = (sec: number): string => new Date(Date.parse('2026-06-26T16:30:00.000Z') + sec * 1000).toISOString()
const event = (n: number, sec: number, partial: Partial<Envelope>): Envelope =>
  makeEnvelope({ eventId: eid(n), tripId: TRIP, createdAt: at(sec), ...partial })

describe.skipIf(!dockerUp && !external)('trip context over Neo4j (PRD §8.1)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await startHarness()
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('counts an event with two anchors once among the last events, at the place of the nearer fix', async () => {
    const pier = { lat: 37.7955, lon: -122.3937 }
    const wharf = { lat: 37.8087, lon: -122.4098 }
    const seed = [
      event(8801, 0, { type: 'trip_start', text: 'Anchors' }),
      event(8802, 60, { type: 'location', meta: pier }),
      event(8803, 100, { text: 'two anchors' }),
      event(8804, 300, { type: 'location', meta: wharf }),
      event(8805, 320, { text: '@bot where was I?' }),
    ]
    const ports = h.makePorts()
    for (const envelope of seed) expect(await writeEnvelope(envelope, ports)).toBe('graphed')
    // What graph writes that overlapped can leave behind.
    await h.graph.transaction((run) =>
      run(
        `MATCH (e:Event {eventId:$note}) MATCH (g:Event {eventId:$fix}) CREATE (e)-[:AT {dtSec: 200.0}]->(g)`,
        { note: eid(8803), fix: eid(8804) },
      ),
    )

    expect(await fetchRecentEvents(h.graph.read, TRIP, eid(8805), 3)).toEqual([
      { type: 'location', t: Date.parse(at(60)), text: null, ...pier },
      { type: 'note', t: Date.parse(at(100)), text: 'two anchors', ...pier },
      { type: 'location', t: Date.parse(at(300)), text: null, ...wharf },
    ])
  })
})
