import { z } from 'zod'

/**
 * `live_stats.v1` (PRD §11.1): 60 s tumbling-window stats Flink emits onto
 * `wos.derived.v1` per live trip — km-so-far, rolling pace, event counts.
 * Non-strict on purpose: Flink may grow fields without breaking this consumer.
 * The graph-writer skips these records; the live-publisher merges the latest
 * one per trip into live.json (§9.3).
 */
const rawLiveStatsSchema = z.object({
  schema: z.literal('live_stats.v1'),
  tripId: z.string().min(1),
  /** window close — newest window wins the merge */
  windowEnd: z.iso.datetime({ offset: true }),
  /** Flink emits `kmSoFar` (Envelopes.buildLiveStatsJson); `km` kept for leniency */
  km: z.number().nonnegative().optional(),
  kmSoFar: z.number().nonnegative().optional(),
  /** Flink emits an explicit JSON null for windows with no movement */
  paceMinPerKm: z.number().nonnegative().nullable().optional(),
  events: z.number().int().nonnegative().optional(),
  /** Flink emits per-type counts; the viewer wants a total */
  counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
})

export interface LiveStatsRecord {
  schema: 'live_stats.v1'
  tripId: string
  windowEnd: string
  km?: number
  paceMinPerKm?: number
  events?: number
}

/** Normalized to the viewer's stats vocabulary (km / paceMinPerKm / events). */
export const liveStatsRecordSchema = rawLiveStatsSchema.transform(
  (raw): LiveStatsRecord => ({
    schema: raw.schema,
    tripId: raw.tripId,
    windowEnd: raw.windowEnd,
    ...(raw.kmSoFar !== undefined || raw.km !== undefined ? { km: raw.kmSoFar ?? raw.km } : {}),
    ...(raw.paceMinPerKm !== undefined && raw.paceMinPerKm !== null
      ? { paceMinPerKm: raw.paceMinPerKm }
      : {}),
    ...(raw.events !== undefined || raw.counts !== undefined
      ? {
          events: raw.events ?? Object.values(raw.counts ?? {}).reduce((sum, n) => sum + n, 0),
        }
      : {}),
  }),
)

export const isLiveStatsRecord = (parsed: unknown): boolean =>
  typeof parsed === 'object' &&
  parsed !== null &&
  (parsed as { schema?: unknown }).schema === 'live_stats.v1'

/** Latest-window-wins merge of two candidate records. */
export function newestStats(
  a: LiveStatsRecord | undefined,
  b: LiveStatsRecord | undefined,
): LiveStatsRecord | undefined {
  if (!a) return b
  if (!b) return a
  return b.windowEnd >= a.windowEnd ? b : a
}
