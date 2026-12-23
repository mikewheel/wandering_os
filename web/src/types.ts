/**
 * Published trip page shapes (PRD §9.2/§9.3) — the output contract of the
 * publisher/live-publisher lambdas, mirrored by `tools/src/fixtures.ts`.
 */

export type EvType =
  | 'photo'
  | 'note'
  | 'audio'
  | 'video'
  | 'workout'
  | 'bot_reply'
  | 'trip_start'
  | 'trip_end'
  | 'trip_summary'
  | 'trip_pause'
  | 'trip_resume'

/**
 * A photo, or the poster of a video. In data.json `src` and `thumb` are
 * relative to the trip's directory; `resolveTripAssets` (lib/media.ts) makes
 * them absolute before a component reads them.
 */
export interface Asset {
  src: string
  thumb: string
  w: number
  h: number
}

/**
 * The playable file of a voice note or video. `src` is relative to the
 * trip's directory, like `Asset.src`, until `resolveTripAssets` resolves it;
 * `w` and `h` are a video's display size.
 */
export type Media =
  | { kind: 'audio'; src: string; durationSec: number }
  | { kind: 'video'; src: string; durationSec: number; w: number; h: number }

export interface Ev {
  id: string
  type: EvType
  t: string
  text: string | null
  coords: [number, number] | null
  /**
   * `coords` is the route's point nearest the event's time, as the event has
   * no place of its own. Absent for its own place, and on every event of a
   * page published before the key existed. Owner mode alone uses it: a capture
   * made inside a drop zone has it too, at the nearest fix outside the zone.
   */
  coordsFrom?: 'route'
  asset: Asset | null
  replyTo: string | null
  /** absent on events without a playable file, and on pages published before the key existed */
  media?: Media
  /** a voice note's transcript; absent when there is none */
  transcript?: string
}

export interface Stay {
  coords: [number, number]
  start: string
  end: string
  durationMin: number
}

export interface TripStats {
  km: number
  days: number
  events: number
}

export interface TripMeta {
  id: string
  name: string
  startedAt: string
  endedAt: string | null
  /**
   * The trip's UTC offset in minutes, as its trip_start recorded it: -420 for
   * UTC−07:00. Null when unknown, and absent on pages published before the
   * key existed.
   */
  tzOffsetMin?: number | null
  summary: string | null
  status: 'live' | 'archived'
  stats: TripStats
}

export interface LineString {
  type: 'LineString'
  coordinates: [number, number][]
}

export interface TripData {
  trip: TripMeta
  route: LineString
  stays: Stay[]
  events: Ev[]
}

export interface LiveInfo {
  status: 'live' | 'archived'
  lastEventAt: string
  headEventId: string
  stats: TripStats
}
