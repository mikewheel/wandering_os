import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLogger,
  createMemoryRevisionStore,
  newSeq,
  REQUEST_ID_HEADER,
  runTransactionWork,
  type Envelope,
  type GraphClient,
} from '@wos/shared'
import { createGraphWriterHandler, type GraphWriterPorts } from '../src/handler.js'
import { createMemoryWriterLedger } from '../src/ledger.js'
import type { TripState } from '../src/writer.js'
import { eid, kafkaBatch, makeEnvelope, standInAnswers } from './harness.js'

const TRIP = 'test-runs-handler'
const at = (minute: number) => new Date(Date.UTC(2026, 5, 3, 18, minute)).toISOString()
const event = (n: number, type: Envelope['type'], over: Partial<Envelope> = {}) =>
  makeEnvelope({ eventId: eid(n), type, tripId: TRIP, createdAt: at(n), ...over })
const fix = (n: number, over: Partial<Envelope> = {}) =>
  event(n, 'location_stream', { meta: { lat: 37.7 + n / 1000, lon: -122.4 }, ...over })

/**
 * A handler over an in-memory ledger and a stand-in for the graph, and
 * everything it does. With `transactionMs` each transaction moves a faked clock
 * on by that.
 */
const start = (options: { failTransaction?: number; transactionMs?: number } = {}) => {
  const transactions: string[][] = []
  const steps: string[] = []
  const lines: Record<string, unknown>[] = []
  const forwarded: string[] = []
  const botJobs: { eventId: string; headers?: Record<string, string> }[] = []
  const stateChanges: TripState[] = []
  const memory = createMemoryWriterLedger()
  const rowsFor = standInAnswers()
  const graph: GraphClient = {
    read: async () => [],
    transaction: async (work) => {
      const statements: string[] = []
      transactions.push(statements)
      if (transactions.length === options.failTransaction) throw new Error('ServiceUnavailable')
      const result = await runTransactionWork(async (cypher, params) => {
        statements.push(cypher)
        return rowsFor(cypher, params)
      }, work)
      if (options.transactionMs !== undefined) vi.setSystemTime(Date.now() + options.transactionMs)
      steps.push('commit')
      return result
    },
    close: async () => {},
  }
  const ports: GraphWriterPorts = {
    graph,
    ledger: {
      ...memory,
      updateTripState: async (changes) => {
        steps.push('pointers')
        stateChanges.push(changes)
        await memory.updateTripState(changes)
      },
      incrementTripCount: async (tripId, label, by) => {
        steps.push(`count ${label} ${by ?? 1}`)
        await memory.incrementTripCount(tripId, label, by)
      },
      markGraphed: async (eventId) => {
        steps.push('graphed')
        await memory.markGraphed(eventId)
      },
    },
    revisions: createMemoryRevisionStore(),
    produceBotJob: async ({ eventId }, headers) => {
      botJobs.push({ eventId, headers })
    },
  }
  const handler = createGraphWriterHandler({
    ports,
    forward: async (records) => {
      forwarded.push(...records.map((record) => record.value))
    },
    log: createLogger('graph-writer', (line) => lines.push(JSON.parse(line) as Record<string, unknown>)),
  })
  return {
    handler,
    ports,
    memory,
    transactions,
    steps,
    lines,
    forwarded,
    botJobs,
    stateChanges,
    /** For each `processed` line, the size of the run its record was stored in; 1 when it was stored alone. */
    runSizes: () => lines.filter((line) => line.msg === 'processed').map((line) => line.runSize ?? 1),
  }
}

