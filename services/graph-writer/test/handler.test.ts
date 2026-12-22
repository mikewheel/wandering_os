import { describe, expect, it, vi } from 'vitest'
import { createMemoryRevisionStore, type Envelope, type KafkaRecord } from '@wos/shared'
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
