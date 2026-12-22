import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  batchFields,
  createLogger,
  decodeKafkaEvent,
  parseEnvelopeRecord,
  recordFields,
  type Envelope,
  type Logger,
} from '@wos/shared'

const defaultLog = createLogger('archiver')

export interface ArchiverDeps {
  s3: S3Client
  ddb: DynamoDBDocumentClient
  env: { archiveBucket: string; ledgerTable: string }
  log?: Logger
}

/** events/{yyyy}/{mm}/{dd}/{eventId}/event.json, bucketed by capture date (tenet 6). */
export function archiveKeyFor(envelope: Envelope): string {
  const day = envelope.createdAt.slice(0, 10) // UTC date portion of the ISO timestamp
  const [yyyy, mm, dd] = day.split('-')
  return `events/${yyyy}/${mm}/${dd}/${envelope.eventId}/event.json`
}

/**
 * The archiver is deliberately thin (PRD §5.5): envelope → S3, idempotent by
 * key overwrite. Duplicate delivery re-writes the same bytes to the same key;
 * poison records throw so the ESM retries and eventually routes to the DLT.
 */
export function createArchiverHandler(deps: ArchiverDeps) {
  const log = deps.log ?? defaultLog

  const archive = async (envelope: Envelope, key: string): Promise<void> => {
    await deps.s3.send(
      new PutObjectCommand({
        Bucket: deps.env.archiveBucket,
        Key: key,
        Body: JSON.stringify(envelope),
        ContentType: 'application/json',
      }),
    )
    // Own field only: `status` belongs to the produce pipeline and
    // `graphedAt` to the graph-writer — independent consumers must never
    // clobber each other's idempotency markers. Conditioned on the row
    // still existing: an unconditioned update would re-create a deleted
    // row as a partial "zombie" (e.g. the smoke test deletes its fixture
    // row while the archiver is still in flight), so late stamps of
    // deleted rows are dropped.
    try {
      await deps.ddb.send(
        new UpdateCommand({
          TableName: deps.env.ledgerTable,
          Key: { pk: `EV#${envelope.eventId}`, sk: 'META' },
          UpdateExpression: 'SET archivedAt = :at, s3EventKey = :key',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: { ':at': new Date().toISOString(), ':key': key },
        }),
      )
    } catch (err) {
      if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
      log.info('ledger row already deleted; dropped archive stamp', {
        eventId: envelope.eventId,
        key,
      })
    }
  }

  return async (event: { records: Record<string, never[]> } | unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    log.info('batch', batchFields(records))
    // Parse everything first: a poison record fails the batch before any partial writes.
    const envelopes = records.map((record) => {
      try {
        return parseEnvelopeRecord(record)
      } catch (err) {
        log.error('record failed', { ...recordFields(record), err })
        throw err
      }
    })
    for (const [i, envelope] of envelopes.entries()) {
      const record = records[i]!
      const startedAt = Date.now()
      const key = archiveKeyFor(envelope)
      try {
        await archive(envelope, key)
      } catch (err) {
        log.error('record failed', { ...recordFields(record, envelope, { startedAt }), err })
        throw err
      }
      log.info('archived', { ...recordFields(record, envelope, { startedAt }), key })
    }
  }
}

let defaults: ArchiverDeps | undefined

const defaultDeps = (): ArchiverDeps => {
  defaults ??= {
    s3: new S3Client({}),
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    env: {
      archiveBucket: process.env.WOS_ARCHIVE_BUCKET ?? '',
      ledgerTable: process.env.WOS_LEDGER_TABLE ?? '',
    },
  }
  return defaults
}

export const handler = (event: unknown): Promise<void> => createArchiverHandler(defaultDeps())(event)
