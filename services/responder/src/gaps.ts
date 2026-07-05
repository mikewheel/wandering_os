import { haversineMeters } from '@wos/shared'
import { localDate, localHhmm, truncate } from './context.js'

/**
 * The interview gap-finder (PRD §8.1, acceptance §8.3). Pure: callers fetch
 * the trip's events (temporal spine order, §6.1) and previously-asked gaps;
 * this ranks the holes and phrases one concrete question.
 */

export interface GapEvent {
  eventId: string
  t: number
  type: string
  text?: string | null
  lat?: number | null
  lon?: number | null
}

export interface Gap {
  kind: 'temporal' | 'jump'
  start: GapEvent
  end: GapEvent
  /** ISO timestamps of the bounding events — carried on the reply as meta.gapStart/gapEnd */
  gapStart: string
  gapEnd: string
  durationMs: number
  /** straight-line distance for jump gaps (and temporal gaps between two fixes) */
  meters?: number
}

export interface AskedGap {
  gapStart: string
  gapEnd: string
}

/** Temporal Δ > 90 min between consecutive events (PRD §8.1). */
export const TEMPORAL_GAP_MS = 90 * 60_000
/** TRACK jump > 2 km between consecutive fixes with nothing captured between. */
export const JUMP_METERS = 2_000

/** Modalities that count as "something was captured" inside a jump. A workout
 * is capture (a swim between two fixes explains the hop — S9). */
const CONTENT_TYPES = new Set(['note', 'photo', 'audio', 'video', 'llm_exchange', 'workout'])

/** Silence bounded by pause/resume markers is deliberate, never a gap (S6). */
const isPause = (e: GapEvent): boolean => e.type === 'trip_pause'
const isResume = (e: GapEvent): boolean => e.type === 'trip_resume'

const hasCoords = (e: GapEvent): e is GapEvent & { lat: number; lon: number } =>
  typeof e.lat === 'number' && typeof e.lon === 'number'

const iso = (t: number): string => new Date(t).toISOString()

const gapOf = (kind: Gap['kind'], start: GapEvent, end: GapEvent, meters?: number): Gap => ({
  kind,
  start,
  end,
  gapStart: iso(start.t),
  gapEnd: iso(end.t),
  durationMs: end.t - start.t,
  ...(meters !== undefined ? { meters } : {}),
})

/**
 * All gaps of a trip, largest first (by silent duration; a jump also spans
 * time). A pair that qualifies both ways is reported once, as temporal, with
 * its meters attached.
 */
export function findGaps(events: GapEvent[]): Gap[] {
  const sorted = [...events].sort((a, b) => a.t - b.t || a.eventId.localeCompare(b.eventId))
  const byPair = new Map<string, Gap>()

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i]!
    const end = sorted[i + 1]!
    // Intentional silence: everything after a pause is deliberate until the
    // resume (even a forgotten resume — the pause said "stop asking").
    if (isPause(start) || isResume(end)) continue
    if (end.t - start.t > TEMPORAL_GAP_MS) {
      const meters =
        hasCoords(start) && hasCoords(end)
          ? haversineMeters(start.lat, start.lon, end.lat, end.lon)
          : undefined
      byPair.set(`${start.eventId}|${end.eventId}`, gapOf('temporal', start, end, meters))
    }
  }

  const fixes = sorted.filter(hasCoords)
  for (let i = 0; i < fixes.length - 1; i += 1) {
    const start = fixes[i]!
    const end = fixes[i + 1]!
    const meters = haversineMeters(start.lat, start.lon, end.lat, end.lon)
    if (meters <= JUMP_METERS) continue
    const contentBetween = sorted.some(
      (e) => CONTENT_TYPES.has(e.type) && e.t > start.t && e.t < end.t,
    )
    if (contentBetween) continue
    // A pause between the fixes means "paused, then traveled" — deliberate.
    const pausedBetween = sorted.some((e) => isPause(e) && e.t > start.t && e.t < end.t)
    if (pausedBetween) continue
    const key = `${start.eventId}|${end.eventId}`
    const existing = byPair.get(key)
    if (existing) {
      existing.meters = meters // both a silence and a jump — one gap, temporal kind
    } else {
      byPair.set(key, gapOf('jump', start, end, meters))
    }
  }

  return [...byPair.values()].sort((a, b) => b.durationMs - a.durationMs || a.start.t - b.start.t)
}

/** The largest gap not yet asked about — repeat invocations walk down the list. */
export function pickGap(gaps: Gap[], asked: AskedGap[]): Gap | undefined {
  const seen = new Set(asked.map((g) => `${g.gapStart}|${g.gapEnd}`))
  return gaps.find((g) => !seen.has(`${g.gapStart}|${g.gapEnd}`))
}

const humanDuration = (ms: number): string => {
  const totalMin = Math.round(ms / 60_000)
  const h = Math.floor(totalMin / 60)
  const min = totalMin % 60
  if (h === 0) return `${min} min`
  if (min === 0) return `${h} h`
  return `${h} h ${min} min`
}

const stampOf = (t: number, offsetMin: number, withDate: boolean): string =>
  withDate ? `${localDate(t, offsetMin)} ${localHhmm(t, offsetMin)}` : localHhmm(t, offsetMin)

const describeEvent = (e: GapEvent, offsetMin: number, withDate: boolean): string => {
  const noun = e.type === 'trip_start' ? 'trip start' : e.type.replace(/_/g, ' ')
  const excerpt = e.text ? ` "${truncate(e.text, 40)}"` : ''
  return `the ${noun}${excerpt} at ${stampOf(e.t, offsetMin, withDate)}`
}

/**
 * ONE concrete question naming the gap timestamps (PRD §8.1) — e.g. "You went
 * quiet between the photo "Ferry building" at 11:04 and the note "Ramen was
 * worth it" at 13:40 — where did those 2 h 36 min go?"
 */
export function interviewQuestion(gap: Gap, tzOffsetMin: number | null | undefined): string {
  const offset = tzOffsetMin ?? 0
  const withDate = localDate(gap.start.t, offset) !== localDate(gap.end.t, offset)
  const start = describeEvent(gap.start, offset, withDate)
  const end = describeEvent(gap.end, offset, withDate)
  if (gap.kind === 'jump') {
    const km = ((gap.meters ?? 0) / 1000).toFixed(1)
    return `Between ${start} and ${end} you jumped ${km} km with nothing captured on the way — how did you get there, and what did you pass?`
  }
  return `You went quiet between ${start} and ${end} — where did those ${humanDuration(gap.durationMs)} go?`
}
