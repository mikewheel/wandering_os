import { describe, expect, it, vi } from 'vitest'
import type { Producer } from 'kafkajs'
import {
  kafkaConfigFromEnv,
  messageKeyFor,
  decodeKafkaEvent,
  forwardRecords,
  parseEnvelopeRecord,
  SOURCE_TOPIC_HEADER,
  TOPICS,
  type Envelope,
  type KafkaRecord,
} from '../src/index.js'

const envelope: Envelope = {
  schema: 1,
  eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
  type: 'note',
  createdAt: '2026-07-02T12:00:00.000Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: null,
  text: 'hi',
  meta: {},
}

describe('topic names (PRD §5.3)', () => {
  it('pins the topic contract', () => {
    expect(TOPICS.events).toBe('wos.events.v1')
    expect(TOPICS.derived).toBe('wos.derived.v1')
    expect(TOPICS.botJobs).toBe('wos.bot.jobs.v1')
    expect(TOPICS.graphed).toBe('wos.graphed.v1')
    expect(TOPICS.dlt).toBe('wos.events.dlt')
  })
})

describe('forwardRecords — pass consumed records on unchanged', () => {
  const record = (over: Partial<KafkaRecord>): KafkaRecord => ({
    topic: 'wos.events.v1',
    partition: 2,
    offset: 7,
    timestamp: 0,
    key: 'trip-1',
    value: JSON.stringify(envelope),
    headers: {},
    ...over,
  })

  it('keeps key, value and headers, adds the source topic, in order, acks=all', async () => {
    const send = vi.fn(async () => [])
    await forwardRecords({ send } as unknown as Producer, TOPICS.graphed, [
      record({ headers: { 'wos-replay': 'true' } }),
      record({ topic: 'wos.derived.v1', key: null, value: '{"schema":"live_stats.v1"}' }),
    ])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({
      topic: 'wos.graphed.v1',
      acks: -1,
      messages: [
        {
          key: 'trip-1',
          value: JSON.stringify(envelope),
          headers: { 'wos-replay': 'true', [SOURCE_TOPIC_HEADER]: 'wos.events.v1' },
        },
        {
          key: null,
          value: '{"schema":"live_stats.v1"}',
          headers: { [SOURCE_TOPIC_HEADER]: 'wos.derived.v1' },
        },
      ],
    })
  })

  it('sends nothing for an empty list', async () => {
    const send = vi.fn(async () => [])
    await forwardRecords({ send } as unknown as Producer, TOPICS.graphed, [])
    expect(send).not.toHaveBeenCalled()
  })
})

describe('messageKeyFor — partition key = ordering domain (PRD §5.3)', () => {
  it('uses tripId when present', () => {
    expect(messageKeyFor(envelope)).toBe('trip-1')
  })
  it('falls back to the device id for untripped events', () => {
    const untripped = {
      ...envelope,
      tripId: null,
      meta: { device: { idfv: 'D1A2B3C4-E5F6-4A5B-8C9D-0E1F2A3B4C5D' } },
    }
    expect(messageKeyFor(untripped)).toBe('D1A2B3C4-E5F6-4A5B-8C9D-0E1F2A3B4C5D')
  })
  it('falls back to the eventId as a last resort', () => {
    const bare = { ...envelope, tripId: null, meta: {} }
    expect(messageKeyFor(bare)).toBe(envelope.eventId)
  })
})

describe('kafkaConfigFromEnv', () => {
  it('parses brokers and Confluent SASL credentials', () => {
    const config = kafkaConfigFromEnv({
      WOS_KAFKA_BROKERS: 'b1:9092, b2:9092',
      WOS_KAFKA_API_KEY: 'key',
      WOS_KAFKA_API_SECRET: 'secret',
    })
    expect(config.brokers).toEqual(['b1:9092', 'b2:9092'])
    expect(config.sasl).toEqual({ mechanism: 'plain', username: 'key', password: 'secret' })
    expect(config.ssl).toBe(true)
  })
  it('goes plaintext without credentials (local redpanda)', () => {
    const config = kafkaConfigFromEnv({ WOS_KAFKA_BROKERS: 'localhost:9092' })
    expect(config.sasl).toBeUndefined()
    expect(config.ssl).toBe(false)
  })
  it('throws an actionable error when brokers are missing', () => {
    expect(() => kafkaConfigFromEnv({})).toThrow(/WOS_KAFKA_BROKERS/)
  })
})

describe('ESM record decoding (Lambda self-managed Kafka event shape)', () => {
  const lambdaEvent = {
    eventSource: 'SelfManagedKafka',
    records: {
      'wos.events.v1-0': [
        {
          topic: 'wos.events.v1',
          partition: 0,
          offset: 42,
          timestamp: 1751500000000,
          timestampType: 'CREATE_TIME',
          key: Buffer.from('trip-1').toString('base64'),
          value: Buffer.from(JSON.stringify(envelope)).toString('base64'),
          headers: [{ 'wos-replay': [116, 114, 117, 101] }],
        },
        {
          topic: 'wos.events.v1',
          partition: 0,
          offset: 43,
          timestamp: 1751500001000,
          timestampType: 'CREATE_TIME',
          key: null,
          value: Buffer.from(JSON.stringify(envelope)).toString('base64'),
          headers: [],
        },
      ],
    },
  }

  it('decodes keys, values, and headers across partitions', () => {
    const records = decodeKafkaEvent(lambdaEvent)
    expect(records).toHaveLength(2)
    expect(records[0]!.key).toBe('trip-1')
    expect(records[0]!.headers['wos-replay']).toBe('true')
    expect(records[1]!.key).toBeNull()
    expect(JSON.parse(records[0]!.value)).toMatchObject({ eventId: envelope.eventId })
  })

  it('parses envelopes out of records', () => {
    const records = decodeKafkaEvent(lambdaEvent)
    const parsed = parseEnvelopeRecord(records[0]!)
    expect(parsed).toEqual(envelope)
  })

  it('throws on records that are not envelopes (poison → DLT path)', () => {
    const poison = {
      records: {
        't-0': [
          {
            topic: 'wos.events.v1',
            partition: 0,
            offset: 1,
            timestamp: 0,
            timestampType: 'CREATE_TIME',
            key: null,
            value: Buffer.from('{"nope":true}').toString('base64'),
            headers: [],
          },
        ],
      },
    }
    const records = decodeKafkaEvent(poison)
    expect(() => parseEnvelopeRecord(records[0]!)).toThrow()
  })
})
