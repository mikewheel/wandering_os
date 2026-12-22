import { describe, expect, it, vi } from 'vitest'
import type { Producer, ProducerRecord } from 'kafkajs'
import {
  kafkaConfigFromEnv,
  messageKeyFor,
  batchFields,
  decodeKafkaEvent,
  forwardRecords,
  parseEnvelopeRecord,
  produceEnvelopes,
  recordFields,
  REPLAY_HEADER,
  REQUEST_ID_HEADER,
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
      record({ offset: 8, headers: { 'wos-request-id': 'Ix2rChLRIAMEZIw=' } }),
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
        {
          key: 'trip-1',
          value: JSON.stringify(envelope),
          headers: { 'wos-request-id': 'Ix2rChLRIAMEZIw=', [SOURCE_TOPIC_HEADER]: 'wos.events.v1' },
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

describe('record headers', () => {
  it('names the request id and replay headers', () => {
    expect(REQUEST_ID_HEADER).toBe('wos-request-id')
    expect(REPLAY_HEADER).toBe('wos-replay')
  })
})

describe('produceEnvelopes', () => {
  it('sends each envelope keyed by its trip, acks=all, with the headers on every record', async () => {
    const send = vi.fn(async () => [])
    const second: Envelope = { ...envelope, eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000002' }
    await produceEnvelopes({ send } as unknown as Producer, TOPICS.events, [envelope, second], {
      [REQUEST_ID_HEADER]: 'Ix2rChLRIAMEZIw=',
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({
      topic: 'wos.events.v1',
      acks: -1,
      messages: [
        { key: 'trip-1', value: JSON.stringify(envelope), headers: { 'wos-request-id': 'Ix2rChLRIAMEZIw=' } },
        { key: 'trip-1', value: JSON.stringify(second), headers: { 'wos-request-id': 'Ix2rChLRIAMEZIw=' } },
      ],
    })
  })

  it('sends records without headers when it is given none', async () => {
    const send = vi.fn(async (_record: ProducerRecord) => [])
    await produceEnvelopes({ send } as unknown as Producer, TOPICS.botJobs, [envelope])
    expect(send.mock.calls[0]![0].messages.map((message) => message.headers)).toEqual([undefined])
  })
})

describe('recordFields — what a consumer logs for a record', () => {
  const sent = Date.parse('2026-12-21T23:54:20.854Z')
  const stamped: Envelope = { ...envelope, seq: '01KD0000000000000000000000' }
  const record = (over: Partial<KafkaRecord> = {}): KafkaRecord => ({
    topic: 'wos.events.v1',
    partition: 3,
    offset: 1339,
    timestamp: sent,
    key: 'trip-1',
    value: JSON.stringify(stamped),
    headers: {},
    ...over,
  })
  const clock = (ms: number) => () => sent + ms

  it('gives the envelope ids, the position in Kafka and the time since the record was written', () => {
    expect(recordFields(record(), stamped, { now: clock(1363) })).toEqual({
      eventId: envelope.eventId,
      seq: '01KD0000000000000000000000',
      type: 'note',
      tripId: 'trip-1',
      topic: 'wos.events.v1',
      partition: 3,
      offset: 1339,
      lagMs: 1363,
    })
  })

  it('adds tookMs when told when work on the record started', () => {
    expect(recordFields(record(), stamped, { now: clock(3091), startedAt: sent + 2773 })).toMatchObject({
      lagMs: 3091,
      tookMs: 318,
    })
  })

  it('adds requestId only for a record with the request id header', () => {
    const withId = record({ headers: { [REQUEST_ID_HEADER]: 'Ix2rChLRIAMEZIw=' } })
    expect(recordFields(withId, stamped).requestId).toBe('Ix2rChLRIAMEZIw=')
    expect(recordFields(record(), stamped)).not.toHaveProperty('requestId')
  })

  it('adds replay: true only for a record with the replay header', () => {
    expect(recordFields(record({ headers: { [REPLAY_HEADER]: 'true' } }), stamped).replay).toBe(true)
    expect(recordFields(record(), stamped)).not.toHaveProperty('replay')
  })

  it('reads the ids from the record value when no envelope is given', () => {
    const poison = JSON.stringify({ ...stamped, type: 'teleport', meta: { lat: 1, lon: 2 } })
    expect(recordFields(record({ value: poison }), undefined, { now: clock(5) })).toEqual({
      eventId: envelope.eventId,
      seq: '01KD0000000000000000000000',
      type: 'teleport',
      tripId: 'trip-1',
      topic: 'wos.events.v1',
      partition: 3,
      offset: 1339,
      lagMs: 5,
    })
  })

  it('gives the position alone for a value that holds no ids', () => {
    for (const value of ['not json', '42', 'null', '{"schema":"live_stats.v1","km":1.2}']) {
      expect(recordFields(record({ value }), undefined, { now: clock(5) })).toEqual({
        topic: 'wos.events.v1',
        partition: 3,
        offset: 1339,
        lagMs: 5,
      })
    }
  })

  it('keeps a null trip id and leaves out a seq the envelope lacks', () => {
    const untripped = { ...envelope, tripId: null }
    const fields = recordFields(record({ value: JSON.stringify(untripped) }), untripped)
    expect(fields.tripId).toBeNull()
    expect(fields).not.toHaveProperty('seq')
  })

  it('leaves out lagMs for a record without a timestamp', () => {
    expect(recordFields(record({ timestamp: -1 }), stamped)).not.toHaveProperty('lagMs')
    expect(recordFields(record({ timestamp: Number.NaN }), stamped)).not.toHaveProperty('lagMs')
  })

  it('does not throw for a record built without headers', () => {
    const bare = { ...record(), headers: undefined } as unknown as KafkaRecord
    expect(recordFields(bare, stamped)).toMatchObject({ eventId: envelope.eventId, offset: 1339 })
    expect(batchFields([bare])).toMatchObject({ count: 1, eventIds: [envelope.eventId] })
  })
})

describe('batchFields — one line for a whole batch', () => {
  const record = (over: Partial<KafkaRecord>): KafkaRecord => ({
    topic: 'wos.events.v1',
    partition: 0,
    offset: 0,
    timestamp: 1751500000000,
    key: 'trip-1',
    value: JSON.stringify(envelope),
    headers: {},
    ...over,
  })
  const id = (n: number) => `0197d2a6-aaaa-4bbb-8ccc-00000000000${n}`

  it('counts the records, lists the event ids and gives one offset span per topic-partition', () => {
    expect(
      batchFields([
        record({ partition: 3, offset: 1339, value: JSON.stringify({ ...envelope, eventId: id(1) }) }),
        record({ partition: 3, offset: 1341, value: JSON.stringify({ ...envelope, eventId: id(2) }) }),
        record({ partition: 3, offset: 1340, value: JSON.stringify({ ...envelope, eventId: id(3) }) }),
        record({ topic: 'wos.derived.v1', partition: 1, offset: 7, value: JSON.stringify({ ...envelope, eventId: id(4) }) }),
      ]),
    ).toEqual({
      count: 4,
      eventIds: [id(1), id(2), id(3), id(4)],
      spans: ['wos.events.v1/3:1339-1341', 'wos.derived.v1/1:7'],
    })
  })

  it('skips values without an event id, such as live statistics and invalid JSON', () => {
    expect(
      batchFields([
        record({ offset: 1, value: '{"schema":"live_stats.v1","tripId":"trip-1","km":1.2}' }),
        record({ offset: 2, value: '{"schema":9' }),
        record({ offset: 3, value: JSON.stringify({ ...envelope, eventId: 42 }) }),
        record({ offset: 4 }),
      ]),
    ).toEqual({ count: 4, eventIds: [envelope.eventId], spans: ['wos.events.v1/0:1-4'] })
  })

  it('lists each request id once, and marks a batch that holds a replayed record', () => {
    expect(
      batchFields([
        record({ offset: 1, headers: { [REQUEST_ID_HEADER]: 'req-a' } }),
        record({ offset: 2, headers: { [REQUEST_ID_HEADER]: 'req-a' } }),
        record({ offset: 3, headers: { [REQUEST_ID_HEADER]: 'req-b' } }),
        record({ offset: 4, headers: { [REPLAY_HEADER]: 'true' } }),
      ]),
    ).toMatchObject({ requestIds: ['req-a', 'req-b'], replay: true })
  })

  it('leaves out requestIds and replay when no record carries the headers', () => {
    const fields = batchFields([record({})])
    expect(fields).not.toHaveProperty('requestIds')
    expect(fields).not.toHaveProperty('replay')
  })

  it('describes an empty batch', () => {
    expect(batchFields([])).toEqual({ count: 0, eventIds: [], spans: [] })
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
