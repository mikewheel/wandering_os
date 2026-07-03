import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  EnvelopeError,
  TOPICS,
  bearerFrom,
  createLogger,
  getProducer,
  newSeq,
  normalizeEnvelope,
  produceEnvelopes,
  verifyToken,
  type Envelope,
  type LegacyBlobDescriptor,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { createLedger } from './ledger.js'
import { bodyBuffer, error, headerOf, json, type ApiResult } from './http.js'
import { parseMultipart, type ParsedFile } from './multipart.js'

const log = createLogger('produce')

/** PRD §3.1: API GW→Lambda sync payload keeps attachments ≤ 4 MB. */
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024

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

export function createProduceHandler(deps: ProduceDeps) {
  const ledger = createLedger(deps.ddb, deps.env.ledgerTable)
  const now = deps.now ?? (() => new Date())

  const stampAndStore = async (
    input: unknown,
    rawJson: string,
    file?: ParsedFile,
    blobDescriptor?: LegacyBlobDescriptor,
  ): Promise<{ envelope: Envelope; duplicate: boolean }> => {
    const receivedAt = now()
    const isLegacyShaped = typeof input === 'object' && input !== null && !('schema' in input)
    const activeTripId = isLegacyShaped ? await ledger.getActiveTripId() : null
    const { envelope: base, blob } = normalizeEnvelope(input, {
      rawEventJson: rawJson,
      receivedAt,
      activeTripId,
    })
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
    }

    const outcome = await ledger.putEventIfAbsent(envelope, { s3Key })
    if (outcome === 'duplicate') {
      return { envelope, duplicate: true }
    }
    await ledger.applyTripLifecycle(envelope)
    return { envelope, duplicate: false }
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
          'attachment exceeds the 4 MB cap — send Optimized (compressed) media, or keep originals in Photos',
        )
      }

      if (fields.events !== undefined) {
        if (file) return error(400, 'batch `events` posts cannot carry attachments')
        let parsed: unknown
        try {
          parsed = JSON.parse(fields.events)
        } catch {
          return error(400, 'events part is not valid JSON')
        }
        if (!Array.isArray(parsed)) return error(400, 'events part must be a JSON array')
        const accepted: Envelope[] = []
        let duplicates = 0
        for (const item of parsed) {
          const { envelope, duplicate } = await stampAndStore(item, JSON.stringify(item))
          if (duplicate) duplicates += 1
          else accepted.push(envelope)
        }
        if (accepted.length > 0) await deps.sendEnvelopes(accepted)
        log.info('batch accepted', { accepted: accepted.length, duplicates })
        return json(202, { accepted: accepted.length, duplicates })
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
      const { envelope, duplicate } = await stampAndStore(parsed, fields.event, file)
      if (!duplicate) await deps.sendEnvelopes([envelope])
      log.info('accepted', { eventId: envelope.eventId, type: envelope.type, duplicate })
      return json(202, { eventId: envelope.eventId, duplicate })
    } catch (err) {
      if (err instanceof EnvelopeError) return error(400, err.message)
      log.error('produce failed', { err })
      return error(500, 'internal error — event kept in outbox, retry later')
    }
  }
}

let defaults: ProduceDeps | undefined

const defaultDeps = (): ProduceDeps => {
  defaults ??= {
    s3: new S3Client({}),
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    }),
    sendEnvelopes: async (envelopes, headers) => {
      const producer = await getProducer()
      await produceEnvelopes(producer, TOPICS.events, envelopes, headers)
    },
    loadTokens: loadTokensFromSsm,
    env: {
      assetsBucket: process.env.WOS_ASSETS_BUCKET ?? '',
      ledgerTable: process.env.WOS_LEDGER_TABLE ?? '',
    },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createProduceHandler(defaultDeps())(event)
