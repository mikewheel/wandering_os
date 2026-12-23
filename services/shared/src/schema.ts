import { z } from 'zod'

/**
 * Canonical event types (PRD §3.2) plus the extras the shipped v0.1.0 app
 * already produces (`video`, and `llm` → `llm_exchange`). Back-compat is a
 * hard requirement (tenet 7), so the canonical enum is a superset of both.
 */
export const CANONICAL_TYPES = [
  'note',
  'location',
  'location_stream',
  'photo',
  'video',
  'audio',
  'sensor_snapshot',
  'bluetooth',
  'llm_exchange',
  'trip_start',
  'trip_end',
  'trip_summary',
  // Intentional-silence markers (JULY4 report S6): client button → the
  // interview gap-finder treats the paused span as deliberate, not a gap.
  'trip_pause',
  'trip_resume',
  // Apple Watch / HealthKit-shaped capture (S9). Coordinates in meta make it
  // :Geo like any content event; health metrics stay in meta, out of the graph.
  'workout',
  'bot_reply',
  'stay',
  // Changes to an event already posted, named by meta.targetEventId. They are
  // archived like any event, so a replay applies them again (revisions.ts).
  'event_edit',
  'event_delete',
  // Removes a whole trip from the graph, the pages and MCP (tripTombstones.ts).
  'trip_delete',
] as const
export type CanonicalType = (typeof CANONICAL_TYPES)[number]

/** v0.1.0 `EventType.rawValue` strings → canonical types. */
export const LEGACY_TYPE_MAP = {
  note: 'note',
  location: 'location',
  locationStream: 'location_stream',
  photo: 'photo',
  video: 'video',
  audio: 'audio',
  bluetooth: 'bluetooth',
  sensorSnapshot: 'sensor_snapshot',
  llm: 'llm_exchange',
} as const satisfies Record<string, CanonicalType>
export const LEGACY_TYPES = Object.keys(LEGACY_TYPE_MAP) as [
  keyof typeof LEGACY_TYPE_MAP,
  ...(keyof typeof LEGACY_TYPE_MAP)[],
]

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
)

const isoDateTime = z.iso.datetime({ offset: true })

/** ULID: 26 chars of Crockford base32 (no I, L, O, U). */
export const SEQ_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/

const targetEventIdSchema = z.uuid()

/** The place an `event_edit` gives its target, in degrees. */
export const placeSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
})

/**
 * The canonical envelope (PRD §3.2). `seq` and `receivedAt` are assigned by
 * the produce λ at receipt; everything else is client-authored. Device
 * `createdAt` is authoritative for ordering (tenet 6).
 *
 * `eventId` keeps the spelling it has. Clients may send it in either case,
 * and `normalizeEnvelope` lowers it at the API. The consumers parse with this
 * schema, so a replayed event keeps the id that its archive object, ledger row
 * and graph node already have.
 */
export const envelopeSchema = z.object({
  schema: z.literal(1),
  eventId: z.uuid(),
  type: z.enum(CANONICAL_TYPES),
  createdAt: isoDateTime,
  tzOffsetMin: z.number().int().min(-840).max(840).nullable().default(null),
  tripId: z.string().min(1).nullable().default(null),
  streamSessionId: z.string().min(1).nullable().default(null),
  text: z.string().nullable().default(null),
  meta: z.record(z.string(), jsonValueSchema).default({}),
  seq: z.string().regex(SEQ_RE).optional(),
  receivedAt: isoDateTime.optional(),
}).superRefine((env, ctx) => {
  if (env.type === 'trip_delete') {
    // It names its trip and carries nothing else: no device context, no file.
    if (env.tripId === null) {
      ctx.addIssue({ code: 'custom', path: ['tripId'], message: 'trip_delete needs tripId, the trip it deletes' })
    }
    if (env.text !== null) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: 'trip_delete carries no text' })
    }
    if (Object.keys(env.meta).length > 0) {
      ctx.addIssue({ code: 'custom', path: ['meta'], message: 'trip_delete carries an empty meta' })
    }
    return
  }
  if (env.type !== 'event_edit' && env.type !== 'event_delete') return
  if (!targetEventIdSchema.safeParse(env.meta.targetEventId).success) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'targetEventId'],
      message: `${env.type} needs meta.targetEventId, the UUID of the event it changes`,
    })
  }
  if (env.type !== 'event_edit') return
  // text: null leaves the text; meta.newCreatedAt and meta.place move the target
  const hasTime = 'newCreatedAt' in env.meta
  const hasPlace = 'place' in env.meta
  if (hasTime && !isoDateTime.safeParse(env.meta.newCreatedAt).success) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'newCreatedAt'],
      message: 'meta.newCreatedAt must be an ISO-8601 instant',
    })
  }
  if (hasPlace && env.meta.place !== null && !placeSchema.safeParse(env.meta.place).success) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'place'],
      message: 'meta.place must be {lat, lon} in degrees, or null',
    })
  }
  if (env.text === null && !hasTime && !hasPlace) {
    ctx.addIssue({
      code: 'custom',
      path: ['text'],
      message: 'event_edit needs text, meta.newCreatedAt or meta.place',
    })
  }
})
export type Envelope = z.infer<typeof envelopeSchema>

/**
 * A file sent to S3 ahead of its event, through a link from `POST /v1/uploads`.
 * A canonical event names it in a top-level `attachment` member. The produce λ
 * resolves it into `meta.s3Key`; `envelopeSchema` drops the member, so it
 * reaches neither Kafka nor the archive.
 */
export const uploadedAttachmentSchema = z.object({
  uploadKey: z.string().min(1).max(256),
})
export type UploadedAttachment = z.infer<typeof uploadedAttachmentSchema>

/**
 * The body of `POST /v1/uploads`: the event the file belongs to, and the
 * file's content type and exact size in bytes. The id becomes part of the
 * upload key, in lower case like the stored event's.
 */
export const uploadRequestSchema = z.object({
  eventId: z.uuid().toLowerCase(),
  contentType: z.string().min(1).max(100),
  bytes: z.number().int().positive(),
})
export type UploadRequest = z.infer<typeof uploadRequestSchema>

/**
 * The exact v0.1.0 wire shape (see `fixtures/legacy-*.json`, captured from the
 * shipped app): `{id, type, createdAt, text?, metadata?, blob?}` with the
 * binary multipart part named by `blob.field` (always `"blob"`).
 */
export const legacyBlobSchema = z.object({
  field: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  byteCount: z.number().int().nonnegative(),
})
export type LegacyBlobDescriptor = z.infer<typeof legacyBlobSchema>

export const legacyEnvelopeSchema = z.object({
  id: z.string().optional(),
  type: z.enum(LEGACY_TYPES),
  createdAt: isoDateTime.optional(),
  text: z.string().nullable().optional(),
  metadata: z.record(z.string(), jsonValueSchema).optional(),
  blob: legacyBlobSchema.nullable().optional(),
})
export type LegacyEnvelope = z.infer<typeof legacyEnvelopeSchema>