describe('what forms a run', () => {
  const other = { tripId: 'test-runs-other' }
  it.each<[string, Envelope[], number[]]>([
    ['fixes of one trip, streamed and single', [fix(1), fix(2, { type: 'location' }), fix(3)], [3, 3, 3]],
    ['one fix', [fix(1)], [1]],
    ['a note in between', [fix(1), fix(2), event(3, 'note'), fix(4), fix(5)], [2, 2, 1, 2, 2]],
    ['a fix of another trip in between', [fix(1), fix(2), fix(3, other), fix(4), fix(5)], [2, 2, 1, 2, 2]],
    ['two trips one after the other', [fix(1), fix(2), fix(3, other), fix(4, other)], [2, 2, 2, 2]],
    ['a location without coordinates', [fix(1), fix(2), event(3, 'location'), fix(4)], [2, 2, 1, 1]],
    ['locations of no trip', [fix(1, { tripId: null }), fix(2, { tripId: null })], [1, 1]],
    ['a late fix', [fix(5), fix(6), fix(2), fix(7), fix(8)], [2, 2, 1, 2, 2]],
    ['late fixes only', [event(9, 'note'), fix(1), fix(2)], [1, 2, 2]],
    ['late fixes in any order', [event(9, 'note'), fix(3), fix(1), fix(4), fix(2)], [1, 4, 4, 4, 4]],
    [
      'late fixes on both sides of a stored event',
      [event(9, 'note'), event(4, 'note'), fix(1), fix(2), fix(3), fix(5), fix(6)],
      [1, 1, 3, 3, 3, 2, 2],
    ],
    ['late fixes, each in a gap of its own', [event(9, 'note'), event(4, 'note'), fix(1), fix(5), fix(2)], [1, 1, 1, 1, 1]],
    ['late fixes, then fixes at the end', [event(3, 'note'), fix(1), fix(2), fix(4), fix(5), fix(6)], [1, 2, 2, 3, 3, 3]],
    ['fixes at the end, then late ones', [event(3, 'note'), fix(4), fix(5), fix(1), fix(2)], [1, 2, 2, 2, 2]],
    [
      'a late fix at the time of the event before it, by receipt',
      [event(1, 'note', { seq: newSeq(2000) }), event(9, 'note'), fix(2), fix(3, { createdAt: at(1), seq: newSeq(3000) })],
      [1, 1, 2, 2],
    ],
    [
      'a late fix received before the event of its time',
      [event(1, 'note', { seq: newSeq(2000) }), event(9, 'note'), fix(2), fix(3, { createdAt: at(1), seq: newSeq(1000) })],
      [1, 1, 1, 1],
    ],
    [
      'fixes at the same time, by receipt',
      [fix(1), fix(2, { createdAt: at(1) }), fix(3, { createdAt: at(1) })],
      [3, 3, 3],
    ],
    [
      'a fix received before the last one of its time',
      [fix(1, { seq: newSeq(2000) }), fix(2, { createdAt: at(1), seq: newSeq(1000) }), fix(3)],
      [1, 1, 1],
    ],
    [
      'late fixes of one time without a receipt id',
      [event(9, 'note'), fix(2, { seq: undefined }), fix(3, { createdAt: at(2), seq: undefined })],
      [1, 2, 2],
    ],
    ['fixes without an offset', [fix(1, { tzOffsetMin: null }), fix(2, { tzOffsetMin: null })], [2, 2]],
    ['the same fix again', [fix(1), fix(2), fix(2), fix(3), fix(4)], [2, 2, 1, 2, 2]],
    ['a delete of one of them', [fix(1), fix(2), event(3, 'event_delete', { meta: { targetEventId: eid(1) } })], [2, 2, 1]],
  ])('%s', async (_, batch, sizes) => {
    const { handler, runSizes } = start()
    await handler(kafkaBatch(batch))
    expect(runSizes()).toEqual(sizes)
  })

  it('is one transaction, which names the trip once and each day once', async () => {
    const { handler, transactions } = start()
    await handler(kafkaBatch([fix(1), fix(2), event(3, 'note'), fix(4), fix(5), fix(6)]))
    const counted = (statements: string[], text: string) =>
      statements.filter((cypher) => cypher.includes(text)).length
    expect(transactions).toHaveLength(3)
    expect(counted(transactions[2]!, 'MERGE (t:Trip')).toBe(1)
    expect(counted(transactions[2]!, 'MERGE (e:Event')).toBe(3)
    expect(counted(transactions[2]!, 'MERGE (p)-[:NEXT]->(d)')).toBe(1)
  })

  it('a fix marked graphed is left as it is, also when the row of its trip is gone', async () => {
    const { handler, memory, runSizes, lines } = start()
    await memory.markGraphed(eid(3))
    await handler(kafkaBatch([fix(1), fix(2), fix(3), fix(4), fix(5)]))
    expect(runSizes()).toEqual([2, 2, 1, 2, 2])
    expect(lines.filter((line) => line.msg === 'processed')[2]).toMatchObject({ outcome: 'duplicate' })
    expect(memory.counts.get(`${TRIP}/Location`)).toBe(4)
  })

  it('a fix with a stored edit is written on its own', async () => {
    const { handler, ports, runSizes } = start()
    await ports.revisions.record(
      event(90, 'event_edit', { text: null, meta: { targetEventId: eid(3), newCreatedAt: at(2) } }),
    )
    await handler(kafkaBatch([fix(1), fix(2), fix(3), fix(4), fix(5)]))
    expect(runSizes()).toEqual([2, 2, 1, 2, 2])
  })

  it('a fix with a stored delete is never written', async () => {
    const { handler, ports, runSizes, transactions, lines } = start()
    await ports.revisions.record(event(90, 'event_delete', { meta: { targetEventId: eid(3) } }))
    await handler(kafkaBatch([fix(1), fix(2), fix(3), fix(4), fix(5)]))
    expect(runSizes()).toEqual([2, 2, 1, 2, 2])
    expect(lines.filter((line) => line.msg === 'processed').map((line) => line.outcome)).toEqual([
      'graphed',
      'graphed',
      'ignored',
      'graphed',
      'graphed',
    ])
    const stored = transactions.flat().filter((cypher) => cypher.includes('MERGE (e:Event {eventId:$eventId})'))
    expect(stored).toHaveLength(4)
  })

  it.each<[string, (ports: GraphWriterPorts) => Promise<void>, string]>([
    ['is marked graphed', ({ ledger }) => ledger.markGraphed(eid(3)), 'duplicate'],
    [
      'has a stored edit',
      ({ revisions }) =>
        revisions.record(event(90, 'event_edit', { text: null, meta: { targetEventId: eid(3), newCreatedAt: at(4) } })),
      'graphed',
    ],
    [
      'has a stored delete',
      ({ revisions }) => revisions.record(event(90, 'event_delete', { meta: { targetEventId: eid(3) } })),
      'ignored',
    ],
  ])('a late fix that %s divides the run', async (_, prepare, outcome) => {
    const { handler, ports, runSizes, lines } = start()
    await prepare(ports)
    await handler(kafkaBatch([event(9, 'note'), fix(1), fix(2), fix(3), fix(4), fix(5)]))
    expect(runSizes()).toEqual([1, 2, 2, 1, 2, 2])
    expect(lines.filter((line) => line.msg === 'processed')[3]).toMatchObject({ eventId: eid(3), outcome })
  })

  it('late, is one transaction, which looks for its place once', async () => {
    const { handler, transactions } = start()
    await handler(kafkaBatch([fix(1), event(9, 'note'), fix(5), fix(3), fix(4)]))
    const run = transactions.slice(2)
    const counted = (text: string) => run.flat().filter((cypher) => cypher.includes(text)).length
    expect(run).toHaveLength(1)
    expect(counted('a.eventId <> $eventId')).toBe(4) // before and after it, in NEXT and in TRACK
    expect(counted('MERGE (t:Trip')).toBe(1)
    expect(counted('MERGE (e:Event')).toBe(3)
    expect(counted('MERGE (p)-[:NEXT]->(d)')).toBe(1)
  })

  it('the last fix, sent again without its graphed mark, is linked again before the new ones are appended to it', async () => {
    const { handler, memory, transactions, runSizes } = start()
    const last = fix(3)
    await handler(kafkaBatch([fix(1), fix(2), last]))
    memory.graphed.delete(last.eventId)
    await handler(kafkaBatch([last, fix(4), fix(5)]))
    expect(runSizes()).toEqual([3, 3, 3, 1, 2, 2])
    const links = (statements: string[]) => statements.filter((cypher) => cypher.includes('MERGE (p)-[r:NEXT]->(n)')).length
    expect(transactions.map(links)).toEqual([2, 1, 2])
  })

  it('no fix of a deleted trip is written', async () => {
    const { handler, memory, transactions, lines } = start()
    await memory.recordTripDeleted(TRIP, at(0))
    await handler(kafkaBatch([fix(1), fix(2), fix(3)]))
    expect(transactions).toEqual([])
    expect(lines.filter((line) => line.msg === 'processed').map((line) => line.outcome)).toEqual(
      Array(3).fill('ignored'),
    )
    expect(memory.graphed.size).toBe(3)
  })

  it('a location that asks the bot is written on its own, and its job carries the request id', async () => {
    const { handler, runSizes, botJobs } = start()
    const batch = kafkaBatch([fix(1), fix(2), fix(3, { text: '@bot what is up there?' }), fix(4), fix(5)])
    const [records] = Object.values(batch.records)
    for (const [i, record] of records!.entries()) {
      ;(record.headers as unknown[]).push({ [REQUEST_ID_HEADER]: [...Buffer.from(`request-${i + 1}`)] })
    }
    await handler(batch)
    expect(runSizes()).toEqual([2, 2, 1, 2, 2])
    expect(botJobs).toEqual([{ eventId: eid(3), headers: { [REQUEST_ID_HEADER]: 'request-3' } }])
  })
})

