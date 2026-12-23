import { describe, expect, it, vi } from 'vitest'
import {
  createLogger,
  createMemoryRevisionStore,
  type Envelope,
  type GraphClient,
  type KafkaRecord,
} from '@wos/shared'
import { createGraphWriterHandler } from '../src/handler.js'
import type { WriterPorts } from '../src/writer.js'
import { createMemoryWriterLedger } from '../src/ledger.js'

const kafkaEvent = (values: string[], topic = 'wos.derived.v1', key: string | null = null) => ({
  records: {
    [`${topic}-0`]: values.map((value, i) => ({
      topic,
      partition: 0,
      offset: i,
      timestamp: 0,
      timestampType: 'CREATE_TIME',
      key: key === null ? null : Buffer.from(key).toString('base64'),
      value: Buffer.from(value).toString('base64'),
      headers: [],
    })),
  },
})

const note = (n: number): Envelope => ({
  schema: 1,
  eventId: `0197d2a6-0000-4000-8000-00000000010${n}`,
  type: 'note',
  createdAt: `2026-06-03T18:0${n}:00.000Z`,
  tzOffsetMin: null,
  tripId: null,
  streamSessionId: null,
  text: `note ${n}`,
  meta: {},
})

/** Records the forward port received, and when (relative to graph writes). */
const recordForwards = (runs: string[]) => {
  const batches: { records: KafkaRecord[]; writesBefore: number }[] = []
  const forward = async (records: KafkaRecord[]) => {
    batches.push({ records, writesBefore: runs.length })
  }
  return { batches, forward }
}

const stay: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000777',
  type: 'stay',
  createdAt: '2026-06-03T18:00:00.000Z',
  tzOffsetMin: null,
  tripId: null, // untripped → standalone node, no graph reads needed beyond merge
  streamSessionId: null,
  text: null,
  meta: { lat: 37.7, lon: -122.4, durationMin: 12 },
}

const makePorts = (): { ports: WriterPorts; runs: string[] } => {
  const runs: string[] = []
  return {
    runs,
    ports: {
      graph: {
        read: async () => [],
        transaction: async (fn) =>
          fn(async (cypher) => {
            runs.push(cypher)
            return []
          }),
        close: async () => {},
      },
      ledger: createMemoryWriterLedger(),
      revisions: createMemoryRevisionStore(),
      produceBotJob: async () => {},
    },
  }
}

/** A graph that refuses every call, as AuraDB does while it is paused. */
const unreachable = (calls: string[] = []): GraphClient => {
  const refuse = (call: string) => async () => {
    calls.push(call)
    throw new Error('ServiceUnavailable: no routing servers available')
  }
  return { read: refuse('read'), transaction: refuse('transaction'), close: async () => {} }
}

describe('graph-writer handler (derived-topic contract, PRD §11.1)', () => {
  it('skips live_stats.v1 records and writes stay envelopes', async () => {
    const { ports, runs } = makePorts()
    const handler = createGraphWriterHandler({ ports, forward: async () => {} })
    await handler(
      kafkaEvent([
        JSON.stringify({ schema: 'live_stats.v1', tripId: 't', kmSoFar: 1.2 }),
        JSON.stringify(stay),
      ]),
    )
    expect(runs.length).toBeGreaterThan(0) // the stay was written
  })

  it('throws on poison records so the ESM retries → DLT', async () => {
    const { ports } = makePorts()
    const handler = createGraphWriterHandler({ ports, forward: async () => {} })
    await expect(handler(kafkaEvent(['{"schema":9,"nope":true}']))).rejects.toThrow()
  })

  it('duplicate delivery of the same record is a no-op on the second pass', async () => {
    const { ports, runs } = makePorts()
    const handler = createGraphWriterHandler({ ports, forward: async () => {} })
    const event = kafkaEvent([JSON.stringify(stay)])
    await handler(event)
    const runsAfterFirst = runs.length
    await handler(event)
    expect(runs.length).toBe(runsAfterFirst) // ledger says graphed → skipped
  })
})

