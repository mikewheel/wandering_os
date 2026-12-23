import { z, type ZodError } from 'zod'
import {
  envelopeSchema,
  legacyEnvelopeSchema,
  uploadedAttachmentSchema,
  LEGACY_TYPE_MAP,
  type Envelope,
  type LegacyBlobDescriptor,
  type UploadedAttachment,
} from './schema.js'
import { uuidFromSha256 } from './ids.js'
import { isRevision } from './revisions.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Thrown for payloads that are neither canonical nor v0.1.0 envelopes. The
 * message is safe to render verbatim in the app's "Last error" row. */
export class EnvelopeError extends Error {}

const summarize = (error: ZodError): string =>
  error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ')

export interface NormalizeContext {
  /** The raw bytes of the `event` multipart part — hash source for synthesized ids. */
  rawEventJson: string | Uint8Array
  receivedAt: Date
  /** The ledger's active-trip window, applied to legacy events only (PRD §3.2). */
  activeTripId?: string | null
}

export interface NormalizedEnvelope {
  envelope: Envelope
  /** Present when a legacy payload declared a binary `blob` part. */
  blob?: LegacyBlobDescriptor
  /** Present when a canonical payload named an uploaded file in `attachment`. */
  upload?: UploadedAttachment
  legacy: boolean
}

/** The `attachment` member of a canonical payload, which `envelopeSchema` drops. */
const attachmentMemberSchema = z.object({ attachment: uploadedAttachmentSchema.nullish() })

/** The `meta` keys that name another event: the target of a change, and a reply's question. */
const EVENT_ID_KEYS = ['targetEventId', 'replyTo']

/**
 * The envelope with every event id in lower case. An id names the event's
 * ledger row, archive object, graph node and files, and an edit or delete
 * looks for them in lower case.
 */
function withLowerCaseIds(env: Envelope): Envelope {
  const meta = { ...env.meta }
  for (const key of EVENT_ID_KEYS) {
    const id = meta[key]
    if (typeof id === 'string' && UUID_RE.test(id)) meta[key] = id.toLowerCase()
  }
  return { ...env, eventId: env.eventId.toLowerCase(), meta }
}

/**
 * Accept either the canonical envelope (PRD §3.2) or the shipped v0.1.0 shape,
 * and return the canonical form, with event ids in lower case. Back-compat
 * synthesis for legacy payloads: `eventId` = client UUID or a sha256-derived
 * UUID of the raw body; `createdAt` = envelope value, else
 * `metadata.timestamp`, else receipt time; `tripId` = the ledger's active
 * trip; `tzOffsetMin` = null.
 */
export function normalizeEnvelope(input: unknown, ctx: NormalizeContext): NormalizedEnvelope {
  if (typeof input === 'object' && input !== null && 'schema' in input) {
    const parsed = envelopeSchema.safeParse(input)
    if (!parsed.success) {
      throw new EnvelopeError(`invalid envelope: ${summarize(parsed.error)}`)
    }
    const member = attachmentMemberSchema.safeParse(input)
    if (!member.success) {
      throw new EnvelopeError(`invalid envelope: ${summarize(member.error)}`)
    }
    return {
      envelope: withLowerCaseIds(parsed.data),
      upload: member.data.attachment ?? undefined,
      legacy: false,
    }
  }

  const parsed = legacyEnvelopeSchema.safeParse(input)
  if (!parsed.success) {
    throw new EnvelopeError(`unrecognized event envelope: ${summarize(parsed.error)}`)
  }
  const legacy = parsed.data

  const clientId = legacy.id?.trim()
  const eventId =
    clientId !== undefined && UUID_RE.test(clientId)
      ? clientId.toLowerCase()
      : uuidFromSha256(ctx.rawEventJson)

  const metaTimestamp = legacy.metadata?.timestamp
  const createdAt =
    legacy.createdAt ??
    (typeof metaTimestamp === 'string' && !Number.isNaN(Date.parse(metaTimestamp))
      ? metaTimestamp
      : ctx.receivedAt.toISOString())

  return {
    envelope: {
      schema: 1,
      eventId,
      type: LEGACY_TYPE_MAP[legacy.type],
      createdAt,
      tzOffsetMin: null,
      tripId: ctx.activeTripId ?? null,
      streamSessionId: null,
      text: legacy.text ?? null,
      meta: legacy.metadata ?? {},
    },
    blob: legacy.blob ?? undefined,
    legacy: true,
  }
}

