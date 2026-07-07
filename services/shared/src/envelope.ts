import type { ZodError } from 'zod'
import {
  envelopeSchema,
  legacyEnvelopeSchema,
  LEGACY_TYPE_MAP,
  type Envelope,
  type LegacyBlobDescriptor,
} from './schema.js'
import { uuidFromSha256 } from './ids.js'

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
  legacy: boolean
}

/**
 * Accept either the canonical envelope (PRD §3.2) or the shipped v0.1.0 shape,
 * and return the canonical form. Back-compat synthesis for legacy payloads:
 * `eventId` = client UUID (lowercased) or a sha256-derived UUID of the raw
 * body; `createdAt` = envelope value, else `metadata.timestamp`, else receipt
 * time; `tripId` = the ledger's active trip; `tzOffsetMin` = null.
 */
export function normalizeEnvelope(input: unknown, ctx: NormalizeContext): NormalizedEnvelope {
  if (typeof input === 'object' && input !== null && 'schema' in input) {
    const parsed = envelopeSchema.safeParse(input)
    if (!parsed.success) {
      throw new EnvelopeError(`invalid envelope: ${summarize(parsed.error)}`)
    }
    return { envelope: parsed.data, legacy: false }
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

/**
 * The single source of truth for "this event is an internal test/smoke
 * artifact" — CI/deploy smoke events (`meta.smoke: true`) and integration-test
 * events (`meta.test: true`). Such events flow through the whole pipeline
 * (Kafka → archiver → graph-writer) and stay in the permanent S3 archive like
 * any other event — the archive is the permanent record — but they must never
 * appear on any friend-facing surface (published trip pages, the atlas,
 * live.json, MCP browsing/query tools). The exclusion is orthogonal to
 * PUBLISHED_EVENT_TYPES: a test `note` is a normally-published type that is
 * withheld only because it is a test. Direct `get_event` by id still returns
 * these — the post-deploy smoke asserts on it (PRD §15).
 */
export function isTestEvent(env: Envelope): boolean {
  return env.meta.smoke === true || env.meta.test === true
}

/** Text starts with `@bot`, case-insensitive (PRD §3.4). */
export function isBotTrigger(text: string | null | undefined): boolean {
  return typeof text === 'string' && /^\s*@bot\b/i.test(text)
}

/** The bus-level trigger: `@bot` text on any inbound event, never a bot_reply. */
export function isBotEvent(env: Envelope): boolean {
  return env.type !== 'bot_reply' && isBotTrigger(env.text)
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
