import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import {
  bearerFrom,
  createLogger,
  uploadRequestSchema,
  verifyToken,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import {
  UPLOAD_URL_TTL_SECONDS,
  UploadError,
  acceptedUpload,
  uploadKeyFor,
} from './attachments.js'
import { bodyBuffer, error, json, type ApiResult } from './http.js'

const log = createLogger('uploads')

export interface UploadsDeps {
  s3: S3Client
  loadTokens: () => Promise<TokenEntry[]>
  env: { assetsBucket: string }
  now?: () => Date
}

/**
 * The client that signs upload links. With the SDK's default checksum setting
 * a presigned PUT carries the CRC32 of an empty body in its query string;
 * `WHEN_REQUIRED` leaves the checksum out.
 */
export const createUploadsS3Client = (config: S3ClientConfig = {}): S3Client =>
  new S3Client({ ...config, requestChecksumCalculation: 'WHEN_REQUIRED' })

/**
 * POST /v1/uploads (owner): a presigned S3 PUT link for one attachment, so a
 * file too large for the produce request goes straight to S3. The link is
 * signed for the exact length and content type, and S3 refuses any other. The
 * event then names the object in `attachment.uploadKey`. Contract:
 * services/api/README.md.
 */
export function createUploadsHandler(deps: UploadsDeps) {
  const now = deps.now ?? (() => new Date())

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'only the owner token can upload attachments')

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyBuffer(event).toString('utf8'))
      } catch {
        parsed = undefined
      }
      const request = uploadRequestSchema.safeParse(parsed)
      if (!request.success) {
        return error(
          400,
          'upload request needs eventId (a UUID), contentType and bytes (a positive integer)',
        )
      }
      const { eventId, bytes } = request.data
      const type = acceptedUpload(request.data.contentType, bytes)
      const uploadKey = uploadKeyFor(eventId, type)

      const signedAt = now()
      const url = await getSignedUrl(
        deps.s3,
        new PutObjectCommand({
          Bucket: deps.env.assetsBucket,
          Key: uploadKey,
          ContentType: type.contentType,
          ContentLength: bytes,
        }),
        {
          expiresIn: UPLOAD_URL_TTL_SECONDS,
          signingDate: signedAt,
          // content-length is signed whenever it is set; content-type only on request
          signableHeaders: new Set(['content-type']),
        },
      )
      log.info('upload link issued', { eventId, contentType: type.contentType, bytes })
      return json(200, {
        uploadKey,
        url,
        method: 'PUT',
        headers: { 'content-type': type.contentType },
        expiresAt: new Date(signedAt.getTime() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString(),
      })
    } catch (err) {
      if (err instanceof UploadError) return error(err.statusCode, err.message)
      log.error('uploads failed', { err })
      return error(500, 'internal error — retry later')
    }
  }
}

let defaults: UploadsDeps | undefined

const defaultDeps = (): UploadsDeps => {
  defaults ??= {
    s3: createUploadsS3Client(),
    loadTokens: loadTokensFromSsm,
    env: { assetsBucket: process.env.WOS_ASSETS_BUCKET ?? '' },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createUploadsHandler(defaultDeps())(event)
