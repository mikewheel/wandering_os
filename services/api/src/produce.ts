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
  REQUEST_ID_HEADER,
  TOPICS,
  bearerFrom,
  canClearPlace,
  canDelete,
  canEditText,
  canMove,
  createDdbRevisionStore,
  createLogger,
  childLogger,
  geoOf,
  getProducer,
  kafkaConfigFromEnv,
  newSeq,
  normalizeEnvelope,
  resolveSecretEnv,
  produceEnvelopes,
  reviseEnvelope,
  revisionOf,
  verifyToken,
  type Capture,
  type Envelope,
  type LegacyBlobDescriptor,
  type Logger,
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
import { createLedger, type ReceivedEvent, type TripWindow } from './ledger.js'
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
  log?: Logger
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The event id a payload will be accepted under, read before validation: the
 * canonical `eventId` or a v0.1.0 `id`, lowercased as normalizeEnvelope does.
 * Undefined when the payload names no UUID.
 */
const claimedEventId = (payload: unknown): string | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined
  const { eventId, id } = payload as Record<string, unknown>
  const claimed = typeof eventId === 'string' ? eventId : typeof id === 'string' ? id.trim() : ''
  return UUID_RE.test(claimed) ? claimed.toLowerCase() : undefined
}

/** The event ids in the `events` or `event` part, for a request refused before the part is read. */
const claimedEventIds = (fields: Record<string, string | undefined>): string[] => {
  const part = fields.events ?? fields.event
  if (part === undefined) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(part)
  } catch {
    return []
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  return items.map(claimedEventId).filter((id) => id !== undefined)
}

/** One event of a request, as it arrived. */
interface Incoming {
  input: unknown
  /** Its JSON text, from which an event without an id gets one. */
  rawJson: string
  file?: ParsedFile
}

interface StoredFile {
  mime: string
  bytes: number
}

/** An event's file at its permanent key, as the event's `meta` describes it. */
interface Attached extends StoredFile {
  s3Key: string
}

/** What an edit or delete names: the event's row in the ledger, or an event earlier in the batch. */
type Target = ReceivedEvent | Envelope

/** The target as it was captured, which the row of a delete keeps for the stays around it. */
const captureOf = (target: Target): Capture => {
  const t = Date.parse(target.createdAt ?? '')
  return {
    ...(Number.isNaN(t) ? {} : { t }),
    located: 'meta' in target ? geoOf(target) !== null : target.located,
  }
}

/** An event that passed every check, and what storing it needs. */
interface Checked {
  envelope: Envelope
  /** Sent in the v0.1.0 shape, which names no trip. */
  legacy: boolean
  /** The event an edit or delete names. */
  target?: Target
  /** Puts the event's file at its permanent key. */
  attach?: () => Promise<Attached>
}

/** An event whose rows are in the ledger. */
interface Stored {
  envelope: Envelope
  duplicate: boolean
  mustProduce: boolean
}

/** What the `accepted` line says about one event: its ids and what happened, never its content. */
const acceptedFields = (stored: Stored) => {
  const { eventId, type, tripId, seq, meta } = stored.envelope
  return {
    eventId,
    type,
    tripId,
    seq,
    duplicate: stored.duplicate,
    produced: stored.mustProduce,
    ...(typeof meta.targetEventId === 'string' ? { targetEventId: meta.targetEventId } : {}),
    ...(typeof meta.replyTo === 'string' ? { replyTo: meta.replyTo } : {}),
  }
}

const extensionFor = (file: ParsedFile, blob?: LegacyBlobDescriptor): string => {
  const filename = file.filename || blob?.filename || ''
  const fromName = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
  if (fromName && fromName.length <= 5) return fromName
  return EXT_BY_MIME[file.contentType.toLowerCase()] ?? 'bin'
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
  log: Logger,
): Promise<void> {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: uploadKey }))
  } catch (err) {
    log.warn('staged upload not deleted', { eventId, uploadKey, err })
  }
}

