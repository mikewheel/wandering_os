import { haversineMeters, type CanonicalType, type Place } from '@wos/shared'
import type { SnapshotEvent, TrackFix, TripEvent, TripSnapshot } from './source.js'

/**
 * A trip's route, its length and the places its events borrow, worked out from
 * the events by the rules the graph-writer keeps in the graph (PRD §6.1). The
 * archive source builds a snapshot this way, and so does the overlay of edits
 * and deletes (revisions.ts) for a trip whose events moved.
 */

/** One event of a trip, other than a stay. */
export interface TripRow extends TripEvent {
  /** Its own coordinates, null when it has none. */
  place: Place | null
  /** What the page shows of an event of a published type, its place aside. */
  shown?: Omit<SnapshotEvent, 'lat' | 'lon' | 'anchorId'>
}

/** The part of a snapshot that follows from the times and places of its events. */
export type Projection = Pick<TripSnapshot, 'track' | 'trackMeters' | 'events' | 'others'>

/** Non-Geo content events anchor to the nearest fix within 15 min (PRD §6.1). */
const AT_WINDOW_MS = 900_000

/**
 * Order of capture, and of receipt among events of one moment. One without
 * `seq` comes last there, where `ORDER BY` puts it.
 */
export const byCapture = (
  a: Pick<TripEvent, 't' | 'seq'>,
  b: Pick<TripEvent, 't' | 'seq'>,
): number => {
  if (a.t !== b.t) return a.t - b.t
  if (a.seq === b.seq) return 0
  if (a.seq === null || b.seq === null) return a.seq === null ? 1 : -1
  return a.seq < b.seq ? -1 : 1
}

/**
 * The fix nearest in time within 15 min. On a tie it is the earlier one, then
 * the one with the lower eventId, as in the graph-writer (anchors.ts).
 */
export function nearestFix(track: readonly TrackFix[], t: number): TrackFix | undefined {
  let best: TrackFix | undefined
  for (const fix of track) {
    const nearer = Math.abs(fix.t - t) - (best ? Math.abs(best.t - t) : AT_WINDOW_MS)
    if (nearer > 0) continue
    if (!best || nearer < 0 || fix.t < best.t || (fix.t === best.t && fix.id < best.id)) best = fix
  }
  return best
}

export function project(rows: readonly TripRow[]): Projection {
  const track: TrackFix[] = []
  const others: TripEvent[] = []
  let trackMeters = 0
  const ordered = [...rows].sort(byCapture)
  for (const { place, shown, ...event } of ordered) {
    if (place) {
      const previous = track.at(-1)
      if (previous) trackMeters += haversineMeters(previous.lat, previous.lon, place.lat, place.lon)
      track.push({ ...event, lat: place.lat, lon: place.lon })
    } else if (!shown) {
      others.push(event)
    }
  }
  const events = ordered.flatMap(({ t, place, shown }): SnapshotEvent[] => {
    if (!shown) return []
    const anchor = place ? undefined : nearestFix(track, t)
    const { lat, lon } = place ?? anchor ?? { lat: null, lon: null }
    return [{ ...shown, lat, lon, anchorId: anchor?.id ?? null }]
  })
  return { track, trackMeters, events, others }
}

/** The coordinates that an event of a snapshot has of its own. */
const ownPlaceOf = ({ lat, lon, anchorId }: SnapshotEvent): Place | null =>
  anchorId == null && lat !== null && lon !== null ? { lat, lon } : null

/**
 * The rows a snapshot was built from. A content event gives its own place: the
 * graph source reads the route before the events, so the route lacks an event
 * that was stored in between.
 */
export function rowsOf(snapshot: TripSnapshot): TripRow[] {
  const rows = new Map<string, TripRow>()
  for (const { lat, lon, ...event } of snapshot.track) {
    rows.set(event.id, { ...event, place: { lat, lon } })
  }
  for (const shown of snapshot.events) {
    const { id, type, seq } = shown
    rows.set(id, { id, type, t: Date.parse(shown.t), seq, place: ownPlaceOf(shown), shown })
  }
  for (const event of snapshot.others) rows.set(event.id, { ...event, place: null })
  return [...rows.values()]
}