export interface GeoPoint {
  lat: number
  lon: number
  alt?: number
  hAcc?: number
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

/**
 * Coordinates of an event, understanding both canonical meta keys
 * (`lat`/`lon`/`alt`/`hAcc`) and the v0.1.0 CoreLocation names
 * (`latitude`/`longitude`/`altitude`/`horizontalAccuracy`). An event with
 * coordinates is a `:Geo` node — a member of the spatial TRACK (PRD §3.3).
 */
export function geoOf(env: Envelope): GeoPoint | null {
  const m = env.meta
  const lat = num(m.lat) ?? num(m.latitude)
  const lon = num(m.lon) ?? num(m.longitude)
  if (lat === undefined || lon === undefined) return null
  return {
    lat,
    lon,
    alt: num(m.alt) ?? num(m.altitude),
    hAcc: num(m.hAcc) ?? num(m.horizontalAccuracy),
  }
}

/** Text starts with `@bot`, case-insensitive (PRD §3.4). */
export function isBotTrigger(text: string | null | undefined): boolean {
  return typeof text === 'string' && /^\s*@bot\b/i.test(text)
}

/** The bus-level trigger: `@bot` text on any inbound event, never a bot_reply or an edit. */
export function isBotEvent(env: Envelope): boolean {
  return env.type !== 'bot_reply' && !isRevision(env) && isBotTrigger(env.text)
}

/** Added after the fact: a retro import or a backdated memory. */
export function isImported(env: Envelope): boolean {
  return env.meta.importedAt !== undefined || env.meta.recalledAt !== undefined
}

/**
 * A `trip_start` sent with the app's "Publish while live" switch off. Its trip
 * stays off the web until it ends (PRD §9.3). An absent key means publish.
 */
export function holdsPage(env: Envelope): boolean {
  return env.type === 'trip_start' && env.meta.publishWhileLive === false
}

/**
 * The fields of a `TRIP#<id>/STATE` row that decide who may see the trip. A
 * reader that projects the row projects these, so a field the rule gains
 * reaches every reader.
 */
export const TRIP_VISIBILITY_FIELDS = [
  'deletedAt',
  'visibility',
  'publishWhileLive',
  'startedAt',
  'endedAt',
  'holdReleasedAt',
] as const

/** A STATE row as the visibility rule reads it. */
export type TripVisibilityState = Partial<Record<(typeof TRIP_VISIBILITY_FIELDS)[number], unknown>>

/**
 * A trip that started with `publishWhileLive: false` and has neither ended
 * nor been released by `POST /v1/trips/{tripId}/publish`. A stored `null`
 * reads as an absent field.
 */
export function isHeld(state: TripVisibilityState): boolean {
  return state.publishWhileLive === false && state.endedAt == null && state.holdReleasedAt == null
}

/** Why friends and anonymous readers may not see a trip. */
export type WithheldReason = 'deleted' | 'hidden' | 'held'

/**
 * The one rule every reader of trip visibility applies to a STATE row: the
 * publishers, `just publish` and the MCP server. `deleted` (the tombstone a
 * `trip_delete` writes, shared/src/tripTombstones.ts) wins over the others,
 * because nothing brings a deleted trip back; any stored `deletedAt` counts.
 * `hidden` (unpublished by the owner) wins over `held`, because it outlasts
 * the trip's end. Both withhold the trip from the owner's MCP token too.
 * `null` means friends may see it.
 */
export function withheldReason(state: TripVisibilityState | undefined): WithheldReason | null {
  if (state === undefined) return null
  if (state.deletedAt !== undefined) return 'deleted'
  if (state.visibility === 'hidden') return 'hidden'
  return isHeld(state) ? 'held' : null
}

/**
 * Whether the trip's `trip_start` is stored: its STATE row has `startedAt`,
 * which the produce function and the graph-writer write together with the
 * hold. Until then the trip's other events can already be in the graph, and
 * the `trip_start` that follows can still hold the trip. The live-publisher
 * then builds no first page, the atlas rebuild lists the trip only if it has
 * been published, and the MCP server answers friends as for an unknown trip.
 * `withheldReason` leaves the case out, because the final pass publishes a
 * trip whenever it is asked to.
 */
export function tripStartStored(state: TripVisibilityState | undefined): boolean {
  return state?.startedAt != null
}

/**
 * The `:Day` bucket for an event, in trip-local time: `createdAt +
 * tzOffsetMin`, falling back to the trip's offset, else UTC (PRD §6.1).
 */
export function localDayOf(
  createdAtIso: string,
  tzOffsetMin: number | null | undefined,
  fallbackOffsetMin?: number | null,
): string {
  const utcMs = new Date(createdAtIso).getTime()
  const offset = tzOffsetMin ?? fallbackOffsetMin ?? 0
  return new Date(utcMs + offset * 60_000).toISOString().slice(0, 10)
}
