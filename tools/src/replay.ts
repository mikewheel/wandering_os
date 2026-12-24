#!/usr/bin/env npx tsx
/**
 * just replay [--trip <id>] [--since <iso>] [--reset] [--dry-run]
 *
 * `--since` takes a date (2026-07-04, midnight UTC) or a time
 * (2026-07-04T18:00:00Z).
 *
 * Stream archived envelopes from S3 in seq order and re-produce them to
 * wos.events.v1 with the `wos-replay: true` header (PRD §6.3). The graph is a
 * disposable projection: replay is the disaster-recovery and
 * reprocess-after-schema-change tool. `--reset` clears the chain positions of
 * the trip in `--trip`, or of every trip in the ledger, before it reads the
 * archive, because they may name nodes of a lost graph. After that it clears
 * the `graphed` status of the events it sends, so the writer reprocesses them.
 * With `--since`, the positions stay.
 *
 * A trip with an archived `trip_delete` stays deleted: the tombstone of every
 * archived `trip_delete` goes into the ledger before anything is sent, the
 * `trip_delete` events in scope are sent, and the other events of those trips
 * are left out.
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  REPLAY_HEADER,
  TOPICS,
  createDdbRevisionStore,
  createDdbTripTombstoneStore,
  createKafka,
  deletedTripIds,
  envelopeSchema,
  isRevision,
  kafkaConfigFromEnv,
  produceEnvelopes,
  readTripStates,
  type Envelope,
  type RevisionStore,
  type TripTombstoneStore,
} from '@wos/shared'

type Kafka = ReturnType<typeof createKafka>

export interface ReplayScope {
  trip?: string
  since?: string
}

/** Scope filter — pure, unit-tested. */
export function inScope(envelope: Envelope, scope: ReplayScope): boolean {
  if (scope.trip !== undefined && envelope.tripId !== scope.trip) return false
  if (scope.since !== undefined && Date.parse(envelope.createdAt) < Date.parse(scope.since)) return false
  return true
}

/**
 * What a replay sends of the envelopes in scope: all but the events of a trip
 * that has a `trip_delete` anywhere in the archive. The `trip_delete` events
 * in scope are sent, so the graph-writer removes what the graph still holds.
 */
export function withoutDeletedTrips(
  scoped: Envelope[],
  tripDeletes: Envelope[],
): { send: Envelope[]; leftOut: number } {
  const deleted = deletedTripIds(tripDeletes)
  const send = scoped.filter(
    (env) => env.type === 'trip_delete' || env.tripId === null || !deleted.has(env.tripId),
  )
  return { send, leftOut: scoped.length - send.length }
}

/** Replay order is receipt order (seq), the same order the bus saw (PRD §6.3). */
export function sortForReplay(envelopes: Envelope[]): Envelope[] {
  return [...envelopes].sort((a, b) => (a.seq ?? '').localeCompare(b.seq ?? ''))
}

export interface ReplayArgs extends ReplayScope {
  reset: boolean
  dryRun: boolean
}

const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/

/** An ISO date, which means midnight UTC, or an ISO time with its offset. */
function isIsoInstant(value: string): boolean {
  if (!SINCE_RE.test(value) || Number.isNaN(Date.parse(value))) return false
  // Date.parse reads February 30 as March 2
  const day = value.slice(0, 10)
  return new Date(day).toISOString().startsWith(day)
}

export function parseArgs(argv: string[]): ReplayArgs {
  const result: ReplayArgs = { reset: false, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (!next?.trim() || next.startsWith('--')) throw new Error(`${arg} needs a value`)
      return next
    }
    if (arg === '--trip') result.trip = value()
    else if (arg === '--since') result.since = value()
    else if (arg === '--reset') result.reset = true
    else if (arg === '--dry-run') result.dryRun = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (result.since !== undefined && !isIsoInstant(result.since)) {
    throw new Error(
      `--since takes a date such as 2026-07-04 (midnight UTC) or a time such as 2026-07-04T18:00:00Z, got: ${result.since}`,
    )
  }
  return result
}

/**
 * Forget where the graph-writer left a trip's chains, and its counts, so that a
 * replay builds them anew. Returns whether the ledger has a row for the trip.
 */
export async function clearTripPositions(
  ddb: DynamoDBDocumentClient,
  table: string,
  tripId: string,
): Promise<boolean> {
  const Key = { pk: `TRIP#${tripId}`, sk: 'STATE' }
  const { Item } = await ddb.send(new GetCommand({ TableName: table, Key, ConsistentRead: true }))
  const names = Object.keys(Item ?? {}).filter((name) => /^((first|last)(Event|Geo)|count_)/.test(name))
  if (names.length === 0) return Item !== undefined
  await ddb.send(
    new UpdateCommand({
      TableName: table,
      Key,
      UpdateExpression: `REMOVE ${names.map((name) => `#${name}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
    }),
  )
  return true
}

