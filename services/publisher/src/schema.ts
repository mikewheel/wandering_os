import { z } from 'zod'

/**
 * The published-trip contract (PRD §9.2 data.json + §9.3 live.json), mirrored
 * as zod so the publisher's output and the committed viewer fixtures
 * (`web/public/fixtures/*`) validate against the same source of truth — the
 * viewer is the consumer, so this schema is deliberately strict: unknown keys
 * are rejected, which is also how device metadata is structurally prevented
 * from leaking onto friend-facing surfaces (CLAUDE.md invariant).
 */

/**
 * Content-event types that publish (§9.2): note/photo/audio/bot_reply/workout
 * + markers (incl. pause/resume so friends see intentional quiet spans).
 *
 * DECISION (JULY4 report S7): `llm_exchange` is deliberately NOT published.
 * Notes to the on-device LLM are internal deliberation — owner context, not
 * part of the public trip narrative (they still reach owner surfaces via MCP
 * timelines). Raw geo ticks, sensor, bluetooth and video stay excluded too.
 * Adding a type here retroactively exposes it on EVERY already-published
 * trip's next republish — treat additions as a privacy decision, not a tweak.
 */
export const PUBLISHED_EVENT_TYPES = [
  'note',
  'photo',
  'audio',
  'workout',
  'bot_reply',
  'trip_start',
  'trip_end',
  'trip_summary',
  'trip_pause',
  'trip_resume',
] as const
export type PublishedEventType = (typeof PUBLISHED_EVENT_TYPES)[number]

const isoDateTime = z.iso.datetime({ offset: true })

/** GeoJSON position order: [lon, lat]. */
export const lonLatSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
])
export type LonLat = z.infer<typeof lonLatSchema>

export const publishedStatsSchema = z.strictObject({
  km: z.number().nonnegative(),
  days: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
})
export type PublishedStats = z.infer<typeof publishedStatsSchema>

/** live.json stats may additionally carry the Flink rolling pace (§9.3/§11.1). */
export const liveStatsSchema = publishedStatsSchema.extend({
  paceMinPerKm: z.number().nonnegative().optional(),
})

export const publishedAssetSchema = z.strictObject({
  src: z.string().min(1),
  thumb: z.string().min(1),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
})
export type PublishedAsset = z.infer<typeof publishedAssetSchema>

export const publishedEventSchema = z.strictObject({
  id: z.string().min(1),
  type: z.enum(PUBLISHED_EVENT_TYPES),
  t: isoDateTime,
  text: z.string().nullable(),
  coords: lonLatSchema.nullable(),
  asset: publishedAssetSchema.nullable(),
  replyTo: z.string().nullable(),
})
export type PublishedEvent = z.infer<typeof publishedEventSchema>

export const publishedStaySchema = z.strictObject({
  coords: lonLatSchema,
  start: isoDateTime,
  end: isoDateTime,
  durationMin: z.number().nonnegative(),
})
export type PublishedStay = z.infer<typeof publishedStaySchema>

export const dataJsonSchema = z.strictObject({
  trip: z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    startedAt: isoDateTime,
    endedAt: isoDateTime.nullable(),
    summary: z.string().nullable(),
    status: z.enum(['live', 'archived']),
    stats: publishedStatsSchema,
  }),
  route: z.strictObject({
    type: z.literal('LineString'),
    coordinates: z.array(lonLatSchema),
  }),
  stays: z.array(publishedStaySchema),
  events: z.array(publishedEventSchema).min(1),
})
export type DataJson = z.infer<typeof dataJsonSchema>

export const liveJsonSchema = z.strictObject({
  status: z.enum(['live', 'archived']),
  lastEventAt: isoDateTime,
  headEventId: z.string().min(1),
  stats: liveStatsSchema,
})
export type LiveJson = z.infer<typeof liveJsonSchema>

/**
 * trips/index.json — the friend-facing trip listing the viewer's footer
 * switcher reads. Deliberately the thinnest possible surface: id, name, date
 * range, status. Strictness matters doubly here: this is the one file that
 * spans ALL trips, so an accidental extra field would leak on every page.
 */
export const tripsIndexEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  startedAt: isoDateTime,
  endedAt: isoDateTime.nullable(),
  status: z.enum(['live', 'archived']),
})
export type TripsIndexEntry = z.infer<typeof tripsIndexEntrySchema>

export const tripsIndexSchema = z.strictObject({
  trips: z.array(tripsIndexEntrySchema),
})
export type TripsIndex = z.infer<typeof tripsIndexSchema>
