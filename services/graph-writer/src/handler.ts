import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  REQUEST_ID_HEADER,
  TOPICS,
  batchFields,
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  decodeKafkaEvent,
  envelopeSchema,
  forwardRecords,
  getProducer,
  graphConfigFromEnv,
  isRevision,
  kafkaConfigFromEnv,
  produceEnvelopes,
  recordFields,
  resolveSecretEnv,
  type Envelope,
  type GraphClient,
  type KafkaRecord,
  type Logger,
} from '@wos/shared'
import { ensureGraphRules } from './schema.js'
import { canJoinRun, writeFixes } from './runs.js'
import { writeEnvelope, type WriterPorts } from './writer.js'
import { createDdbWriterLedger } from './ledger.js'

const log = createLogger('graph-writer')

/** The writer's ports, with a bot-job producer that also takes headers for the job's record. */
export type GraphWriterPorts = Omit<WriterPorts, 'produceBotJob'> & {
  produceBotJob: (envelope: Envelope, headers?: Record<string, string>) => Promise<void>
}

export interface HandlerDeps {
  ports: GraphWriterPorts
  /**
   * Produce records to wos.graphed.v1: a trip_delete before the batch is
   * written, the others once in the graph, and the edits and deletes of a
   * batch whose write failed.
   */
  forward: (records: KafkaRecord[]) => Promise<void>
  /** Runs before the first write of each batch, after the trip_deletes are forwarded. */
  prepare?: () => Promise<void>
  log?: Logger
}

/**
 * Consumes wos.events.v1 AND wos.derived.v1 (two ESMs, one function, group
 * wos-graph-writer). Derived-topic `live_stats.v1` records are for the
 * live-publisher — not written here. Anything else unparseable throws → ESM
 * retry → DLT.
 *
 * Records are written in order, one at a time, except that consecutive fixes
 * of a trip can share a transaction (runs.ts).
 *
 * Every record handled, duplicates and `live_stats.v1` included, is then
 * forwarded unchanged to wos.graphed.v1, the live-publisher's only input, so
 * no page renders from a graph that lacks the event. Records keep their key,
 * so a trip's trip_end reaches the live-publisher after all of its earlier
 * events are stored. When a record fails, the ones handled before it are
 * still forwarded and the error is rethrown; the ESM retry sees them as
 * duplicates and forwards them again, which the live-publisher tolerates.
 *
 * Two kinds of record are forwarded without being in the graph. The
 * publishers read both from the ledger, so a page follows them while the
 * graph is unreachable and the batch is retried:
 * - A trip_delete: its tombstone is stored and it is forwarded before any
 *   record of the batch is written.
 * - The edits and deletes of a batch whose write failed, the failed record
 *   included (`forwardAfterFailure`). When the write succeeds they wait for
 *   it, because the writer can record what takes a stay off the page.
 * Every retry forwards them again, and so does the delivery that stores
 * them. The live-publisher repeats what it did (live-publisher README,
 * "Duplicates and cost").
 *
 * A bot job carries the `wos-request-id` header of the record that asked for it.
 */
export function createGraphWriterHandler(deps: HandlerDeps) {
  const logger = deps.log ?? log
  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    logger.info('batch', batchFields(records))
    const takedowns = await forwardTripDeletes(records, deps, logger)
    const rest = (handled: KafkaRecord[]) => handled.filter((record) => !takedowns.has(record))
    const handled: KafkaRecord[] = []
    try {
      await deps.prepare?.()
      while (handled.length < records.length) {
        const fixes = fixesFrom(records, handled.length)
        if (fixes.length > 1) {
          await writeFixRecords(fixes, handled, deps.ports, logger)
        } else {
          const record = records[handled.length]!
          await writeRecord(record, deps.ports, logger)
          handled.push(record)
        }
      }
    } catch (err) {
      logger.error('record failed', { ...recordFields(records[handled.length]!), err })
      await forwardAfterFailure(rest(handled), records.slice(handled.length), deps, logger)
      throw err
    }
    await deps.forward(rest(handled))
  }
}

/**
 * Store the tombstone of each trip_delete in the batch and forward them, in
 * batch order, before the batch is written. Returns the records forwarded. A
 * record that cannot be read is passed over here and fails in the write. A
 * trip_delete already graphed is forwarded as a duplicate and leaves the
 * ledger as it is, so a trip the owner restored by hand stays restored
 * (docs/UNPUBLISH_PLAN.md).
 */
async function forwardTripDeletes(
  records: KafkaRecord[],
  deps: HandlerDeps,
  logger: Logger,
): Promise<Set<KafkaRecord>> {
  const tripDeletes = records.flatMap((record) => {
    const envelope = tripDeleteOf(record)
    return envelope ? [{ record, envelope }] : []
  })
  if (tripDeletes.length === 0) return new Set()
  for (const { record, envelope } of tripDeletes) {
    try {
      if (await deps.ports.ledger.hasGraphed(envelope.eventId)) continue
      await deps.ports.ledger.recordTripDeleted(envelope.tripId!, envelope.createdAt)
    } catch (err) {
      logger.error('record failed', { ...recordFields(record, envelope), err })
      throw err
    }
  }
  await deps.forward(tripDeletes.map(({ record }) => record))
  for (const { record, envelope } of tripDeletes) {
    logger.info('trip_delete forwarded', recordFields(record, envelope))
  }
  return new Set(tripDeletes.map(({ record }) => record))
}

/**
 * Forward what the live-publisher can use of a batch whose write failed: the
 * records stored before the failure, and the edits and deletes among those
 * that were not. A failed forward is logged, and the write's own error goes to
 * the ESM.
 */