/** Store a file that came with the request at its permanent key. */
async function putFile(
  s3: S3Client,
  bucket: string,
  eventId: string,
  file: ParsedFile,
  blob?: LegacyBlobDescriptor,
): Promise<Attached> {
  const s3Key = `assets/${eventId}/attachment.${extensionFor(file, blob)}`
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: s3Key,
      Body: file.data,
      ContentType: file.contentType,
    }),
  )
  return { s3Key, mime: file.contentType, bytes: file.data.length }
}

/**
 * Check a file uploaded through `/v1/uploads` and return the step that
 * attaches it: a move to its permanent key, `assets/<eventId>/attachment.<ext>`.
 * A file already at the permanent key stays as it is and any copy at the
 * upload key is deleted, so a repeated request ends where the first one did,
 * and a link that is still valid cannot replace an attached file.
 */
async function checkUpload(
  s3: S3Client,
  bucket: string,
  eventId: string,
  uploadKey: string,
  log: Logger,
): Promise<() => Promise<Attached>> {
  const s3Key = finalKeyFor(eventId, uploadKey)
  if (!s3Key) throw new EnvelopeError('attachment.uploadKey does not belong to this event')

  const present = await describeObject(s3, bucket, s3Key)
  if (present) {
    return async () => {
      // a retry after the copy, or a file uploaded again after the event had one
      await deleteStaged(s3, bucket, eventId, uploadKey, log)
      return { s3Key, ...present }
    }
  }

  // another request for this event may move the file after the check above
  const movedMeanwhile = async (): Promise<Attached> => {
    const moved = await describeObject(s3, bucket, s3Key)
    if (moved) return { s3Key, ...moved }
    log.warn('attachment upload missing', { eventId, uploadKey })
    throw new UploadMissingError()
  }

  const staged = await describeObject(s3, bucket, uploadKey)
  if (!staged) {
    const moved = await movedMeanwhile()
    return async () => moved
  }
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
  return async () => {
    if (!(await copyObject(s3, bucket, uploadKey, s3Key))) return movedMeanwhile()
    await deleteStaged(s3, bucket, eventId, uploadKey, log)
    log.info('attachment promoted', { eventId, bytes: staged.bytes })
    return { s3Key, mime: type.contentType, bytes: staged.bytes }
  }
}

/** How far past its receipt an edit may set an event's time, for a phone clock that runs ahead. */
const FUTURE_SLACK_MS = 5 * 60_000

/** Why a time lies outside the trip, with the trip's start or end; undefined inside it. */
function outsideTrip(t: number, trip: TripWindow): string | undefined {
  const iso = (value: string) => new Date(value).toISOString()
  if (trip.startedAt !== undefined && t < Date.parse(trip.startedAt)) {
    return `before the trip, which started at ${iso(trip.startedAt)}`
  }
  if (trip.endedAt !== undefined && t > Date.parse(trip.endedAt)) {
    return `after the trip, which ended at ${iso(trip.endedAt)}`
  }
  return undefined
}