/**
 * The trips whose chain positions `--reset` clears. With `--since` the earlier
 * part of a trip is not sent again, so its position still holds.
 */
async function tripsToClear(
  ddb: DynamoDBDocumentClient,
  table: string | undefined,
  args: ReplayArgs,
): Promise<string[]> {
  if (!args.reset || args.dryRun) return []
  if (!table) throw new Error('WOS_LEDGER_TABLE is not set (needed for --reset)')
  if (args.since !== undefined) return []
  if (args.trip !== undefined) return [args.trip]
  return (await readTripStates(ddb, table)).map(({ tripId }) => tripId)
}

/** Records the tombstone of each `trip_delete`. Returns how many trips are deleted. */
export async function recordTombstones(store: TripTombstoneStore, tripDeletes: Envelope[]): Promise<number> {
  for (const env of tripDeletes) await store.record(env.tripId!, env.createdAt)
  return deletedTripIds(tripDeletes).size
}

/** Returns how many edits and deletes were recorded. */
export async function recordRevisions(store: RevisionStore, envelopes: Envelope[]): Promise<number> {
  const revisions = envelopes.filter(isRevision)
  for (const env of revisions) await store.record(env)
  return revisions.length
}

/**
 * Bring the ledger up to date before anything is sent. The tombstones of
 * deleted trips go in first, from every archived `trip_delete`, then edits and
 * deletes: if the ledger was lost, a deleted trip or event would otherwise be
 * public again until the replay reaches its delete.
 */
export async function prepareLedger(
  ddb: DynamoDBDocumentClient,
  table: string | undefined,
  envelopes: Envelope[],
  args: ReplayArgs,
  tripDeletes: Envelope[] = [],
): Promise<void> {
  if (!args.reset && !envelopes.some(isRevision) && tripDeletes.length === 0) return
  if (!table) {
    throw new Error(
      'WOS_LEDGER_TABLE is not set (needed for --reset, to replay edits and deletes, and when the archive holds a trip_delete)',
    )
  }
  const deletedTrips = await recordTombstones(createDdbTripTombstoneStore(ddb, table), tripDeletes)
  if (deletedTrips > 0) console.log(`recorded the tombstones of ${deletedTrips} deleted trips in the ledger`)
  const recorded = await recordRevisions(createDdbRevisionStore(ddb, table), envelopes)
  if (recorded > 0) console.log(`recorded ${recorded} edits and deletes in the ledger`)
  if (!args.reset) return

  for (const env of envelopes) {
    await ddb.send(
      new UpdateCommand({
        TableName: table,
        Key: { pk: `EV#${env.eventId}`, sk: 'META' },
        UpdateExpression: 'REMOVE graphedAt',
      }),
    )
  }
  console.log(`cleared graphedAt on ${envelopes.length} ledger rows (writer will reprocess)`)
}

/** The envelopes in scope, and every `trip_delete` of the archive. */
async function readArchive(
  s3: S3Client,
  bucket: string,
  scope: ReplayScope,
): Promise<{ scoped: Envelope[]; tripDeletes: Envelope[] }> {
  const scoped: Envelope[] = []
  const tripDeletes: Envelope[] = []
  for await (const envelope of listArchivedEnvelopes(s3, bucket)) {
    if (envelope.type === 'trip_delete') tripDeletes.push(envelope)
    if (inScope(envelope, scope)) scoped.push(envelope)
  }
  return { scoped, tripDeletes }
}

/** The archived event, or an error that names the object. */
function parseArchived(key: string, text: string): Envelope {
  try {
    return envelopeSchema.parse(JSON.parse(text))
  } catch (err) {
    throw new Error(`${key} is not a valid event: ${(err as Error).message}`, { cause: err })
  }
}

async function* listArchivedEnvelopes(s3: S3Client, bucket: string): AsyncGenerator<Envelope> {
  for await (const key of listEventKeys(s3, bucket)) {
    const body = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    yield parseArchived(key, await body.Body!.transformToString())
  }
}

async function* listEventKeys(s3: S3Client, bucket: string): AsyncGenerator<string> {
  let token: string | undefined
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: 'events/', ContinuationToken: token }),
    )
    for (const object of page.Contents ?? []) {
      if (object.Key?.endsWith('/event.json')) yield object.Key
    }
    token = page.NextContinuationToken
  } while (token)
}

class NoEventError extends Error {
  constructor(bucket: string, { trip, since }: ReplayScope = {}) {
    const flags = [trip && `--trip ${trip}`, since && `--since ${since}`].filter(Boolean)
    super(
      `no archived event matches: check WOS_ARCHIVE_BUCKET (${bucket})${flags.length > 0 ? ` and ${flags.join(' ')}` : ''}`,
    )
  }
}

const PRODUCER_CONFIG = { idempotent: true, maxInFlightRequests: 5 }