describe('what a run writes to the ledger', () => {
  it('writes the pointers once, then the count, then every graphed mark, all after the commit', async () => {
    const { handler, steps } = start()
    await handler(kafkaBatch([fix(1), fix(2), fix(3)]))
    expect(steps).toEqual(['commit', 'pointers', 'count Location 3', 'graphed', 'graphed', 'graphed'])
  })

  it('names only the fields it changed, because the API writes the same row', async () => {
    const { handler, stateChanges, memory } = start()
    await handler(kafkaBatch([event(0, 'trip_start', { text: 'Drive' })]))
    await memory.updateTripState({ tripId: TRIP, name: 'Renamed' })
    stateChanges.length = 0
    await handler(kafkaBatch([fix(1), fix(2), fix(3)]))
    const last = fix(3)
    expect(stateChanges).toEqual([
      {
        tripId: TRIP,
        lastEventId: last.eventId,
        lastEventT: Date.parse(last.createdAt),
        lastEventSeq: expect.any(String),
        lastGeoEventId: last.eventId,
        lastGeoEventT: Date.parse(last.createdAt),
        lastGeoEventSeq: expect.any(String),
        lastGeoLat: last.meta.lat,
        lastGeoLon: last.meta.lon,
      },
    ])
    expect(memory.trips.get(TRIP)).toMatchObject({ name: 'Renamed', firstEventId: eid(0) })
  })

  it('a run that begins its trip also names the first event', async () => {
    const { handler, stateChanges } = start()
    await handler(kafkaBatch([fix(1), fix(2)]))
    expect(stateChanges).toHaveLength(1)
    expect(stateChanges[0]).toMatchObject({ firstEventId: eid(1), lastEventId: eid(2), lastGeoEventId: eid(2) })
  })

  it('fixes at the time of a last event stored without its receipt id follow it', async () => {
    const { handler, stateChanges, memory } = start()
    const t = Date.parse(at(1))
    await memory.updateTripState({
      tripId: TRIP,
      firstEventId: eid(1),
      firstEventT: t,
      lastEventId: eid(1),
      lastEventT: t,
      lastGeoEventId: eid(1),
      lastGeoEventT: t,
      lastGeoLat: 37.7,
      lastGeoLon: -122.4,
    })
    await handler(kafkaBatch([fix(2, { createdAt: at(1) }), fix(3, { createdAt: at(1) })]))
    expect(stateChanges).toHaveLength(1)
    expect(memory.trips.get(TRIP)).toMatchObject({
      firstEventId: eid(1),
      lastEventId: eid(3),
      lastGeoEventId: eid(3),
    })
  })
})

