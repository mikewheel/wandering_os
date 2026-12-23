import { describe, expect, it } from 'vitest'
import { createMemoryRevisionStore, type Envelope } from '@wos/shared'
import { createGraphWriterHandler } from '../src/handler.js'
import { createMemoryWriterLedger } from '../src/ledger.js'
import { writeEnvelope, type WriterPorts } from '../src/writer.js'
import { distantGraph, eid, kafkaBatch, makeEnvelope } from './harness.js'

/**
 * AuraDB is a long way from the Lambda, so what a write takes is counted in
 * round trips. BEGIN and COMMIT are two of them.
 */
describe('round trips to a distant graph', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 3, 18, minute)).toISOString()
  const MIDNIGHT = 13 * 60 // seven hours behind UTC, as the events are
  const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
    makeEnvelope({ eventId: eid(n), type, tripId: 'test-round-trips', createdAt: at(minute), ...over })
  const fix = (n: number, minute: number) =>
    event(n, 'location_stream', minute, { meta: { lat: 37.7 + n / 1000, lon: -122.4 } })

  const start = () => {
    const { graph, roundTrips, statements } = distantGraph()
    const ports: WriterPorts = {
      graph,
      ledger: createMemoryWriterLedger(),
      revisions: createMemoryRevisionStore(),
      produceBotJob: async () => {},
    }
    const taken = async (work: () => Promise<unknown>) => {
      const before = roundTrips()
      await work()
      return roundTrips() - before
    }
    return { ports, taken, statements }
  }

  it.each<[string, Envelope, number]>([
    ['a fix', fix(10, 6), 3],
    ['a note', event(11, 'note', 6), 3],
    ['the first event of a new day', event(12, 'note', MIDNIGHT), 3],
    ['the first event of a new trip', event(18, 'trip_start', 6, { tripId: 'test-round-trips-new' }), 3],
    ['a summary of the trip', event(19, 'trip_summary', 6), 3],
    ['a reply of the bot', event(20, 'bot_reply', 6, { meta: { replyTo: eid(3) } }), 3],
    ['the end of the trip', event(13, 'trip_end', 6), 3],
    ['a late fix, which reads its neighbours first', fix(14, 3), 4],
    ['a late note', event(15, 'note', 3), 4],
    ['a stay', event(16, 'stay', 3, { meta: { lat: 37.7, lon: -122.4, durationMin: 2 } }), 3],
    ['an event without a trip', event(17, 'note', 6, { tripId: null }), 3],
  ])('%s', async (_, env, most) => {
    const { ports, taken } = start()
    for (const earlier of [event(1, 'trip_start', 0), fix(2, 1), event(3, 'note', 4), fix(4, 5)]) {
      await writeEnvelope(earlier, ports)
    }
    expect(await taken(() => writeEnvelope(env, ports))).toBeLessThanOrEqual(most)
  })

  it.each<[string, Envelope[], number]>([
    ['25 fixes', Array.from({ length: 25 }, (_, i) => fix(20 + i, 6 + i)), 3],
    ['25 fixes over midnight', Array.from({ length: 25 }, (_, i) => fix(20 + i, MIDNIGHT - 12 + i)), 3],
    [
      '24 fixes with a note in the middle',
      Array.from({ length: 25 }, (_, i) => (i === 12 ? event(20 + i, 'note', 6 + i) : fix(20 + i, 6 + i))),
      9,
    ],
  ])('a batch of %s', async (_, batch, most) => {
    const { ports, taken } = start()
    for (const earlier of [event(1, 'trip_start', 0), fix(2, 1)]) await writeEnvelope(earlier, ports)
    const handler = createGraphWriterHandler({ ports, forward: async () => {} })
    expect(await taken(() => handler(kafkaBatch(batch)))).toBeLessThanOrEqual(most)
  })

  // The answer to `MATCH (a), (b)` carries a notice about the cartesian product, 1 kB each time.
  // In a run of 25 fixes they add up to another round trip on an idle connection.
  it('no statement that stores an event matches two unconnected nodes in one clause', async () => {
    const { ports, statements } = start()
    for (const env of [
      event(1, 'trip_start', 0),
      fix(2, 5),
      fix(3, 3),
      event(4, 'note', 6),
      event(5, 'bot_reply', 7, { meta: { replyTo: eid(4) } }),
      event(6, 'stay', 5, { meta: { lat: 37.7, lon: -122.4, durationMin: 2 } }),
      event(7, 'trip_end', 8),
    ]) {
      await writeEnvelope(env, ports)
    }
    expect(statements.filter((statement) => /MATCH [^\n]*\), *\(/.test(statement))).toEqual([])
  })
})