/** Without both a key and a secret, `kafkaConfigFromEnv` connects without encryption and sign-in. */
function kafkaFromEnv(): Kafka {
  const { WOS_KAFKA_API_KEY: key, WOS_KAFKA_API_SECRET: secret } = process.env
  if (!key !== !secret) {
    throw new Error(
      `${key ? 'WOS_KAFKA_API_SECRET' : 'WOS_KAFKA_API_KEY'} is not set (set both the key and the secret, or neither for a broker without sign-in)`,
    )
  }
  return createKafka(kafkaConfigFromEnv())
}

/** Connects and signs in once, so that a wrong address or key stops the run before it changes anything. */
async function checkKafka(kafka: Kafka): Promise<void> {
  const producer = kafka.producer(PRODUCER_CONFIG)
  try {
    await producer.connect()
  } catch (err) {
    throw new Error(
      `cannot connect to Kafka: ${(err as Error).message}\nNothing was changed. Check WOS_KAFKA_BROKERS, WOS_KAFKA_API_KEY and WOS_KAFKA_API_SECRET.`,
      { cause: err },
    )
  } finally {
    await producer.disconnect()
  }
}

/**
 * `--reset` clears the chain positions before the archive is read, which takes
 * minutes. An event that arrives after that sets the position of its trip anew,
 * and the graph-writer links what the replay sends around it. Cleared after the
 * reading, the position would forget an event that arrived meanwhile and is
 * not sent again, and the next one would not be linked to it.
 */
export async function replay(argv: string[]): Promise<void> {
  const args = parseArgs(argv)
  const bucket = process.env.WOS_ARCHIVE_BUCKET
  if (!bucket) throw new Error('WOS_ARCHIVE_BUCKET is not set')
  const table = process.env.WOS_LEDGER_TABLE
  const kafka = args.dryRun ? undefined : kafkaFromEnv()
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const s3 = new S3Client({})

  const tripIds = await tripsToClear(ddb, table, args)
  if (kafka) await checkKafka(kafka)
  if (tripIds.length > 0 && (await listEventKeys(s3, bucket).next()).done) throw new NoEventError(bucket)
  let cleared = 0
  try {
    for (const tripId of tripIds) if (await clearTripPositions(ddb, table!, tripId)) cleared += 1
    if (cleared > 0) console.log(`cleared the chain positions of ${cleared} trips`)
    await sendArchive(s3, bucket, ddb, table, args, kafka)
  } catch (err) {
    // a mistyped --trip: nothing was cleared, and another run would find no event either
    if (tripIds.length === 0 || (cleared === 0 && err instanceof NoEventError)) throw err
    throw new Error(
      `${(err as Error).message}\nThe replay is not complete, and the chain positions of up to ${tripIds.length} trips are cleared: run the replay again, or the next event of a trip is not linked to its earlier ones. When an archived event is not valid, correct it or the schema first. A run with --dry-run reads the whole archive and changes nothing.`,
      { cause: err },
    )
  }
}

/** Read the archive, bring the ledger up to date and send the events in scope. Without Kafka it prints the first ones. */
async function sendArchive(
  s3: S3Client,
  bucket: string,
  ddb: DynamoDBDocumentClient,
  table: string | undefined,
  args: ReplayArgs,
  kafka: Kafka | undefined,
): Promise<void> {
  const { scoped, tripDeletes } = await readArchive(s3, bucket, args)
  if (scoped.length === 0) throw new NoEventError(bucket, args)
  const { send, leftOut } = withoutDeletedTrips(scoped, tripDeletes)
  const ordered = sortForReplay(send)
  console.log(`replay scope: ${ordered.length} envelopes${args.trip ? ` (trip ${args.trip})` : ''}`)
  if (leftOut > 0) console.log(`left out ${leftOut} envelopes of deleted trips`)
  if (!kafka) {
    for (const env of ordered.slice(0, 10)) {
      console.log(`  ${env.seq} ${env.createdAt} ${env.type} ${env.eventId}`)
    }
    if (ordered.length > 10) console.log(`  … and ${ordered.length - 10} more`)
    return
  }

  await prepareLedger(ddb, table, ordered, args, tripDeletes)

  const producer = kafka.producer(PRODUCER_CONFIG)
  await producer.connect()
  try {
    const BATCH = 100
    for (let i = 0; i < ordered.length; i += BATCH) {
      await produceEnvelopes(producer, TOPICS.events, ordered.slice(i, i + BATCH), {
        [REPLAY_HEADER]: 'true',
      })
      console.log(`produced ${Math.min(i + BATCH, ordered.length)}/${ordered.length}`)
    }
  } finally {
    await producer.disconnect()
  }
  console.log('replay complete — consumers will drain at their own pace')
}

const invokedDirectly = process.argv[1]?.endsWith('replay.ts')
if (invokedDirectly) {
  replay(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