describe('the hold from publish while live (PRD §9.3)', () => {
  const tripStart = (eventId: string, meta: Envelope['meta']): Envelope => ({
    ...note(1),
    eventId,
    type: 'trip_start',
    tripId: 'test-held',
    text: 'Coast',
    meta,
  })
  const tripEnd: Envelope = {
    ...note(2),
    eventId: '0197d2a6-0000-4000-8000-000000000203',
    type: 'trip_end',
    tripId: 'test-held',
    text: null,
  }

  it('stores the hold in STATE before trip_start is forwarded, as a replay needs', async () => {
    const { ports } = makePorts()
    const atForward: unknown[] = []
    const forward = async () => {
      atForward.push(await ports.ledger.getTripState('test-held'))
    }
    const held = tripStart('0197d2a6-0000-4000-8000-000000000201', { publishWhileLive: false })
    await createGraphWriterHandler({ ports, forward })(
      kafkaEvent([JSON.stringify(held)], 'wos.events.v1'),
    )
    expect(atForward).toEqual([
      expect.objectContaining({ startedAt: held.createdAt, publishWhileLive: false }),
    ])
  })

  it('keeps the flag through trip_end, which adds endedAt', async () => {
    const { ports } = makePorts()
    const held = tripStart('0197d2a6-0000-4000-8000-000000000201', { publishWhileLive: false })
    await createGraphWriterHandler({ ports, forward: async () => {} })(
      kafkaEvent([JSON.stringify(held), JSON.stringify(tripEnd)], 'wos.events.v1'),
    )
    expect(await ports.ledger.getTripState('test-held')).toMatchObject({
      publishWhileLive: false,
      endedAt: tripEnd.createdAt,
      status: 'archived',
    })
  })

  it.each<Envelope['meta']>([{}, { publishWhileLive: true }])('stores no flag for a trip_start with meta %o', async (meta) => {
    const { ports } = makePorts()
    const start = tripStart('0197d2a6-0000-4000-8000-000000000202', meta)
    await createGraphWriterHandler({ ports, forward: async () => {} })(
      kafkaEvent([JSON.stringify(start)], 'wos.events.v1'),
    )
    expect(await ports.ledger.getTripState('test-held')).not.toHaveProperty('publishWhileLive')
  })
})

describe('graph-writer forwards stored records to wos.graphed.v1', () => {
  it('forwards every record of the batch, in order, after writing them all', async () => {
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const values = [
      JSON.stringify(note(1)),
      JSON.stringify({ schema: 'live_stats.v1', tripId: 't', kmSoFar: 1.2 }),
      JSON.stringify(note(2)),
    ]
    await createGraphWriterHandler({ ports, forward })(kafkaEvent(values, 'wos.events.v1', 'dev-1'))
    expect(batches).toHaveLength(1)
    expect(batches[0]!.writesBefore).toBe(runs.length) // nothing written after the forward
    expect(batches[0]!.records.map((r) => r.value)).toEqual(values)
    expect(batches[0]!.records.every((r) => r.topic === 'wos.events.v1' && r.key === 'dev-1')).toBe(
      true,
    )
  })

  it('forwards the records stored before a poison record, then throws', async () => {
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const handler = createGraphWriterHandler({ ports, forward })
    await expect(
      handler(kafkaEvent([JSON.stringify(note(1)), '{"schema":9,"nope":true}', JSON.stringify(note(2))])),
    ).rejects.toThrow()
    expect(batches.flatMap((b) => b.records.map((r) => r.value))).toEqual([JSON.stringify(note(1))])
  })

  it('throws when the forward fails, so the ESM retries the batch', async () => {
    const { ports } = makePorts()
    const handler = createGraphWriterHandler({
      ports,
      forward: async () => {
        throw new Error('broker unavailable')
      },
    })
    await expect(handler(kafkaEvent([JSON.stringify(note(1))]))).rejects.toThrow('broker unavailable')
  })

  it('keeps the write error when forwarding after it also fails', async () => {
    const { ports } = makePorts()
    const handler = createGraphWriterHandler({
      ports,
      forward: async () => {
        throw new Error('broker unavailable')
      },
    })
    await expect(
      handler(kafkaEvent([JSON.stringify(note(1)), '{"schema":9,"nope":true}'])),
    ).rejects.toThrow(/schema|invalid|expected/i)
  })

  it('forwards a stay it dropped behind a deleted fix', async () => {
    // The live-publisher reads every forwarded record, so it applies the same rule to stays.
    const { ports, runs } = makePorts()
    const fixId = '0197d2a6-0000-4000-8000-000000000778'
    await ports.revisions.record({
      ...note(1),
      eventId: '0197d2a6-0000-4000-8000-000000000779',
      type: 'event_delete',
      text: null,
      meta: { targetEventId: fixId },
    })
    await ports.revisions.recordDeletedFix(null, fixId, Date.parse(stay.createdAt) + 60_000)
    const { batches, forward } = recordForwards(runs)
    const value = JSON.stringify(stay)
    await createGraphWriterHandler({ ports, forward })(kafkaEvent([value]))
    expect(runs.some((cypher) => cypher.includes('MERGE (e:Event'))).toBe(false)
    expect(batches.flatMap((b) => b.records.map((r) => r.value))).toEqual([value])
  })

  it('forwards a redelivered record again without writing it twice', async () => {
    // A forward lost to a failed produce comes back as a duplicate on retry.
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const handler = createGraphWriterHandler({ ports, forward })
    const event = kafkaEvent([JSON.stringify(note(1))])
    await handler(event)
    const writes = runs.length
    await handler(event)
    expect(runs.length).toBe(writes)
    expect(batches.map((b) => b.records.length)).toEqual([1, 1])
  })
})