async function forwardAfterFailure(
  stored: KafkaRecord[],
  notStored: KafkaRecord[],
  deps: HandlerDeps,
  logger: Logger,
): Promise<void> {
  const revisions = notStored.flatMap((record) => {
    const envelope = envelopeOf(record)
    return envelope && isRevision(envelope) ? [{ record, envelope }] : []
  })
  try {
    await deps.forward([...stored, ...revisions.map(({ record }) => record)])
  } catch (err) {
    logger.error('forward after a failed record also failed', { err })
    return
  }
  for (const { record, envelope } of revisions) {
    logger.info('revision forwarded', recordFields(record, envelope))
  }
}

/** The envelope of a trip_delete record; undefined for any other record, readable or not. */
function tripDeleteOf(record: KafkaRecord): Envelope | undefined {
  const envelope = envelopeOf(record)
  return envelope?.type === 'trip_delete' ? envelope : undefined
}

/** The record's envelope; undefined when it holds none, readable or not. */
function envelopeOf(record: KafkaRecord): Envelope | undefined {
  let value: unknown
  try {
    value = JSON.parse(record.value)
  } catch {
    return undefined
  }
  const parsed = envelopeSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

interface FixRecord {
  record: KafkaRecord
  envelope: Envelope
}

/**
 * The fixes that writeFixes can take together from `records[from]` on: of one
 * trip, each there once, with no other record between them.
 */
function fixesFrom(records: KafkaRecord[], from: number): FixRecord[] {
  const fixes: FixRecord[] = []
  const ids = new Set<string>()
  for (const record of records.slice(from)) {
    const envelope = envelopeOf(record)
    if (!envelope || !canJoinRun(envelope) || ids.has(envelope.eventId)) break
    if (fixes.length > 0 && envelope.tripId !== fixes[0]!.envelope.tripId) break
    fixes.push({ record, envelope })
    ids.add(envelope.eventId)
  }
  return fixes
}

/**
 * Write the fixes, and add each record to `handled` once its fix is stored.
 * The `processed` lines of a run carry the time the whole run took and its size.
 */
async function writeFixRecords(
  fixes: FixRecord[],
  handled: KafkaRecord[],
  ports: GraphWriterPorts,
  logger: Logger,
): Promise<void> {
  let startedAt = Date.now()
  let next = 0
  for await (const { count, outcome } of writeFixes(fixes.map(({ envelope }) => envelope), ports)) {
    for (const { record, envelope } of fixes.slice(next, next + count)) {
      logger.info('processed', {
        ...recordFields(record, envelope, { startedAt }),
        outcome,
        ...(count > 1 ? { runSize: count } : {}),
      })
      handled.push(record)
    }
    next += count
    startedAt = Date.now()
  }
}

/** Ports for one record: its bot job, if any, carries the record's request id. */
function portsFor(record: KafkaRecord, ports: GraphWriterPorts): WriterPorts {
  const requestId = record.headers[REQUEST_ID_HEADER]
  if (requestId === undefined) return ports
  return {
    ...ports,
    produceBotJob: (envelope) => ports.produceBotJob(envelope, { [REQUEST_ID_HEADER]: requestId }),
  }
}

async function writeRecord(record: KafkaRecord, ports: GraphWriterPorts, logger: Logger): Promise<void> {
  const startedAt = Date.now()
  const parsed: unknown = JSON.parse(record.value)
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    (parsed as { schema?: unknown }).schema === 'live_stats.v1'
  ) {
    return
  }
  const envelope: Envelope = envelopeSchema.parse(parsed)
  const outcome = await writeEnvelope(envelope, portsFor(record, ports))
  logger.info('processed', { ...recordFields(record, envelope, { startedAt }), outcome })
}

let cached: HandlerDeps | undefined

// Cold-start seam: WOS_GRAPH_SECRET_ARN / WOS_KAFKA_SECRET_ARN resolve here,
// not at deploy time (resolveSecretEnv). A failed resolve leaves `cached`
// unset so the next invocation retries instead of caching a broken container.
// The uniqueness rules are created before the first write of the container,
// after the batch's trip_deletes are forwarded, so a graph that does not
// answer does not hold back a takedown.
const defaultDeps = async (): Promise<HandlerDeps> => {
  if (!cached) {
    const env = await resolveSecretEnv()
    const graphConfig = graphConfigFromEnv(env)
    const graph: GraphClient = createGraphClient(graphConfig)
    let rules: Promise<void> | undefined
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    })
    cached = {
      ports: {
        graph,
        ledger: createDdbWriterLedger(ddb, env.WOS_LEDGER_TABLE ?? ''),
        revisions: createDdbRevisionStore(ddb, env.WOS_LEDGER_TABLE ?? ''),
        produceBotJob: async (envelope, headers) => {
          const producer = await getProducer(kafkaConfigFromEnv(env))
          await produceEnvelopes(producer, TOPICS.botJobs, [envelope], headers)
        },
        log,
      },
      forward: async (records) => {
        const producer = await getProducer(kafkaConfigFromEnv(env))
        await forwardRecords(producer, TOPICS.graphed, records)
      },
      prepare: () =>
        (rules ??= ensureGraphRules(graph, graphConfig.mode, (label, err) =>
          log.error('uniqueness rule not created', { label, err }),
        )),
    }
  }
  return cached
}

export const handler = async (event: unknown): Promise<void> =>
  createGraphWriterHandler(await defaultDeps())(event)
