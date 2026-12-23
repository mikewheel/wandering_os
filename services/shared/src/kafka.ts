import { Kafka, logLevel, type Producer, type SASLOptions } from 'kafkajs'
import { envelopeSchema, type Envelope } from './schema.js'

/** Topic contract (PRD §5.3). */
export const TOPICS = {
  events: 'wos.events.v1',
  derived: 'wos.derived.v1',
  botJobs: 'wos.bot.jobs.v1',
  /**
   * Live-publisher input: every record the graph-writer has stored, forwarded
   * unchanged. A trip_delete comes before its batch is written, and an edit
   * or a delete also when the write of its batch fails.
   */
  graphed: 'wos.graphed.v1',
  dlt: 'wos.events.dlt',
} as const

/** Header naming the topic a forwarded record was first consumed from. */
export const SOURCE_TOPIC_HEADER = 'wos-source-topic'

/** Header carrying the API Gateway request id of the `/v1/produce` call that accepted the event. */
export const REQUEST_ID_HEADER = 'wos-request-id'

/** Header marking a record that `just replay` re-produced from the archive. Its presence is the mark. */
export const REPLAY_HEADER = 'wos-replay'

export interface KafkaConfig {
  brokers: string[]
  clientId: string
  ssl: boolean
  sasl?: SASLOptions
}

/**
 * Confluent Basic auth is SASL/PLAIN with the API key/secret over TLS; local
 * dev (redpanda) is plaintext. Selected purely by whether credentials exist.
 */
export function kafkaConfigFromEnv(env: Record<string, string | undefined> = process.env): KafkaConfig {
  const brokers = env.WOS_KAFKA_BROKERS?.split(',').map((b) => b.trim()).filter(Boolean)
  if (!brokers || brokers.length === 0) {
    throw new Error('WOS_KAFKA_BROKERS is not set (comma-separated bootstrap servers)')
  }
  const key = env.WOS_KAFKA_API_KEY
  const secret = env.WOS_KAFKA_API_SECRET
  const sasl: SASLOptions | undefined =
    key && secret ? { mechanism: 'plain', username: key, password: secret } : undefined
  return {
    brokers,
    clientId: env.WOS_KAFKA_CLIENT_ID ?? 'wos',
    ssl: sasl !== undefined,
    sasl,
  }
}

export function createKafka(config: KafkaConfig): Kafka {
  return new Kafka({
    clientId: config.clientId,
    brokers: config.brokers,
    ssl: config.ssl,
    sasl: config.sasl,
    logLevel: logLevel.WARN,
  })
}

let sharedProducer: Producer | undefined

/**
 * Lazy singleton producer for Lambda container reuse. Idempotent + acks=all
 * (teaching note #2): the broker dedupes producer retries; consumers must
 * still be idempotent because delivery is at-least-once.
 */
export async function getProducer(config?: KafkaConfig): Promise<Producer> {
  if (!sharedProducer) {
    const kafka = createKafka(config ?? kafkaConfigFromEnv())
    sharedProducer = kafka.producer({ idempotent: true, maxInFlightRequests: 5 })
    await sharedProducer.connect()
  }
  return sharedProducer
}

/** Partition key: the trip is the ordering domain (PRD §5.3). */
export function messageKeyFor(env: Envelope): string {
  if (env.tripId) return env.tripId
  const device = env.meta.device
  if (device && typeof device === 'object' && !Array.isArray(device)) {
    const idfv = device.idfv
    if (typeof idfv === 'string' && idfv.length > 0) return idfv
  }
  return env.eventId
}

/** Produce envelopes with acks=all; optional headers (`wos-request-id`, `wos-replay`). */
export async function produceEnvelopes(
  producer: Producer,
  topic: string,
  envelopes: Envelope[],
  headers?: Record<string, string>,
): Promise<void> {
  await producer.send({
    topic,
    acks: -1,
    messages: envelopes.map((env) => ({
      key: messageKeyFor(env),
      value: JSON.stringify(env),
      headers,
    })),
  })
}

/**
 * Produce consumed records to another topic unchanged: same key (so the same
 * ordering domain), value and headers, plus SOURCE_TOPIC_HEADER.
 */
export async function forwardRecords(
  producer: Producer,
  topic: string,
  records: KafkaRecord[],
): Promise<void> {
  if (records.length === 0) return
  await producer.send({
    topic,
    acks: -1,
    messages: records.map((record) => ({
      key: record.key,
      value: record.value,
      headers: { ...record.headers, [SOURCE_TOPIC_HEADER]: record.topic },
    })),
  })
}

/** One record from a Lambda Kafka event source mapping, decoded. */
export interface KafkaRecord {
  topic: string
  partition: number
  offset: number
  timestamp: number
  key: string | null
  value: string
  headers: Record<string, string>
}

interface RawEsmRecord {
  topic: string
  partition: number
  offset: number
  timestamp: number
  key?: string | null
  value: string
  headers?: Record<string, number[]>[]
}

