import { z } from 'zod'

/**
 * `live_stats.v1` (PRD §11.1): 60 s tumbling-window stats Flink emits onto
 * `wos.derived.v1` per live trip — km-so-far, rolling pace, event counts.
 * Non-strict on purpose: Flink may grow fields without breaking this consumer.
 * The graph-writer skips these records; the live-publisher merges the latest
 * one per trip into live.json (§9.3).
 */
export const liveStatsRecordSchema = z.object({
  schema: z.literal('live_stats.v1'),
  tripId: z.string().min(1),
  /** window close — newest window wins the merge */
  windowEnd: z.iso.datetime({ offset: true }),
  km: z.number().nonnegative().optional(),
  paceMinPerKm: z.number().nonnegative().optional(),
  events: z.number().int().nonnegative().optional(),
})
export type LiveStatsRecord = z.infer<typeof liveStatsRecordSchema>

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
