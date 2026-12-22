import {
  canDelete,
  canEditText,
  deletedFixTimes,
  haversineMeters,
  holdsDeletedFix,
  revisionFor,
  type EventRevision,
  type Place,
} from '@wos/shared'
import { assetKeysFor } from './assets.js'
import {
  nearestFix,
  type SnapshotEvent,
  type SnapshotStay,
  type StrayEvent,
  type TripSnapshot,
} from './source.js'

export type Revisions = ReadonlyMap<string, EventRevision>

/** Reads the merged edits and deletes of one trip, or of untripped events when tripId is null. */
export type RevisionLoader = (tripId: string | null) => Promise<Revisions>

/** How often a publish starts over because an edit or delete arrived while it was building. */
export const REVISION_ATTEMPTS = 5

/**
 * Build from the current edits and deletes, then check that none arrived
 * meanwhile. Encoding photos takes minutes, and a page built before a delete
 * or a move must not overwrite the one published after it.
 */
export async function buildWithRevisions<T>(
  load: () => Promise<Revisions>,
  build: (revisions: Revisions) => Promise<T>,
): Promise<{ result: T; revisions: Revisions }> {
  let revisions = await load()
  for (let attempt = 0; attempt < REVISION_ATTEMPTS; attempt += 1) {
    const result = await build(revisions)
    const latest = await load()
    if (sameRevisions(revisions, latest)) return { result, revisions }
    revisions = latest
  }
  throw new Error(`revisions kept changing during ${REVISION_ATTEMPTS} builds`)
}

function sameRevisions(a: Revisions, b: Revisions): boolean {
  if (a.size !== b.size) return false
  for (const [id, revision] of a) {
    const other = b.get(id)
    if (!other || other.deleted !== revision.deleted || other.text !== revision.text) return false
    if (other.fixT !== revision.fixT) return false
    if (other.createdAt !== revision.createdAt || !samePlace(other.place, revision.place)) return false
  }
  return true
}

const samePlace = (a: Place | null | undefined, b: Place | null | undefined): boolean =>
  a === b || (a != null && b != null && a.lat === b.lat && a.lon === b.lon)

/** What `reviseRow` reads of a trip's event or a stray: `replyTo` names a bot reply's question. */
type RevisableRow = Pick<StrayEvent, 'id' | 'type' | 'text'> & { replyTo?: string | null }

/** The row with its revision applied, or null when it or the question it answers was deleted. */
function reviseRow<T extends RevisableRow>(
  row: T,
  revisions: Revisions,
): T | null {
  const revision = revisionFor(revisions, { eventId: row.id, type: row.type, replyTo: row.replyTo })
  if (!revision) return row
  if (revision.deleted && canDelete(row.type)) return null
  if (revision.text === undefined || !canEditText(row.type)) return row
  if (row.type === 'trip_start' && revision.text.trim() === '') return row
  return { ...row, text: revision.text === '' ? null : revision.text }
}

const reviseRows = <T extends RevisableRow>(
  rows: T[],
  revisions: Revisions,
): T[] =>
  rows.flatMap((row) => {
    const revised = reviseRow(row, revisions)
    return revised ? [revised] : []
  })

export const reviseStrays = (rows: StrayEvent[], revisions: Revisions): StrayEvent[] =>
  reviseRows(rows, revisions)

/**
 * The stays in which no deleted event with coordinates was captured
 * (shared/src/stays.ts). The capture times come from the ledger, from the
 * deleted fixes still in the snapshot, and from the deletes the archive source
 * applied. The graph-writer may not have recorded the last two in the ledger
 * yet. A fix in the snapshot that an edit moved or placed holds the edited
 * time and place, so its capture time comes from the ledger alone.
 */
export function reviseStays(
  stays: SnapshotStay[],
  snapshot: TripSnapshot,
  revisions: Revisions,
): SnapshotStay[] {
  const fixTimes = [
    ...deletedFixTimes(revisions),
    ...snapshot.track.flatMap((fix) => {
      const revision = fix.id === undefined ? undefined : revisions.get(fix.id)
      if (revision?.deleted !== true) return []
      return revision.createdAt === undefined && revision.place === undefined ? [fix.t] : []
    }),
    ...(snapshot.deletedFixTimes ?? []),
  ]
  return stays.filter(
    (stay) =>
      !holdsDeletedFix({ startT: Date.parse(stay.start), endT: Date.parse(stay.end) }, fixTimes),
  )
}

/** The snapshot with edits and deletes applied that the graph may not have yet. */
export function reviseSnapshot(snapshot: TripSnapshot, revisions: Revisions): TripSnapshot {
  if (revisions.size === 0) return snapshot
  const isDeleted = (id: string | null | undefined): boolean =>
    id != null && revisions.get(id)?.deleted === true

  const track = snapshot.track.filter((fix) => !isDeleted(fix.id))
  const stays = reviseStays(snapshot.stays, snapshot, revisions)
  const replace = (event: SnapshotEvent): SnapshotEvent => {
    if (!isDeleted(event.anchorId)) return event
    const anchor = nearestFix(track, Date.parse(event.t))
    return { ...event, lat: anchor?.lat ?? null, lon: anchor?.lon ?? null, anchorId: anchor?.id }
  }
  const events = reviseRows(snapshot.events, revisions).map(replace)

  const gone = new Set<string>()
  for (const { id } of snapshot.track) if (id !== undefined && isDeleted(id)) gone.add(id)
  const kept = new Set(events.map((event) => event.id))
  for (const { id } of snapshot.events) if (!kept.has(id)) gone.add(id)

  const start = events.find((event) => event.type === 'trip_start')
  const summary = events.find((event) => event.type === 'trip_summary')
  const hadSummary = snapshot.events.some((event) => event.type === 'trip_summary')
  return {
    ...snapshot,
    name: start && revisions.has(start.id) ? start.text : snapshot.name,
    summary: hadSummary ? (summary?.text ?? null) : snapshot.summary,
    track,
    trackMeters:
      track.length === snapshot.track.length
        ? snapshot.trackMeters
        : track.reduce((meters, fix, i) => {
            const previous = track[i - 1]
            return previous
              ? meters + haversineMeters(previous.lat, previous.lon, fix.lat, fix.lon)
              : meters
          }, 0),
    stays,
    events,
    totalEvents: snapshot.totalEvents - gone.size - (snapshot.stays.length - stays.length),
  }
}

/** Web-bucket keys of every file a deleted event may have published under `pageDir`. */
export const deletedAssetKeys = (pageDir: string, revisions: Revisions): string[] =>
  [...revisions].flatMap(([id, revision]) => (revision.deleted ? assetKeysFor(pageDir, id) : []))
