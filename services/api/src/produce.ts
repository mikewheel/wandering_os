import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  EnvelopeError,
  TOPICS,
  bearerFrom,
  canClearPlace,
  canDelete,
  canEditText,
  canMove,
  createDdbRevisionStore,
  createLogger,
  getProducer,
  kafkaConfigFromEnv,
  newSeq,
  normalizeEnvelope,
  resolveSecretEnv,
  produceEnvelopes,
  reviseEnvelope,
  revisionOf,
  verifyToken,
  type Envelope,
  type LegacyBlobDescriptor,
  type TokenEntry,
} from '@wos/shared'
import {
  MAX_ATTACHMENT_BYTES,
  UploadError,
  UploadMissingError,
  acceptedUpload,
  finalKeyFor,
  uploadKeyFor,
} from './attachments.js'
import { loadTokensFromSsm } from './auth.js'
import { createLedger, type TripWindow } from './ledger.js'
import { bodyBuffer, error, headerOf, json, type ApiResult } from './http.js'
import { parseMultipart, type ParsedFile } from './multipart.js'

const log = createLogger('produce')

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'video/quicktime': 'mov',
  'video/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'application/octet-stream': 'bin',
}

export interface ProduceDeps {
  s3: S3Client
  ddb: DynamoDBDocumentClient
  sendEnvelopes: (envelopes: Envelope[], headers?: Record<string, string>) => Promise<void>
  loadTokens: () => Promise<TokenEntry[]>
  env: { assetsBucket: string; ledgerTable: string }
  now?: () => Date
}

const extensionFor = (file: ParsedFile, blob?: LegacyBlobDescriptor): string => {
  const filename = file.filename || blob?.filename || ''
  const fromName = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
  if (fromName && fromName.length <= 5) return fromName
  return EXT_BY_MIME[file.contentType.toLowerCase()] ?? 'bin'
}

interface StoredFile {
  mime: string
  bytes: number
}

const isNamed = (err: unknown, name: string): boolean => err instanceof Error && err.name === name

/** Type and size of the object at a key, or undefined when the key holds none. */
async function describeObject(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<StoredFile | undefined> {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    return {
      mime: head.ContentType ?? 'application/octet-stream',
      bytes: head.ContentLength ?? 0,
    }
  } catch (err) {
    // S3 answers 404 for a missing key to a caller that may list the bucket, and 403 to any other
    if (isNamed(err, 'NotFound')) return undefined
    throw err
  }
}

/** Copy an object within the bucket. False when the source key holds none. */
async function copyObject(
  s3: S3Client,
  bucket: string,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    await s3.send(
      new CopyObjectCommand({
        Bucket: bucket,
        Key: to,
        CopySource: `${bucket}/${from}`,
        // S3 copies annotations unless told otherwise, which takes s3:PutObjectAnnotation
        AnnotationDirective: 'EXCLUDE',
      }),
    )
    return true
  } catch (err) {
    if (isNamed(err, 'NoSuchKey')) return false
    throw err
  }
}

/** Delete the uploaded copy of an attachment. The lifecycle rule on uploads/ removes one left behind. */
async function deleteStaged(
  s3: S3Client,
  bucket: string,
  eventId: string,
  uploadKey: string,
): Promise<void> {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: uploadKey }))
  } catch (err) {
    log.warn('staged upload not deleted', { eventId, uploadKey, err })
  }
}

/**
 * Move a file uploaded through `/v1/uploads` to its permanent key,
 * `assets/<eventId>/attachment.<ext>`, and return what to stamp on the event.
 * A file already at the permanent key stays as it is and any copy at the
 * upload key is deleted, so a repeated request ends where the first one did,
 * and a link that is still valid cannot replace an attached file.
 */
async function promoteUpload(
  s3: S3Client,
  bucket: string,
  eventId: string,
  uploadKey: string,
): Promise<StoredFile & { s3Key: string }> {
  const s3Key = finalKeyFor(eventId, uploadKey)
  if (!s3Key) throw new EnvelopeError('attachment.uploadKey does not belong to this event')

  const attached = await describeObject(s3, bucket, s3Key)
  if (attached) {
    // a retry after the copy, or a file uploaded again after the event had one
    await deleteStaged(s3, bucket, eventId, uploadKey)
    return { s3Key, ...attached }
  }

  const staged = await describeObject(s3, bucket, uploadKey)
  if (staged) {
    // the link was signed for an accepted type and size; the object is checked
    // again so a cap or a type list that changed since still holds
    const type = acceptedUpload(staged.mime, staged.bytes)
    if (uploadKey !== uploadKeyFor(eventId, type)) {
      throw new UploadError(
        415,
        `uploaded file is ${type.contentType}, which does not match ${uploadKey} — ` +
          'ask /v1/uploads for a new link and upload it again',
      )
    }
    if (await copyObject(s3, bucket, uploadKey, s3Key)) {
      await deleteStaged(s3, bucket, eventId, uploadKey)
      log.info('attachment promoted', { eventId, bytes: staged.bytes })
      return { s3Key, mime: type.contentType, bytes: staged.bytes }
    }
  }

  // another request for this event may have moved the file since the first check
  const moved = await describeObject(s3, bucket, s3Key)
  if (moved) return { s3Key, ...moved }

  log.warn('attachment upload missing', { eventId, uploadKey })
  throw new UploadMissingError()
}