describe('what a late run writes to the ledger', () => {
  const late = [fix(5), fix(3), fix(6), fix(4)]
  const first = { firstEventId: eid(3), firstEventT: Date.parse(at(3)), firstEventSeq: late[1]!.seq }
  const lastFix = {
    lastGeoEventId: eid(6),
    lastGeoEventT: Date.parse(at(6)),
    lastGeoEventSeq: late[2]!.seq,
    lastGeoLat: late[2]!.meta.lat,
    lastGeoLon: late[2]!.meta.lon,
  }

  it.each<[string, Envelope[], object]>([
    ['between two fixes', [fix(1), fix(9)], {}],
    ['between the last fix and a later note', [fix(1), event(9, 'note')], lastFix],
    ['before the first event, a fix', [fix(8), event(9, 'note')], first],
    ['before the first event, in a trip without a fix', [event(8, 'note'), event(9, 'note')], { ...first, ...lastFix }],
  ])('%s: after the commit the pointers it moves, the count, then every graphed mark', async (_, earlier, moved) => {
    const { handler, steps, stateChanges, memory } = start()
    await handler(kafkaBatch(earlier))
    steps.length = 0
    stateChanges.length = 0
    await handler(kafkaBatch(late))
    expect(steps).toEqual(['commit', 'pointers', 'count Location 4', ...late.map(() => 'graphed')])
    expect(stateChanges).toEqual([{ tripId: TRIP, ...moved }])
    expect(memory.graphed).toEqual(new Set([...earlier, ...late].map((env) => env.eventId)))
  })

  it('names the fixes in its gap alone, and leaves the others to the next run', async () => {
    const { handler, steps, stateChanges } = start()
    await handler(kafkaBatch([event(5, 'note'), event(9, 'note')]))
    steps.length = 0
    stateChanges.length = 0
    await handler(kafkaBatch([fix(2), fix(1), fix(7), fix(6), fix(8)]))
    expect(steps.filter((step) => step !== 'graphed')).toEqual([
      ...['commit', 'pointers', 'count Location 2'],
      ...['commit', 'pointers', 'count Location 3'],
    ])
    expect(stateChanges).toEqual([
      expect.objectContaining({ firstEventId: eid(1), lastGeoEventId: eid(2) }),
      expect.objectContaining({ lastGeoEventId: eid(8) }),
    ])
  })
})

