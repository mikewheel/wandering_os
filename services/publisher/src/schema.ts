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
 * Content-event types that publish (§9.2): note, photo, audio, video,
 * workout, bot_reply and the trip markers, pause and resume included.
 * Location fixes, sensor readings, Bluetooth and `llm_exchange` stay off the
 * pages (JULY4 S7, docs/DATA_MODEL.md). A voice note or video publishes with
 * a cleaned copy of its file (media.ts). Adding a type here exposes it on
 * every published trip at its next publish, and among the homepage strays,
 * so an addition is a privacy decision.
 */
export const PUBLISHED_EVENT_TYPES = [
  'note',
  'photo',
  'audio',
  'video',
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

/**
 * A playable file: the cleaned copy of a voice note or video (media.ts).
 * `src` is relative to the page's directory, like `asset.src`; `w` and `h`
 * are a video's display size after rotation.
 */
export const publishedMediaSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('audio'),
    src: z.string().min(1),
    durationSec: z.number().positive(),
  }),
  z.strictObject({
    kind: z.literal('video'),
    src: z.string().min(1),
    durationSec: z.number().positive(),
    w: z.number().int().positive(),
    h: z.number().int().positive(),
  }),
])
export type PublishedMedia = z.infer<typeof publishedMediaSchema>

export const publishedEventSchema = z
  .strictObject({
    id: z.string().min(1),
    type: z.enum(PUBLISHED_EVENT_TYPES),
    t: isoDateTime,
    text: z.string().nullable(),
    coords: lonLatSchema.nullable(),
    /**
     * Written when `coords` is the route's fix nearest the event's time, as
     * the event has no place of its own. Left out for a place of its own.
     */
    coordsFrom: z.literal('route').optional(),
    asset: publishedAssetSchema.nullable(),
    replyTo: z.string().nullable(),
    /** written only when the event has a playable file */
    media: publishedMediaSchema.optional(),
    /** the transcript of a voice note or video, written only when there is one */
    transcript: z.string().min(1).optional(),
  })
  // On an event without coordinates the mark would tell a reader that a
  // privacy zone dropped a point of the route near the event's time.
  .refine((event) => event.coords !== null || event.coordsFrom === undefined, {
    path: ['coordsFrom'],
    message: 'coordsFrom needs coords',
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
    /**
     * UTC offset of the trip's local time in minutes, as its trip_start
     * recorded it, null when unknown; for a client that shows times in the
     * trip's local time. Optional, so a page published without it stays valid.
     */
    tzOffsetMin: z.number().int().min(-840).max(840).nullable().optional(),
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
 * range, status, time of the last event. Strictness matters doubly here: this is the one file that
 * spans ALL trips, so an accidental extra field would leak on every page.
 */
export const tripsIndexEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  startedAt: isoDateTime,
  endedAt: isoDateTime.nullable(),
  status: z.enum(['live', 'archived']),
  /** absent in entries published before the viewer needed it */
  lastEventAt: isoDateTime.optional(),
})
export type TripsIndexEntry = z.infer<typeof tripsIndexEntrySchema>

export const tripsIndexSchema = z.strictObject({
  trips: z.array(tripsIndexEntrySchema),
})
export type TripsIndex = z.infer<typeof tripsIndexSchema>

/**
 * atlas/data.json — the public homepage's world map (PRD §9.7): every visible
 * trip plus the untripped strays. This is the widest friend-facing file of
 * all (it spans EVERY trip and every stray capture), so it is the most
 * strictness-critical surface: entries derive exclusively from
 * already-scrubbed published content, types are the same PUBLISHED_EVENT_TYPES
 * whitelist (llm_exchange stays excluded), and unknown keys are rejected so
 * device metadata is structurally unable to leak.
 */

/** A trip's atlas route budget — a silhouette, not the full ≤2,000-pt line. */
export const ATLAS_ROUTE_POINTS = 100

/** Stray text is an excerpt, never the full note. */
export const ATLAS_STRAY_TEXT_MAX = 200

/** [west, south, east, north] over the already-scrubbed coordinates. */
export const bboxSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
])

export const atlasTripSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(['live', 'archived']),
  startedAt: isoDateTime,
  endedAt: isoDateTime.nullable(),
  /** lets the homepage stop showing a silent trip as live; absent in older entries */
  lastEventAt: isoDateTime.optional(),
  bbox: bboxSchema.nullable(),
  route: z.array(lonLatSchema).max(ATLAS_ROUTE_POINTS).nullable(),
  counts: z.strictObject({
    events: z.number().int().nonnegative(),
    photos: z.number().int().nonnegative(),
  }),
})
export type AtlasTrip = z.infer<typeof atlasTripSchema>

/** Location-less strays keep coords null — they surface temporally only. */
export const atlasStraySchema = z.strictObject({
  eventId: z.string().min(1),
  type: z.enum(PUBLISHED_EVENT_TYPES),
  t: isoDateTime,
  coords: lonLatSchema.nullable(),
  text: z.string().max(ATLAS_STRAY_TEXT_MAX).nullable(),
  /**
   * `assets/<eventId>.jpg` relative to `atlas/`, a photo or a video's poster,
   * as on the trip pages.
   */
  asset: z.string().min(1).nullable(),
  thumb: z.string().min(1).nullable(),
  /**
   * The eventId of the stray that a `bot_reply` answers. Written only while
   * the atlas lists that stray, so it names no event that is not published
   * here. Optional for the reason given at `media`.
   */
  replyTo: z.string().min(1).optional(),
  /**
   * Written only when the stray has a playable file. Optional so that strays
   * stored before the key existed stay valid: parseAtlas drops any stray that
   * fails this schema.
   */
  media: publishedMediaSchema.optional(),
})
export type AtlasStray = z.infer<typeof atlasStraySchema>

export const atlasSchema = z.strictObject({
  schema: z.literal('atlas.v1'),
  generatedAt: isoDateTime,
  trips: z.array(atlasTripSchema),
  strays: z.array(atlasStraySchema),
})
export type Atlas = z.infer<typeof atlasSchema>
