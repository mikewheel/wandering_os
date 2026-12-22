#!/usr/bin/env npx tsx
/**
 * just replay [--trip <id>] [--since <iso>] [--reset] [--dry-run]
 *
 * Stream archived envelopes from S3 in seq order and re-produce them to
 * wos.events.v1 with the `wos-replay: true` header (PRD §6.3). The graph is a
 * disposable projection: replay is the disaster-recovery and
 * reprocess-after-schema-change tool. `--reset` clears `graphed` status for
 * the scope first so the writer reprocesses, and the chain positions of its
 * trips, which may name nodes of a lost graph.
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  REPLAY_HEADER,
  TOPICS,
  createDdbRevisionStore,
  createKafka,
  envelopeSchema,
  isRevision,
  kafkaConfigFromEnv,
  produceEnvelopes,
  type Envelope,
  type RevisionStore,
} from '@wos/shared'

export interface ReplayScope {
  trip?: string
  since?: string
}

/** Scope filter — pure, unit-tested. */
export function inScope(envelope: Envelope, scope: ReplayScope): boolean {
  if (scope.trip !== undefined && envelope.tripId !== scope.trip) return false
  if (scope.since !== undefined && envelope.createdAt < scope.since) return false
  return true
}

/** Replay order is receipt order (seq), the same order the bus saw (PRD §6.3). */
export function sortForReplay(envelopes: Envelope[]): Envelope[] {
  return [...envelopes].sort((a, b) => (a.seq ?? '').localeCompare(b.seq ?? ''))
}

export interface ReplayArgs extends ReplayScope {
  reset: boolean
  dryRun: boolean
}

export function parseArgs(argv: string[]): ReplayArgs {
  const result: ReplayArgs = { reset: false, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--trip') result.trip = argv[++i]
    else if (arg === '--since') result.since = argv[++i]
    else if (arg === '--reset') result.reset = true
    else if (arg === '--dry-run') result.dryRun = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

/** Forget where the graph-writer left a trip's chains, and its counts, so that a replay builds them anew. */
export async function clearTripPositions(
  ddb: DynamoDBDocumentClient,
  table: string,
  tripId: string,
): Promise<void> {
  const Key = { pk: `TRIP#${tripId}`, sk: 'STATE' }
  const { Item } = await ddb.send(new GetCommand({ TableName: table, Key, ConsistentRead: true }))
  const names = Object.keys(Item ?? {}).filter((name) => /^((first|last)(Event|Geo)|count_)/.test(name))
  if (names.length === 0) return
  await ddb.send(
    new UpdateCommand({
      TableName: table,
      Key,
      UpdateExpression: `REMOVE ${names.map((name) => `#${name}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
    }),
  )
}

/** Returns how many edits and deletes were recorded. */
export async function recordRevisions(store: RevisionStore, envelopes: Envelope[]): Promise<number> {
  const revisions = envelopes.filter(isRevision)
  for (const env of revisions) await store.record(env)
  return revisions.length
}

/**
 * Bring the ledger up to date before anything is sent. Edits and deletes go in
 * first: if the ledger was lost, a deleted event would otherwise be public
 * again until the replay reaches its delete.
 */
export async function prepareLedger(
  ddb: DynamoDBDocumentClient,
  table: string | undefined,
  envelopes: Envelope[],
  args: ReplayArgs,
): Promise<void> {
  if (!args.reset && !envelopes.some(isRevision)) return
  if (!table) {
    throw new Error('WOS_LEDGER_TABLE is not set (needed for --reset, and to replay edits and deletes)')
  }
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

  // With --since the earlier part of a trip is not sent again, so its position still holds.
  if (args.since !== undefined) return
  const tripIds = new Set(envelopes.flatMap((env) => (env.tripId === null ? [] : [env.tripId])))
  for (const tripId of tripIds) await clearTripPositions(ddb, table, tripId)
  console.log(`cleared the chain positions of ${tripIds.size} trips`)
}

async function* listArchivedEnvelopes(s3: S3Client, bucket: string): AsyncGenerator<Envelope> {
  let token: string | undefined
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: 'events/', ContinuationToken: token }),
    )
    for (const object of page.Contents ?? []) {
      if (!object.Key?.endsWith('/event.json')) continue
      const body = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: object.Key }))
      const text = await body.Body!.transformToString()
      yield envelopeSchema.parse(JSON.parse(text))
    }
    token = page.NextContinuationToken
  } while (token)
}

export async function replay(argv: string[]): Promise<void> {
  const args = parseArgs(argv)
  const bucket = process.env.WOS_ARCHIVE_BUCKET
  if (!bucket) throw new Error('WOS_ARCHIVE_BUCKET is not set')
  const s3 = new S3Client({})

  const scoped: Envelope[] = []
  for await (const envelope of listArchivedEnvelopes(s3, bucket)) {
    if (inScope(envelope, args)) scoped.push(envelope)
  }
  const ordered = sortForReplay(scoped)
  console.log(`replay scope: ${ordered.length} envelopes${args.trip ? ` (trip ${args.trip})` : ''}`)
  if (args.dryRun) {
    for (const env of ordered.slice(0, 10)) {
      console.log(`  ${env.seq} ${env.createdAt} ${env.type} ${env.eventId}`)
    }
    if (ordered.length > 10) console.log(`  … and ${ordered.length - 10} more`)
    return
  }

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  await prepareLedger(ddb, process.env.WOS_LEDGER_TABLE, ordered, args)

  const kafka = createKafka(kafkaConfigFromEnv())
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 5 })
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
