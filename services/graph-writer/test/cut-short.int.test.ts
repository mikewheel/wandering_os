import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { removeTrip } from '../src/revise.js'
import {
  deliverInBatches,
  dockerUp,
  eid,
  makeEnvelope,
  readGraph,
  startHarness,
  statementByStatement,
  type Harness,
} from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined

/**
 * Where every statement commits on its own, a Lambda that dies in the middle of
 * a write leaves the statements up to that point in the graph. The batch is
 * then delivered again, and the trip has to end as if nothing had happened.
 */
describe.skipIf(!dockerUp && !external)('a write cut short after any of its statements', () => {
  const TRIP = 'test-cut-short'
  let h: Harness
  beforeAll(async () => {
    h = await startHarness()
  })
  afterAll(async () => {
    await h?.stop()
  })

  const at = (day: number, hour: number, minute = 0) =>
    new Date(Date.UTC(2026, 5, 7 + day, hour, minute)).toISOString()
  const event = (n: number, type: Envelope['type'], createdAt: string, over: Partial<Envelope> = {}) =>
    makeEnvelope({ eventId: eid(720_000 + n), type, tripId: TRIP, createdAt, ...over })
  const fix = (n: number, createdAt: string) =>
    event(n, 'location_stream', createdAt, { meta: { lat: 44.3 + n / 1000, lon: -68.2 } })

  const stored = [
    event(0, 'trip_start', at(0, 17), { text: 'Maine' }),
    fix(1, at(0, 18)),
    fix(2, at(2, 18)),
    event(3, 'note', at(2, 19), { text: 'harbour' }),
  ]

  it.each<[string, Envelope[]]>([
    ['a fix on a new last day', [fix(4, at(3, 18))]],
    ['a late note on a new day between two others', [event(5, 'note', at(1, 18), { text: 'late' })]],
    [
      'a note moved to a new day between two others',
      [event(6, 'event_edit', at(5, 18), { meta: { targetEventId: eid(720_003), newCreatedAt: at(1, 18) } })],
    ],
    ['a run of fixes that goes on past midnight', [fix(7, at(3, 6, 50)), fix(8, at(3, 7, 10)), fix(9, at(3, 7, 20))]],
    [
      'a run of late fixes that begins a new day between two others',
      [fix(12, at(1, 7, 20)), fix(10, at(1, 6, 50)), fix(11, at(1, 7, 10))],
    ],
    [
      'a run of late fixes on a new day before the first event',
      [fix(14, at(0, 6, 40)), fix(13, at(0, 6, 30)), fix(15, at(0, 6, 50))],
    ],
    [
      'a run of late fixes between the last fix and a note',
      [fix(17, at(2, 18, 52)), fix(18, at(2, 18, 54)), fix(16, at(2, 18, 50))],
    ],
  ])('%s is repaired on redelivery', async (_, batch) => {
    const setUp = async () => {
      await removeTrip(h.graph, TRIP)
      const ports = h.makePorts()
      await deliverInBatches(ports, stored, 1)
      return ports
    }
    const read = async (ports: ReturnType<Harness['makePorts']>) => ({
      ...(await readGraph(h.graph, TRIP)),
      state: await ports.ledger.getTripState(TRIP),
      counts: [...ports.ledger.counts].sort(),
    })

    const uncut = await setUp()
    const { processed } = await deliverInBatches(uncut, batch, batch.length)
    expect(processed.map((line) => line.runSize ?? 1)).toEqual(batch.map(() => batch.length))
    const want = await read(uncut)

    const each = statementByStatement(h.graph)
    const alone = await setUp()
    await deliverInBatches({ ...alone, graph: each.graph }, batch, batch.length)
    expect(await read(alone)).toEqual(want)

    for (let limit = 1; limit <= each.statements(); limit += 1) {
      const ports = await setUp()
      const cut = { ...ports, graph: statementByStatement(h.graph, limit).graph }
      await expect(deliverInBatches(cut, batch, batch.length)).rejects.toThrow('cut short')
      await deliverInBatches(ports, batch, [batch.length, 1, 2][limit % 3]!)
      expect([limit, await read(ports)]).toEqual([limit, want])
    }
  })
})