describe('a trip_delete goes to the live-publisher before the graph is touched', () => {
  const TRIP = 'test-takedown'
  const tripDelete: Envelope = {
    ...note(1),
    eventId: '0197d2a6-0000-4000-8000-000000000301',
    type: 'trip_delete',
    tripId: TRIP,
    createdAt: '2026-06-04T09:00:00.000Z',
    text: null,
  }

  it('forwards it, its tombstone stored, before any record of the batch is written, then removes the trip', async () => {
    const { ports, runs } = makePorts()
    const forwards: { values: string[]; writes: number; deletedAt?: string }[] = []
    const forward = async (records: KafkaRecord[]) => {
      const state = await ports.ledger.getTripState(TRIP)
      forwards.push({ values: records.map((r) => r.value), writes: runs.length, deletedAt: state?.deletedAt })
    }
    const values = [JSON.stringify(note(1)), JSON.stringify(tripDelete), JSON.stringify(note(2))]
    await createGraphWriterHandler({ ports, forward })(kafkaEvent(values, 'wos.events.v1'))
    expect(forwards).toEqual([
      { values: [values[1]], writes: 0, deletedAt: tripDelete.createdAt },
      // the rest once written, without the trip_delete a second time
      { values: [values[0], values[2]], writes: runs.length, deletedAt: tripDelete.createdAt },
    ])
    expect(runs.some((cypher) => cypher.includes('MATCH (t:Trip {tripId:$tripId}) DETACH DELETE t'))).toBe(true)
  })

  it('duplicate delivery: every retry of a batch the graph refuses forwards it again', async () => {
    const calls: string[] = []
    const ledger = createMemoryWriterLedger()
    const ports: WriterPorts = {
      graph: unreachable(calls),
      ledger,
      revisions: createMemoryRevisionStore(),
      produceBotJob: async () => {},
    }
    const forwarded: string[][] = []
    const handler = createGraphWriterHandler({
      ports,
      forward: async (records) => {
        forwarded.push(records.map((r) => r.value))
      },
    })
    // the record before it fails first
    const batch = kafkaEvent([JSON.stringify(note(1)), JSON.stringify(tripDelete)], 'wos.events.v1')
    for (let delivery = 0; delivery < 3; delivery += 1) {
      await expect(handler(batch)).rejects.toThrow('ServiceUnavailable')
    }
    expect(forwarded.filter((values) => values.length > 0)).toEqual(
      Array(3).fill([JSON.stringify(tripDelete)]),
    )
    expect(calls.length).toBeGreaterThan(0)
    expect(ledger.trips.get(TRIP)?.deletedAt).toBe(tripDelete.createdAt)
    expect(ledger.graphed.has(tripDelete.eventId)).toBe(false)
  })

  it('duplicate delivery of a trip_delete already graphed forwards it and leaves a restored trip restored', async () => {
    const ledger = createMemoryWriterLedger()
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const handler = createGraphWriterHandler({ ports: { ...ports, ledger }, forward })
    const batch = kafkaEvent([JSON.stringify(tripDelete)], 'wos.events.v1')
    await handler(batch)
    expect(ledger.graphed.has(tripDelete.eventId)).toBe(true)
    // the owner restores the trip by hand (docs/UNPUBLISH_PLAN.md), then Kafka delivers the old record again
    ledger.trips.set(TRIP, { tripId: TRIP })
    await handler(batch)
    expect(ledger.trips.get(TRIP)?.deletedAt).toBeUndefined()
    expect(batches.map((b) => b.records.map((r) => r.value))).toEqual([
      [JSON.stringify(tripDelete)],
      [],
      [JSON.stringify(tripDelete)],
      [],
    ])
  })

  it('forwards nothing while the tombstone cannot be stored, so the retry starts over', async () => {
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const throttled: WriterPorts = {
      ...ports,
      ledger: {
        ...ports.ledger,
        recordTripDeleted: async () => {
          throw new Error('throttled')
        },
      },
    }
    await expect(
      createGraphWriterHandler({ ports: throttled, forward })(
        kafkaEvent([JSON.stringify(tripDelete)], 'wos.events.v1'),
      ),
    ).rejects.toThrow('throttled')
    expect(batches).toEqual([])
    expect(runs).toEqual([])
  })

  it('passes over a record it cannot read, which the write then throws on', async () => {
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    await expect(
      createGraphWriterHandler({ ports, forward })(
        kafkaEvent(['not json', '{"schema":9}', JSON.stringify(tripDelete)], 'wos.events.v1'),
      ),
    ).rejects.toThrow()
    expect(batches.map((b) => b.records.map((r) => r.value))).toEqual([[JSON.stringify(tripDelete)], []])
  })

  it('logs trip_delete forwarded with the record fields', async () => {
    const { ports } = makePorts()
    const lines: Record<string, unknown>[] = []
    const log = createLogger('graph-writer', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
    await createGraphWriterHandler({ ports, forward: async () => {}, log })(
      kafkaEvent([JSON.stringify(tripDelete)], 'wos.events.v1'),
    )
    expect(lines.map((line) => line.msg)).toEqual(['batch', 'trip_delete forwarded', 'processed'])
    expect(lines[1]).toMatchObject({
      eventId: tripDelete.eventId,
      type: 'trip_delete',
      tripId: TRIP,
      topic: 'wos.events.v1',
      offset: 0,
    })
  })
})

describe('the edits and deletes of a batch that cannot be written go to the live-publisher all the same', () => {
  const revision = (n: number, over: Partial<Envelope>): Envelope => ({
    ...note(n),
    eventId: `0197d2a6-0000-4000-8000-00000000040${n}`,
    text: null,
    ...over,
  })
  const edit = revision(1, { type: 'event_edit', text: 'fixed', meta: { targetEventId: note(1).eventId } })
  const move = revision(2, { type: 'event_edit', meta: { targetEventId: note(1).eventId, place: null } })
  const deletion = revision(3, { type: 'event_delete', meta: { targetEventId: note(2).eventId } })
  const json = (envelopes: Envelope[]) => envelopes.map((env) => JSON.stringify(env))
  const lines: Record<string, unknown>[] = []
  const log = createLogger('graph-writer', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
  /** The handler over `graph`, and what each delivery forwarded. */
  const over = (graph: GraphClient, prepare?: () => Promise<void>) => {
    const { ports } = makePorts()
    const forwarded: string[][] = []
    const forward = async (records: KafkaRecord[]) => {
      forwarded.push(records.map((record) => record.value))
    }
    lines.length = 0
    const handler = createGraphWriterHandler({ ports: { ...ports, graph }, forward, prepare, log })
    return { handler, forwarded, ports }
  }

  it('duplicate delivery: every retry of a batch the graph refuses forwards the same ones, in batch order', async () => {
    const { handler, forwarded, ports } = over(unreachable())
    const batch = kafkaEvent(json([note(1), edit, note(2), move, deletion]), 'wos.events.v1')
    for (let delivery = 0; delivery < 3; delivery += 1) {
      await expect(handler(batch)).rejects.toThrow('ServiceUnavailable')
    }
    expect(forwarded).toEqual(Array(3).fill(json([edit, move, deletion])))
    for (const env of [edit, move, deletion]) expect(await ports.ledger.hasGraphed(env.eventId)).toBe(false)
  })

  it('forwards them after the records stored before the failure, the one that failed included', async () => {
    const down = unreachable()
    const { ports: up } = makePorts()
    let calls = 0
    const { handler, forwarded } = over({
      ...up.graph,
      // the graph stops answering after the first note
      transaction: (work) => ((calls += 1) === 1 ? up.graph : down).transaction(work),
      read: (cypher, params) => (calls === 0 ? up.graph : down).read(cypher, params),
    })
    await expect(
      handler(kafkaEvent(json([note(1), deletion, note(2), edit]), 'wos.events.v1')),
    ).rejects.toThrow('ServiceUnavailable')
    expect(forwarded).toEqual([json([note(1), deletion, edit])])
  })

  it('forwards them again with the whole batch once it is written', async () => {
    const down = unreachable()
    const { ports: up } = makePorts()
    let graph = down
    const { handler, forwarded } = over({
      transaction: (work) => graph.transaction(work),
      read: (cypher, params) => graph.read(cypher, params),
      close: async () => {},
    })
    const batch = [note(1), edit, deletion]
    await expect(handler(kafkaEvent(json(batch), 'wos.events.v1'))).rejects.toThrow('ServiceUnavailable')
    graph = up.graph
    await handler(kafkaEvent(json(batch), 'wos.events.v1'))
    expect(forwarded).toEqual([json([edit, deletion]), json(batch)])
  })

  it('forwards them when the batch fails before its first write, or on a record nobody can read', async () => {
    const { ports } = makePorts()
    const unprepared = over(ports.graph, async () => {
      throw new Error('no connection')
    })
    await expect(unprepared.handler(kafkaEvent(json([note(1), edit]), 'wos.events.v1'))).rejects.toThrow('no connection')
    expect(unprepared.forwarded).toEqual([json([edit])])

    const poisoned = over(ports.graph)
    const values = ['not json', '{"schema":9}', ...json([deletion, note(1)])]
    await expect(poisoned.handler(kafkaEvent(values, 'wos.events.v1'))).rejects.toThrow()
    expect(poisoned.forwarded).toEqual([json([deletion])])
  })

  it('names each one it forwarded ahead of the graph in the log, and none that it wrote', async () => {
    const failing = over(unreachable())
    await expect(failing.handler(kafkaEvent(json([note(1), deletion]), 'wos.events.v1'))).rejects.toThrow()
    expect(lines.map((line) => line.msg)).toEqual(['batch', 'record failed', 'revision forwarded'])
    expect(lines[2]).toMatchObject({
      level: 'info',
      eventId: deletion.eventId,
      type: 'event_delete',
      topic: 'wos.events.v1',
      offset: 1,
    })

    const { ports } = makePorts()
    await over(ports.graph).handler(kafkaEvent(json([note(1), deletion]), 'wos.events.v1'))
    expect(lines.map((line) => line.msg)).not.toContain('revision forwarded')
  })
})

describe('log lines and the request id (docs/OBSERVABILITY.md)', () => {
  const REQUEST_ID = 'Ix2rChLRIAMEZIw='
  type Line = Record<string, unknown>
  const capture = (onLine?: () => void) => {
    const lines: Line[] = []
    const log = createLogger('graph-writer', (line) => {
      onLine?.()
      lines.push(JSON.parse(line) as Line)
    })
    return { lines, log }
  }
  const esmEvent = (
    records: { value: string; headers?: Record<string, string>; timestamp?: number }[],
    topic = 'wos.events.v1',
  ) => ({
    records: {
      [`${topic}-3`]: records.map((r, i) => ({
        topic,
        partition: 3,
        offset: 1339 + i,
        timestamp: r.timestamp ?? 0,
        timestampType: 'CREATE_TIME',
        key: null,
        value: Buffer.from(r.value).toString('base64'),
        headers: Object.entries(r.headers ?? {}).map(([name, value]) => ({
          [name]: [...Buffer.from(value)],
        })),
      })),
    },
  })
  const ask: Envelope = { ...note(5), text: '@bot what was that bridge?' }
  const botJobSpy = () =>
    vi.fn(async (_envelope: Envelope, _headers?: Record<string, string>) => {})

  it('names every record of the batch before it writes anything', async () => {
    const { ports, runs } = makePorts()
    const writesWhenLogged: number[] = []
    const { lines, log } = capture(() => writesWhenLogged.push(runs.length))
    await createGraphWriterHandler({ ports, forward: async () => {}, log })(
      esmEvent([
        { value: JSON.stringify(note(1)) },
        { value: JSON.stringify({ schema: 'live_stats.v1', tripId: 't', kmSoFar: 1.2 }) },
        { value: JSON.stringify(note(2)) },
      ]),
    )
    expect(lines[0]).toMatchObject({
      level: 'info',
      component: 'graph-writer',
      msg: 'batch',
      count: 3,
      eventIds: [note(1).eventId, note(2).eventId],
      spans: ['wos.events.v1/3:1339-1341'],
    })
    expect(writesWhenLogged[0]).toBe(0)
  })

  it('logs processed per event with the record fields, the outcome and tookMs', async () => {
    const { ports } = makePorts()
    const { lines, log } = capture()
    await createGraphWriterHandler({ ports, forward: async () => {}, log })(
      esmEvent([
        {
          value: JSON.stringify(note(1)),
          headers: { 'wos-request-id': REQUEST_ID },
          timestamp: Date.now() - 2000,
        },
      ]),
    )
    const processed = lines.find((line) => line.msg === 'processed')
    expect(processed).toMatchObject({
      eventId: note(1).eventId,
      type: 'note',
      tripId: null,
      topic: 'wos.events.v1',
      partition: 3,
      offset: 1339,
      outcome: 'graphed',
      requestId: REQUEST_ID,
    })
    expect(processed!.lagMs).toBeGreaterThanOrEqual(2000)
    expect(processed!.tookMs).toBeGreaterThanOrEqual(0)
  })

  it('passes the request id of an @bot note on to its bot job', async () => {
    const { ports } = makePorts()
    const produceBotJob = botJobSpy()
    await createGraphWriterHandler({ ports: { ...ports, produceBotJob }, forward: async () => {} })(
      esmEvent([{ value: JSON.stringify(ask), headers: { 'wos-request-id': REQUEST_ID } }]),
    )
    expect(produceBotJob).toHaveBeenCalledTimes(1)
    expect(produceBotJob.mock.calls[0]![0]).toMatchObject({ eventId: ask.eventId })
    expect(produceBotJob.mock.calls[0]![1]).toEqual({ 'wos-request-id': REQUEST_ID })
  })

  it('sends a bot job without headers when its record has no request id', async () => {
    const { ports } = makePorts()
    const produceBotJob = botJobSpy()
    await createGraphWriterHandler({ ports: { ...ports, produceBotJob }, forward: async () => {} })(
      esmEvent([{ value: JSON.stringify(ask) }]),
    )
    expect(produceBotJob).toHaveBeenCalledTimes(1)
    expect(produceBotJob.mock.calls[0]![1]).toBeUndefined()
  })

  it('a redelivered @bot note sends no second bot job and logs processed as a duplicate', async () => {
    const { ports } = makePorts()
    const produceBotJob = botJobSpy()
    const { lines, log } = capture()
    const handler = createGraphWriterHandler({
      ports: { ...ports, produceBotJob },
      forward: async () => {},
      log,
    })
    const event = esmEvent([{ value: JSON.stringify(ask), headers: { 'wos-request-id': REQUEST_ID } }])
    await handler(event)
    await handler(event)
    expect(produceBotJob).toHaveBeenCalledTimes(1)
    expect(lines.filter((line) => line.msg === 'processed').map((line) => line.outcome)).toEqual([
      'graphed',
      'duplicate',
    ])
  })

  it('logs record failed with the failing record before it rethrows', async () => {
    const { ports } = makePorts()
    const { lines, log } = capture()
    const poison = JSON.stringify({ schema: 9, eventId: '0197d2a6-0000-4000-8000-000000000999' })
    await expect(
      createGraphWriterHandler({ ports, forward: async () => {}, log })(
        esmEvent([{ value: JSON.stringify(note(1)) }, { value: poison }]),
      ),
    ).rejects.toThrow()
    expect(lines.map((line) => line.msg)).toEqual(['batch', 'processed', 'record failed'])
    expect(lines[2]).toMatchObject({
      level: 'error',
      eventId: '0197d2a6-0000-4000-8000-000000000999',
      topic: 'wos.events.v1',
      partition: 3,
      offset: 1340,
      err: expect.stringMatching(/^ZodError/),
    })
  })

  it('writes and forwards as usual when the log sink throws', async () => {
    const { ports, runs } = makePorts()
    const { batches, forward } = recordForwards(runs)
    const log = createLogger('graph-writer', () => {
      throw new Error('EPIPE')
    })
    await createGraphWriterHandler({ ports, forward, log })(
      esmEvent([{ value: JSON.stringify(note(1)) }]),
    )
    expect(runs.length).toBeGreaterThan(0)
    expect(batches.flatMap((b) => b.records)).toHaveLength(1)
  })
})