/** How far past its receipt an edit may set an event's time, for a phone clock that runs ahead. */
const FUTURE_SLACK_MS = 5 * 60_000

/** Why a time lies outside the trip, with the trip's start or end; undefined inside it. */
function outsideTrip(t: number, trip: TripWindow | undefined): string | undefined {
  const iso = (value: string) => new Date(value).toISOString()
  if (trip?.startedAt !== undefined && t < Date.parse(trip.startedAt)) {
    return `before the trip, which started at ${iso(trip.startedAt)}`
  }
  if (trip?.endedAt !== undefined && t > Date.parse(trip.endedAt)) {
    return `after the trip, which ended at ${iso(trip.endedAt)}`
  }
  return undefined
}

export function createProduceHandler(deps: ProduceDeps) {
  const ledger = createLedger(deps.ddb, deps.env.ledgerTable)
  const revisions = createDdbRevisionStore(deps.ddb, deps.env.ledgerTable)
  const now = deps.now ?? (() => new Date())

  /**
   * Check an edit or delete against its target and file it under the target's
   * trip, which puts both on the same Kafka partition. A target that has not
   * arrived yet (phones upload out of order) is accepted on the client's word.
   */
  const resolveRevision = async (env: Envelope, receivedAt: Date) => {
    const revision = revisionOf(env)
    if (!revision) return undefined
    const newT =
      revision.kind === 'edit' && revision.createdAt ? Date.parse(revision.createdAt) : undefined
    if (newT !== undefined && newT > receivedAt.getTime() + FUTURE_SLACK_MS) {
      throw new EnvelopeError('meta.newCreatedAt is more than five minutes in the future')
    }
    const target = await ledger.getReceived(revision.targetEventId)
    if (!target) return undefined
    if (revision.kind === 'delete') {
      if (!canDelete(target.type)) throw new EnvelopeError(`a ${target.type} event cannot be deleted`)
    } else {
      if (revision.text !== undefined && !canEditText(target.type)) {
        throw new EnvelopeError(`a ${target.type} event cannot be edited`)
      }
      if ((newT !== undefined || revision.place !== undefined) && !canMove(target.type)) {
        throw new EnvelopeError(`a ${target.type} event cannot be moved`)
      }
      if (revision.place === null && !canClearPlace(target.type)) {
        throw new EnvelopeError(`a ${target.type} event needs a place`)
      }
      if (target.type === 'trip_start' && revision.text?.trim() === '') {
        throw new EnvelopeError('a trip needs a name')
      }
      if (newT !== undefined && target.tripId) {
        const outside = outsideTrip(newT, await ledger.getTripWindow(target.tripId))
        if (outside) throw new EnvelopeError(`meta.newCreatedAt is ${outside}`)
      }
    }
    env.tripId = target.tripId
    return target
  }

  const stampAndStore = async (
    input: unknown,
    rawJson: string,
    file?: ParsedFile,
    blobDescriptor?: LegacyBlobDescriptor,
  ): Promise<{ envelope: Envelope; duplicate: boolean; mustProduce: boolean }> => {
    const receivedAt = now()
    const isLegacyShaped = typeof input === 'object' && input !== null && !('schema' in input)
    const activeTripId = isLegacyShaped ? await ledger.getActiveTripId() : null
    const { envelope: base, blob, upload } = normalizeEnvelope(input, {
      rawEventJson: rawJson,
      receivedAt,
      activeTripId,
    })
    if (file && upload) {
      throw new EnvelopeError(
        'send the attachment as a file part or as attachment.uploadKey, not both',
      )
    }
    const target = await resolveRevision(base, receivedAt)
    const envelope: Envelope = {
      ...base,
      seq: newSeq(receivedAt.getTime()),
      receivedAt: receivedAt.toISOString(),
    }

    let s3Key: string | undefined
    if (file) {
      s3Key = `assets/${envelope.eventId}/attachment.${extensionFor(file, blob ?? blobDescriptor)}`
      await deps.s3.send(
        new PutObjectCommand({
          Bucket: deps.env.assetsBucket,
          Key: s3Key,
          Body: file.data,
          ContentType: file.contentType,
        }),
      )
      envelope.meta = {
        ...envelope.meta,
        s3Key,
        mime: file.contentType,
        bytes: file.data.length,
      }
    } else if (upload) {
      const stored = await promoteUpload(
        deps.s3,
        deps.env.assetsBucket,
        envelope.eventId,
        upload.uploadKey,
      )
      s3Key = stored.s3Key
      envelope.meta = { ...envelope.meta, s3Key, mime: stored.mime, bytes: stored.bytes }
    }

    const outcome = await ledger.putEventIfAbsent(envelope, { s3Key })
    if (outcome.kind !== 'created') {
      // Duplicate POST — restore the ORIGINAL receipt identifiers so replays
      // stay byte-consistent and every 202 for one eventId echoes one seq
      // (the responder keys its inbox rows on it).
      envelope.seq = outcome.seq ?? envelope.seq
      envelope.receivedAt = outcome.receivedAt ?? envelope.receivedAt
    }
    // Everything below is idempotent — run it on every path so a crash between
    // the conditional put and these writes is repaired by the retry.
    await revisions.record(envelope)
    const isTripText = (type?: string) => type === 'trip_start' || type === 'trip_summary'
    const current = isTripText(envelope.type)
      ? reviseEnvelope(envelope, await revisions.get(envelope.tripId, envelope.eventId))
      : envelope
    if (current) await ledger.applyTripLifecycle(current)
    if (envelope.type === 'event_edit' && envelope.tripId && isTripText(target?.type)) {
      const merged = await revisions.get(envelope.tripId, String(envelope.meta.targetEventId))
      await ledger.setTripText(
        envelope.tripId,
        target!.type === 'trip_start' ? 'name' : 'summary',
        merged?.text ?? envelope.text ?? '',
      )
    }
    return {
      envelope,
      duplicate: outcome.kind !== 'created',
      mustProduce: outcome.kind !== 'duplicate-produced',
    }
  }

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'only the owner token can produce events')

      const contentType = headerOf(event, 'content-type') ?? ''
      if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
        return error(400, 'produce expects multipart/form-data with an `event` or `events` part')
      }

      const { fields, file } = await parseMultipart(
        contentType,
        bodyBuffer(event),
        MAX_ATTACHMENT_BYTES,
      )
      if (file?.truncated) {
        return error(
          413,
          'attachment exceeds the 4 MB cap for inline uploads — send larger files through ' +
            'POST /v1/uploads (needs a current app build), or send Optimized media',
        )
      }

      if (fields.events !== undefined) {
        if (file) {
          return error(
            400,
            'batch `events` posts cannot carry file parts — upload through /v1/uploads and ' +
              'set attachment.uploadKey on the item',
          )
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(fields.events)
        } catch {
          return error(400, 'events part is not valid JSON')
        }
        if (!Array.isArray(parsed)) return error(400, 'events part must be a JSON array')
        const results: { envelope: Envelope; duplicate: boolean; mustProduce: boolean }[] = []
        for (const item of parsed) {
          results.push(await stampAndStore(item, JSON.stringify(item)))
        }
        const toProduce = results.filter((r) => r.mustProduce)
        if (toProduce.length > 0) {
          await deps.sendEnvelopes(toProduce.map((r) => r.envelope))
          for (const r of toProduce) await ledger.markProduced(r.envelope.eventId)
        }
        const accepted = results.filter((r) => !r.duplicate).length
        const duplicates = results.length - accepted
        log.info('batch accepted', { accepted, duplicates })
        return json(202, { accepted, duplicates })
      }

      if (fields.event === undefined) {
        return error(400, 'multipart body must include an `event` (or `events`) part')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(fields.event)
      } catch {
        return error(400, 'event part is not valid JSON')
      }
      const { envelope, duplicate, mustProduce } = await stampAndStore(parsed, fields.event, file)
      if (mustProduce) {
        await deps.sendEnvelopes([envelope])
        await ledger.markProduced(envelope.eventId)
      }
      log.info('accepted', { eventId: envelope.eventId, type: envelope.type, duplicate })
      return json(202, { eventId: envelope.eventId, duplicate, seq: envelope.seq })
    } catch (err) {
      if (err instanceof EnvelopeError) return error(400, err.message)
      if (err instanceof UploadError) return error(err.statusCode, err.message)
      if (err instanceof UploadMissingError) {
        return json(409, { error: err.message, code: err.code })
      }
      log.error('produce failed', { err })
      return error(500, 'internal error — event kept in outbox, retry later')
    }
  }
}

let defaults: ProduceDeps | undefined

// Cold-start seam: WOS_KAFKA_SECRET_ARN resolves here, not at deploy time
// (resolveSecretEnv). A failed resolve leaves `defaults` unset so the next
// invocation retries instead of caching a broken container.
const defaultDeps = async (): Promise<ProduceDeps> => {
  if (!defaults) {
    const env = await resolveSecretEnv()
    defaults = {
      s3: new S3Client({}),
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      }),
      sendEnvelopes: async (envelopes, headers) => {
        const producer = await getProducer(kafkaConfigFromEnv(env))
        await produceEnvelopes(producer, TOPICS.events, envelopes, headers)
      },
      loadTokens: loadTokensFromSsm,
      env: {
        assetsBucket: env.WOS_ASSETS_BUCKET ?? '',
        ledgerTable: env.WOS_LEDGER_TABLE ?? '',
      },
    }
  }
  return defaults
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createProduceHandler(await defaultDeps())(event)
