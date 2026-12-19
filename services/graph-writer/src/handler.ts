import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  TOPICS,
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  getProducer,
  graphConfigFromEnv,
  kafkaConfigFromEnv,
  produceEnvelopes,
  resolveSecretEnv,
  type Envelope,
  type GraphClient,
} from '@wos/shared'
import { ensureGraphRules } from './schema.js'
import { writeEnvelope, type WriterPorts } from './writer.js'
import { createDdbWriterLedger } from './ledger.js'

const log = createLogger('graph-writer')

export interface HandlerDeps {
  ports: WriterPorts
}

/**
 * Consumes wos.events.v1 AND wos.derived.v1 (two ESMs, one function, group
 * wos-graph-writer). Derived-topic `live_stats.v1` records are for the
 * live-publisher — skipped here. Anything else unparseable throws → ESM retry
 * → DLT.
 */
export function createGraphWriterHandler(deps: HandlerDeps) {
  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    for (const record of records) {
      const parsed: unknown = JSON.parse(record.value)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { schema?: unknown }).schema === 'live_stats.v1'
      ) {
        continue
      }
      const envelope: Envelope = envelopeSchema.parse(parsed)
      const outcome = await writeEnvelope(envelope, deps.ports)
      log.info('processed', {
        eventId: envelope.eventId,
        type: envelope.type,
        tripId: envelope.tripId,
        outcome,
        topic: record.topic,
        offset: record.offset,
      })
    }
  }
}

let cached: HandlerDeps | undefined

// Cold-start seam: WOS_GRAPH_SECRET_ARN / WOS_KAFKA_SECRET_ARN resolve here,
// not at deploy time (resolveSecretEnv). A failed resolve leaves `cached`
// unset so the next invocation retries instead of caching a broken container.
const defaultDeps = async (): Promise<HandlerDeps> => {
  if (!cached) {
    const env = await resolveSecretEnv()
    const graphConfig = graphConfigFromEnv(env)
    const graph: GraphClient = createGraphClient(graphConfig)
    await ensureGraphRules(graph, graphConfig.mode, (label, err) =>
      log.error('uniqueness rule not created', { label, err }),
    )
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    })
    cached = {
      ports: {
        graph,
        ledger: createDdbWriterLedger(ddb, env.WOS_LEDGER_TABLE ?? ''),
        revisions: createDdbRevisionStore(ddb, env.WOS_LEDGER_TABLE ?? ''),
        produceBotJob: async (envelope) => {
          const producer = await getProducer(kafkaConfigFromEnv(env))
          await produceEnvelopes(producer, TOPICS.botJobs, [envelope])
        },
      },
    }
  }
  return cached
}

export const handler = async (event: unknown): Promise<void> =>
  createGraphWriterHandler(await defaultDeps())(event)
