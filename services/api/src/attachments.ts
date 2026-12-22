const MIB = 1024 * 1024

/**
 * The largest file a produce request carries as a file part. API Gateway
 * hands the request to Lambda base64-encoded, and Lambda accepts 6 MB per
 * synchronous call.
 */
export const MAX_ATTACHMENT_BYTES = 4 * MIB

/** Seconds a link from `POST /v1/uploads` stays valid. */
export const UPLOAD_URL_TTL_SECONDS = 3600

export interface UploadType {
  contentType: string
  /** Extension of the object key, `attachment.<ext>`. */
  ext: string
  /** Largest accepted file, in bytes. */
  maxBytes: number
}

/** The publishers and the responder read a whole photo into memory to re-encode it. */
const IMAGE_MAX_BYTES = 50 * MIB
/** Produce copies the file inside one API Gateway request, which ends after 30 s. */
const MEDIA_MAX_BYTES = 250 * MIB

/** The content types a file can be uploaded as, each with its key extension and size cap. */
const UPLOAD_TYPES = new Map<string, UploadType>(
  (
    [
      ['image/jpeg', 'jpg', IMAGE_MAX_BYTES],
      ['image/png', 'png', IMAGE_MAX_BYTES],
      ['image/heic', 'heic', IMAGE_MAX_BYTES],
      ['video/mp4', 'mp4', MEDIA_MAX_BYTES],
      ['video/quicktime', 'mov', MEDIA_MAX_BYTES],
      ['video/x-m4v', 'm4v', MEDIA_MAX_BYTES],
      ['audio/mp4', 'm4a', MEDIA_MAX_BYTES],
      ['audio/m4a', 'm4a', MEDIA_MAX_BYTES],
      ['audio/x-m4a', 'm4a', MEDIA_MAX_BYTES],
      ['application/octet-stream', 'bin', MEDIA_MAX_BYTES],
    ] as const
  ).map(([contentType, ext, maxBytes]) => [contentType, { contentType, ext, maxBytes }]),
)

const UPLOAD_EXTENSIONS = new Set([...UPLOAD_TYPES.values()].map((type) => type.ext))

/**
 * An upload the API will not take or attach. `statusCode` is the HTTP answer
 * and `message` its `error` text, which the app shows to the user.
 */
export class UploadError extends Error {
  constructor(
    readonly statusCode: 413 | 415,
    message: string,
  ) {
    super(message)
  }
}

/** The file an event names is in the bucket under neither its upload key nor its permanent key. */
export class UploadMissingError extends Error {
  readonly code = 'upload_missing'

  constructor() {
    super('attachment upload not found — ask /v1/uploads for a new link and upload it again')
  }
}

/** Megabytes to one decimal, rounded up, so a file just over a cap never reads as the cap. */
const megabytes = (bytes: number): number => Math.ceil((bytes / MIB) * 10) / 10

/**
 * The type entry for a file of this content type and size. Throws
 * `UploadError`: 415 for a type outside the list, 413 for a file over its cap.
 */
export function acceptedUpload(contentType: string, bytes: number): UploadType {
  const type = UPLOAD_TYPES.get(contentType.trim().toLowerCase())
  if (!type) {
    throw new UploadError(
      415,
      `content type ${contentType} is not accepted — send one of: ${[...UPLOAD_TYPES.keys()].join(', ')}`,
    )
  }
  if (bytes > type.maxBytes) {
    throw new UploadError(
      413,
      `attachment is ${megabytes(bytes)} MB — the cap is ${type.maxBytes / MIB} MB; ` +
        'trim or compress it, or keep the original in Photos',
    )
  }
  return type
}

/** Where a client uploads the file of an event, ahead of posting the event. */
export const uploadKeyFor = (eventId: string, type: UploadType): string =>
  `uploads/${eventId}/attachment.${type.ext}`

/**
 * The permanent key of the file uploaded to `uploadKey`, or undefined when
 * `uploadKey` is not a key `uploadKeyFor` gives for this event.
 */
export function finalKeyFor(eventId: string, uploadKey: string): string | undefined {
  const prefix = `uploads/${eventId}/attachment.`
  if (!uploadKey.startsWith(prefix)) return undefined
  const ext = uploadKey.slice(prefix.length)
  return UPLOAD_EXTENSIONS.has(ext) ? `assets/${eventId}/attachment.${ext}` : undefined
}
