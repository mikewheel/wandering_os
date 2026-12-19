import { describe, expect, it, vi } from 'vitest'
import { createMemoryRevisionStore, type Envelope } from '@wos/shared'
import { createGraphWriterHandler } from '../src/handler.js'
import type { WriterPorts } from '../src/writer.js'
import { createMemoryWriterLedger } from '../src/ledger.js'

const kafkaEvent = (values: string[]) => ({
  records: {
    'wos.derived.v1-0': values.map((value, i) => ({
      topic: 'wos.derived.v1',
      partition: 0,
      offset: i,
      timestamp: 0,
      timestampType: 'CREATE_TIME',
      key: null,
      value: Buffer.from(value).toString('base64'),
      headers: [],
    })),
  },
})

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
    const handler = createGraphWriterHandler({ ports })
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
    const handler = createGraphWriterHandler({ ports })
    await expect(handler(kafkaEvent(['{"schema":9,"nope":true}']))).rejects.toThrow()
  })

  it('duplicate delivery of the same record is a no-op on the second pass', async () => {
    const { ports, runs } = makePorts()
    const handler = createGraphWriterHandler({ ports })
    const event = kafkaEvent([JSON.stringify(stay)])
    await handler(event)
    const runsAfterFirst = runs.length
    await handler(event)
    expect(runs.length).toBe(runsAfterFirst) // ledger says graphed → skipped
  })
})