export function createProduceHandler(deps: ProduceDeps) {
  const { s3, env } = deps
  const ledger = createLedger(deps.ddb, env.ledgerTable)
  const revisions = createDdbRevisionStore(deps.ddb, env.ledgerTable)
  const now = deps.now ?? (() => new Date())

  /** A trip's start and end once the earlier events of the batch are in the ledger. */
  const tripWindowAfter = async (earlier: Checked[], tripId: string): Promise<TripWindow> => {
    const trip = { ...(await ledger.getTripWindow(tripId)) }
    for (const { envelope } of earlier) {
      if (envelope.tripId !== tripId) continue
      if (envelope.type === 'trip_start') trip.startedAt ??= envelope.createdAt
      if (envelope.type === 'trip_end') trip.endedAt = envelope.createdAt
    }
    return trip
  }

  /**
   * Check an edit or delete against its target and return the target. One that
   * has not arrived yet (phones upload out of order) is undefined, and the
   * change is accepted on the client's word.
   */
  const checkRevision = async (
    envelope: Envelope,
    receivedAt: Date,
    earlier: Checked[],
  ): Promise<Target | undefined> => {
    const revision = revisionOf(envelope)
    if (!revision) return undefined
    const newT =
      revision.kind === 'edit' && revision.createdAt ? Date.parse(revision.createdAt) : undefined
    if (newT !== undefined && newT > receivedAt.getTime() + FUTURE_SLACK_MS) {
      throw new EnvelopeError('meta.newCreatedAt is more than five minutes in the future')
    }
    const target =
      (await ledger.getReceived(revision.targetEventId)) ??
      earlier.find((event) => event.envelope.eventId === revision.targetEventId)?.envelope
    if (!target) return undefined
    if (revision.kind === 'delete') {
      if (!canDelete(target.type)) throw new EnvelopeError(`a ${target.type} event cannot be deleted`)
      return target
    }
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
      const outside = outsideTrip(newT, await tripWindowAfter(earlier, target.tripId))
      if (outside) throw new EnvelopeError(`meta.newCreatedAt is ${outside}`)
    }
    return target
  }

  /**
   * Everything that can refuse an event, without writing anything. `earlier`
   * holds the events ahead of it in the batch, which an edit or delete may name.
   */
  const check = async (
    { input, rawJson, file }: Incoming,
    receivedAt: Date,
    earlier: Checked[],
    requestLog: Logger,
  ): Promise<Checked> => {
    const isLegacyShaped = typeof input === 'object' && input !== null && !('schema' in input)
    const { envelope, blob, upload, legacy } = normalizeEnvelope(input, {
      rawEventJson: rawJson,
      receivedAt,
      // the trip active before the batch: accept() asks again after storing the events ahead
      activeTripId: isLegacyShaped ? await ledger.getActiveTripId() : null,
    })
    if (file && upload) {
      throw new EnvelopeError(
        'send the attachment as a file part or as attachment.uploadKey, not both',
      )
    }
    // its meta stays empty: consumers refuse a trip_delete that carries one
    if (envelope.type === 'trip_delete' && (file || upload)) {
      throw new EnvelopeError('trip_delete carries no attachment')
    }
    const target = await checkRevision(envelope, receivedAt, earlier)
    const { eventId } = envelope
    const attach = file
      ? () => putFile(s3, env.assetsBucket, eventId, file, blob)
      : upload && (await checkUpload(s3, env.assetsBucket, eventId, upload.uploadKey, requestLog))
    return { envelope, legacy, target, attach }
  }

  /** Write an event's rows. A repeat of the event writes only what is missing. */
  const store = async ({ envelope, legacy, target }: Checked, s3Key?: string): Promise<Stored> => {
    const outcome = await ledger.putEventIfAbsent(envelope, { s3Key })
    if (outcome.kind !== 'created') {
      // Duplicate POST — restore the ORIGINAL receipt identifiers so replays
      // stay byte-consistent and every 202 for one eventId echoes one seq
      // (the responder keys its inbox rows on it).
      envelope.seq = outcome.seq ?? envelope.seq
      envelope.receivedAt = outcome.receivedAt ?? envelope.receivedAt
      // A v0.1.0 event names no trip, and another one may be active by now. A
      // delete goes by the trip in the row, so the event is sent under it.
      if (legacy && outcome.tripId !== undefined) envelope.tripId = outcome.tripId
    }
    // Everything below is idempotent — run it on every path so a crash between
    // the conditional put and these writes is repaired by the retry.
    await revisions.record(envelope, target && captureOf(target))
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

  /**
   * Accept the events of one request: check them all, attach their files,
   * write their ledger rows, then send them to Kafka. Nothing is written
   * before every event has passed its checks, so a refused one leaves nothing
   * of the request behind. A file that vanishes between its check and its move
   * is refused later, still ahead of the first ledger row.
   */
  const accept = async (
    requestLog: Logger,
    incoming: Incoming[],
    kafkaHeaders?: Record<string, string>,
  ): Promise<Stored[]> => {
    const receivedAt = now()
    // two seqs of one millisecond come in either order, so sorting keeps that of the events
    const seqs = incoming.map(() => newSeq(receivedAt.getTime())).sort()

    const events: Checked[] = []
    for (const item of incoming) events.push(await check(item, receivedAt, events, requestLog))

    const files: (Attached | undefined)[] = []
    for (const event of events) files.push(await event.attach?.())

    const stored: Stored[] = []
    for (const [i, event] of events.entries()) {
      const { envelope, legacy, target } = event
      // the events ahead of it may have changed the active trip
      if (legacy && i > 0) envelope.tripId = await ledger.getActiveTripId()
      // a change shares the Kafka partition of the event it names
      if (target) envelope.tripId = target.tripId
      envelope.meta = { ...envelope.meta, ...files[i] }
      envelope.seq = seqs[i]
      envelope.receivedAt = receivedAt.toISOString()
      stored.push(await store(event, files[i]?.s3Key))
    }

    const toProduce = stored.filter((event) => event.mustProduce)
    if (toProduce.length > 0) {
      await deps.sendEnvelopes(toProduce.map((event) => event.envelope), kafkaHeaders)
      for (const event of toProduce) await ledger.markProduced(event.envelope.eventId)
    }
    for (const event of stored) requestLog.info('accepted', acceptedFields(event))
    return stored
  }

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    // the API Gateway request id: every line and every Kafka record of this request carries it
    const requestId = event.requestContext?.requestId
    const requestLog = childLogger(deps.log ?? log, { requestId })
    const kafkaHeaders = requestId === undefined ? undefined : { [REQUEST_ID_HEADER]: requestId }
    let eventIds: string[] | undefined
    const rejected = (status: number, reason: string): ApiResult => {
      requestLog.warn('rejected', { status, reason, eventIds })
      return error(status, reason)
    }
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'only the owner token can produce events')

      const contentType = headerOf(event, 'content-type') ?? ''
      if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
        return rejected(400, 'produce expects multipart/form-data with an `event` or `events` part')
      }

      const { fields, file } = await parseMultipart(
        contentType,
        bodyBuffer(event),
        MAX_ATTACHMENT_BYTES,
      )
      if (file?.truncated) {
        eventIds = claimedEventIds(fields)
        return rejected(
          413,
          'attachment exceeds the 4 MB cap for inline uploads — send larger files through ' +
            'POST /v1/uploads (needs a current app build), or send Optimized media',
        )
      }

      if (fields.events !== undefined) {
        if (file) {
          eventIds = claimedEventIds(fields)
          return rejected(
            400,
            'batch `events` posts cannot carry file parts — upload through /v1/uploads and ' +
              'set attachment.uploadKey on the item',
          )
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(fields.events)
        } catch {
          return rejected(400, 'events part is not valid JSON')
        }
        if (!Array.isArray(parsed)) return rejected(400, 'events part must be a JSON array')
        eventIds = parsed.map(claimedEventId).filter((id) => id !== undefined)
        requestLog.info('request', { events: parsed.length, eventIds })
        const items = parsed.map((input: unknown) => ({ input, rawJson: JSON.stringify(input) }))
        const stored = await accept(requestLog, items, kafkaHeaders)
        const accepted = stored.filter((event) => !event.duplicate).length
        const duplicates = stored.length - accepted
        requestLog.info('batch accepted', { accepted, duplicates })
        return json(202, { accepted, duplicates })
      }

      if (fields.event === undefined) {
        return rejected(400, 'multipart body must include an `event` (or `events`) part')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(fields.event)
      } catch {
        return rejected(400, 'event part is not valid JSON')
      }
      eventIds = [claimedEventId(parsed)].filter((id) => id !== undefined)
      requestLog.info('request', { events: 1, eventIds })
      const item = { input: parsed, rawJson: fields.event, file }
      const [stored] = await accept(requestLog, [item], kafkaHeaders)
      const { envelope, duplicate } = stored!
      return json(202, { eventId: envelope.eventId, duplicate, seq: envelope.seq })
    } catch (err) {
      if (err instanceof EnvelopeError) return rejected(400, err.message)
      if (err instanceof UploadError) return rejected(err.statusCode, err.message)
      if (err instanceof UploadMissingError) {
        requestLog.warn('rejected', { status: 409, reason: err.message, eventIds })
        return json(409, { error: err.message, code: err.code })
      }
      requestLog.error('produce failed', { eventIds, err })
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