describe('the log and the forward', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('logs processed for every record, with the size of its run and the time the run took', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { handler, lines } = start({ transactionMs: 100 })
    await handler(kafkaBatch([event(0, 'note'), fix(5), fix(6), fix(2), fix(7), fix(8)]))
    const processed = lines.filter((line) => line.msg === 'processed')
    expect(processed.map((line) => [line.eventId, line.offset, line.outcome, line.runSize, line.tookMs])).toEqual([
      [eid(0), 0, 'graphed', undefined, 100],
      [eid(5), 1, 'graphed', 2, 100],
      [eid(6), 2, 'graphed', 2, 100],
      [eid(2), 3, 'graphed', undefined, 100], // late, and the next fix is at the end of the trip, so written on its own
      [eid(7), 4, 'graphed', 2, 100],
      [eid(8), 5, 'graphed', 2, 100],
    ])
  })

  it('logs the size of each run of late fixes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { handler, lines } = start({ transactionMs: 100 })
    await handler(kafkaBatch([event(5, 'note'), event(9, 'note'), fix(1), fix(2), fix(3), fix(7), fix(8)]))
    const processed = lines.filter((line) => line.msg === 'processed').slice(2)
    expect(processed.map((line) => [line.eventId, line.outcome, line.runSize, line.tookMs])).toEqual([
      ...[1, 2, 3].map((n) => [eid(n), 'graphed', 3, 100]),
      ...[7, 8].map((n) => [eid(n), 'graphed', 2, 100]),
    ])
  })

  it('forwards a run of late fixes when the next one fails, and leaves that one to the retry', async () => {
    const { handler, memory, forwarded, lines } = start({ failTransaction: 4 })
    const batch = kafkaBatch([event(5, 'note'), event(9, 'note'), fix(1), fix(2), fix(7), fix(8)])
    await expect(handler(batch)).rejects.toThrow('ServiceUnavailable')
    const stored = [5, 9, 1, 2].map(eid)
    expect(forwarded.map((value) => (JSON.parse(value) as Envelope).eventId)).toEqual(stored)
    expect([...memory.graphed]).toEqual(stored)
    expect(memory.counts.get(`${TRIP}/Location`)).toBe(2)
    expect(lines.at(-1)).toMatchObject({ msg: 'record failed', eventId: eid(7), offset: 4 })
  })

  it('stores and forwards the fixes before a record it cannot read, then throws', async () => {
    const { handler, memory, forwarded } = start()
    const batch = kafkaBatch([fix(1), fix(2), fix(3), fix(4), fix(5)])
    const [records] = Object.values(batch.records)
    records![3]!.value = Buffer.from('{"schema":9}').toString('base64')
    await expect(handler(batch)).rejects.toThrow()
    expect([...memory.graphed]).toEqual([eid(1), eid(2), eid(3)])
    expect(forwarded.map((value) => (JSON.parse(value) as Envelope).eventId)).toEqual([eid(1), eid(2), eid(3)])
  })

  it('forwards the records before a run that fails and the delete behind it, and leaves no trace of the run in the ledger', async () => {
    const { handler, memory, forwarded, lines, steps } = start({ failTransaction: 2 })
    const deletion = event(4, 'event_delete', { meta: { targetEventId: eid(1) } })
    await expect(handler(kafkaBatch([event(0, 'note'), fix(1), fix(2), fix(3), deletion]))).rejects.toThrow(
      'ServiceUnavailable',
    )
    expect(forwarded.map((value) => (JSON.parse(value) as Envelope).eventId)).toEqual([eid(0), eid(4)])
    expect(steps).toEqual(['commit', 'pointers', 'count Note 1', 'graphed'])
    expect(memory.trips.get(TRIP)?.lastEventId).toBe(eid(0))
    expect(lines.slice(-2)).toMatchObject([
      { msg: 'record failed', eventId: eid(1), offset: 1 },
      { msg: 'revision forwarded', eventId: eid(4), offset: 4 },
    ])
  })
})