/**
 * Decode the Lambda self-managed-Kafka ESM event shape: base64 keys/values,
 * headers as arrays of {name: byte[]} maps, records grouped by
 * "topic-partition".
 */
export function decodeKafkaEvent(event: { records: Record<string, RawEsmRecord[]> }): KafkaRecord[] {
  return Object.values(event.records)
    .flat()
    .map((raw) => {
      const headers: Record<string, string> = {}
      for (const header of raw.headers ?? []) {
        for (const [name, bytes] of Object.entries(header)) {
          headers[name] = Buffer.from(bytes).toString('utf8')
        }
      }
      return {
        topic: raw.topic,
        partition: raw.partition,
        offset: raw.offset,
        timestamp: raw.timestamp,
        key: raw.key == null ? null : Buffer.from(raw.key, 'base64').toString('utf8'),
        value: Buffer.from(raw.value, 'base64').toString('utf8'),
        headers,
      }
    })
}

/** Parse a decoded record as a canonical envelope; throws on poison (→ retry → DLT). */
export function parseEnvelopeRecord(record: KafkaRecord): Envelope {
  return envelopeSchema.parse(JSON.parse(record.value))
}

/** When work on a record started, and the clock to measure against. */
export interface RecordTiming {
  /** Epoch milliseconds when work on the record began; adds `tookMs`. */
  startedAt?: number
  /** Defaults to `Date.now`. */
  now?: () => number
}

/**
 * The fields a consumer logs for one record: the event's ids, the record's
 * place in Kafka, `lagMs` since the record was written, `tookMs` since
 * `timing.startedAt`, the `requestId` of the produce call that accepted the
 * event and `replay: true` for a replayed record. Without an envelope the ids
 * come from the record value, so a record that fails validation can still be
 * named. Reads only the ids from the value, so no coordinates or device
 * metadata reach the log line. Never throws.
 */
export function recordFields(
  record: KafkaRecord,
  envelope?: Envelope,
  timing: RecordTiming = {},
): Record<string, unknown> {
  const now = (timing.now ?? Date.now)()
  const headers = record.headers ?? {}
  const fields: Record<string, unknown> = {
    ...idFields(envelope ?? readValue(record.value)),
    topic: record.topic,
    partition: record.partition,
    offset: record.offset,
  }
  if (record.timestamp > 0) fields.lagMs = now - record.timestamp
  if (timing.startedAt !== undefined) fields.tookMs = now - timing.startedAt
  if (headers[REQUEST_ID_HEADER] !== undefined) fields.requestId = headers[REQUEST_ID_HEADER]
  if (headers[REPLAY_HEADER] !== undefined) fields.replay = true
  return fields
}

/**
 * The fields for the one line a consumer logs before it works on a batch: the
 * record count, every event id, one offset span per topic-partition
 * (`wos.events.v1/3:1339-1341`), the distinct request ids and `replay: true`
 * when any record was replayed. Values without an event id (live statistics,
 * invalid JSON) are counted and spanned but have no id to list. Never throws.
 */
export function batchFields(records: KafkaRecord[]): Record<string, unknown> {
  const eventIds: string[] = []
  const requestIds = new Set<string>()
  const spans = new Map<string, { first: number; last: number }>()
  let replay = false
  for (const record of records) {
    const { eventId } = idFields(readValue(record.value))
    if (typeof eventId === 'string') eventIds.push(eventId)
    const where = `${record.topic}/${record.partition}`
    const span = spans.get(where)
    if (span) {
      span.first = Math.min(span.first, record.offset)
      span.last = Math.max(span.last, record.offset)
    } else {
      spans.set(where, { first: record.offset, last: record.offset })
    }
    const headers = record.headers ?? {}
    if (headers[REQUEST_ID_HEADER] !== undefined) requestIds.add(headers[REQUEST_ID_HEADER])
    if (headers[REPLAY_HEADER] !== undefined) replay = true
  }
  const fields: Record<string, unknown> = {
    count: records.length,
    eventIds,
    spans: [...spans].map(([where, { first, last }]) =>
      first === last ? `${where}:${first}` : `${where}:${first}-${last}`,
    ),
  }
  if (requestIds.size > 0) fields.requestIds = [...requestIds]
  if (replay) fields.replay = true
  return fields
}

function readValue(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** eventId, seq, type and tripId when `source` has a string eventId; nothing else from it. */
function idFields(source: unknown): Record<string, unknown> {
  if (typeof source !== 'object' || source === null) return {}
  const { eventId, seq, type, tripId } = source as Record<string, unknown>
  if (typeof eventId !== 'string') return {}
  const fields: Record<string, unknown> = { eventId }
  if (typeof seq === 'string') fields.seq = seq
  if (typeof type === 'string') fields.type = type
  if (typeof tripId === 'string' || tripId === null) fields.tripId = tripId
  return fields
}
