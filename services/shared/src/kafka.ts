import { Kafka, logLevel, type Producer, type SASLOptions } from 'kafkajs'
import { envelopeSchema, type Envelope } from './schema.js'

/** Topic contract (PRD §5.3). */
export const TOPICS = {
  events: 'wos.events.v1',
  derived: 'wos.derived.v1',
  botJobs: 'wos.bot.jobs.v1',
  /** Every record the graph-writer has stored, forwarded unchanged (live-publisher input). */
  graphed: 'wos.graphed.v1',
  dlt: 'wos.events.dlt',
} as const

/** Header naming the topic a forwarded record was first consumed from. */
export const SOURCE_TOPIC_HEADER = 'wos-source-topic'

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

/** Produce envelopes with acks=all; optional headers (e.g. `wos-replay`). */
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
