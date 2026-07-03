import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RedpandaContainer, type StartedRedpandaContainer } from '@testcontainers/redpanda'
import {
  createKafka,
  kafkaConfigFromEnv,
  messageKeyFor,
  produceEnvelopes,
  TOPICS,
  type Envelope,
} from '../src/index.js'

const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const envelope = (n: number): Envelope => ({
  schema: 1,
  eventId: `0197d2a6-aaaa-4bbb-8ccc-00000000000${n}`,
  type: 'note',
  createdAt: `2026-07-02T12:00:0${n}.000Z`,
  tzOffsetMin: null,
  tripId: 'trip-int',
  streamSessionId: null,
  text: `note ${n}`,
  meta: {},
})

// PRD §15: produce→consume round-trip against a real broker (Redpanda).
describe.skipIf(!dockerUp)('kafka round-trip (testcontainers Redpanda)', () => {
  let container: StartedRedpandaContainer

  beforeAll(async () => {
    // First run pulls the image — allow for slow networks (observed ~7 min cold).
    container = await new RedpandaContainer('docker.redpanda.com/redpandadata/redpanda:v24.2.4').start()
  }, 480_000)

  afterAll(async () => {
    await container?.stop()
  })

  it('produces envelopes with acks=all and reads them back in order, keyed by trip', async () => {
    const kafka = createKafka(kafkaConfigFromEnv({ WOS_KAFKA_BROKERS: container.getBootstrapServers() }))
    const admin = kafka.admin()
    await admin.connect()
    await admin.createTopics({ topics: [{ topic: TOPICS.events, numPartitions: 6 }] })
    await admin.disconnect()

    const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 5 })
    await producer.connect()
    const envelopes = [envelope(1), envelope(2), envelope(3)]
    await produceEnvelopes(producer, TOPICS.events, envelopes)
    await producer.disconnect()

    const consumer = kafka.consumer({ groupId: 'wos-test' })
    await consumer.connect()
    await consumer.subscribe({ topic: TOPICS.events, fromBeginning: true })
    const seen: { key: string; eventId: string; partition: number }[] = []
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for records')), 30_000)
      consumer
        .run({
          eachMessage: async ({ message, partition }) => {
            seen.push({
              key: message.key!.toString(),
              eventId: JSON.parse(message.value!.toString()).eventId,
              partition,
            })
            if (seen.length === envelopes.length) {
              clearTimeout(timer)
              resolve()
            }
          },
        })
        .catch(reject)
    })
    await consumer.disconnect()

    // same trip key → same partition → total order within the trip (teaching note #1)
    expect(new Set(seen.map((s) => s.key))).toEqual(new Set([messageKeyFor(envelopes[0]!)]))
    expect(new Set(seen.map((s) => s.partition)).size).toBe(1)
    expect(seen.map((s) => s.eventId)).toEqual(envelopes.map((e) => e.eventId))
  }, 120_000)
})
