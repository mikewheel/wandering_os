import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  TOPICS,
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  forwardRecords,
  getProducer,
  graphConfigFromEnv,
  kafkaConfigFromEnv,
  produceEnvelopes,
  resolveSecretEnv,
  type Envelope,
  type GraphClient,
  type KafkaRecord,
} from '@wos/shared'
import { ensureGraphRules } from './schema.js'
import { writeEnvelope, type WriterPorts } from './writer.js'
import { createDdbWriterLedger } from './ledger.js'

const log = createLogger('graph-writer')

export interface HandlerDeps {
  ports: WriterPorts
  /** Produce records to wos.graphed.v1 once they are in the graph. */
  forward: (records: KafkaRecord[]) => Promise<void>
}

/**
 * Consumes wos.events.v1 AND wos.derived.v1 (two ESMs, one function, group
 * wos-graph-writer). Derived-topic `live_stats.v1` records are for the
 * live-publisher — not written here. Anything else unparseable throws → ESM
 * retry → DLT.
 *
 * Every record handled, duplicates and `live_stats.v1` included, is then
 * forwarded unchanged to wos.graphed.v1, the live-publisher's only input, so
 * no page renders from a graph that lacks the event. Records keep their key,
 * so a trip's trip_end reaches the live-publisher after all of its earlier
 * events are stored. When a record fails, the ones handled before it are
 * still forwarded and the error is rethrown; the ESM retry sees them as
 * duplicates and forwards them again, which the live-publisher tolerates.
 */
export function createGraphWriterHandler(deps: HandlerDeps) {
  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    const handled: KafkaRecord[] = []
    try {
      for (const record of records) {
        await writeRecord(record, deps.ports)
        handled.push(record)
      }
    } catch (err) {
      await deps.forward(handled).catch((forwardErr: unknown) =>
        log.error('forward after a failed record also failed', { err: forwardErr }),
      )
      throw err
    }
    await deps.forward(handled)
  }
}

async function writeRecord(record: KafkaRecord, ports: WriterPorts): Promise<void> {
  const parsed: unknown = JSON.parse(record.value)
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    (parsed as { schema?: unknown }).schema === 'live_stats.v1'
  ) {
    return
  }
  const envelope: Envelope = envelopeSchema.parse(parsed)
  const outcome = await writeEnvelope(envelope, ports)
  log.info('processed', {
    eventId: envelope.eventId,
    type: envelope.type,
    tripId: envelope.tripId,
    outcome,
    topic: record.topic,
    offset: record.offset,
  })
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
        log,
      },
      forward: async (records) => {
        const producer = await getProducer(kafkaConfigFromEnv(env))
        await forwardRecords(producer, TOPICS.graphed, records)
      },
    }
  }
  return cached
}

export const handler = async (event: unknown): Promise<void> =>
  createGraphWriterHandler(await defaultDeps())(event)
