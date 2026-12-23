import { isDeepStrictEqual } from 'node:util'
import {
  canDelete,
  changesTo,
  deletedFixTime,
  deletedFixTimes,
  holdsDeletedFix,
  revisionFor,
  type CanonicalType,
  type EventChanges,
  type EventRevision,
} from '@wos/shared'
import { assetKeysFor } from './assets.js'
import { byCapture, project, rowsOf, type TripRow } from './projection.js'
import {
  summaryOf,
  type SnapshotEvent,
  type SnapshotStay,
  type StrayEvent,
  type TripSnapshot,
} from './source.js'

export type Revisions = ReadonlyMap<string, EventRevision>

/** Reads the merged edits and deletes of one trip, or of untripped events when tripId is null. */
export type RevisionLoader = (tripId: string | null) => Promise<Revisions>

/** How often one publish builds its page at most. */
const MAX_BUILDS = 5

/**
 * Builds a page from the current edits and deletes, and builds it again when
 * the result may be out of date:
 * - an edit or delete arrived during the build. A page without it must not
 *   overwrite the one published after it, so the last build throws.
 * - the build made files, which `filesMade` counts. That can take minutes, in
 *   which the trip goes on. The next build has the files and is quick. The
 *   last build counts, whatever it made.
 */
export async function buildWithRevisions<T>(
  load: () => Promise<Revisions>,
  build: (revisions: Revisions) => Promise<T>,
  filesMade: () => number = () => 0,
): Promise<{ result: T; revisions: Revisions }> {
  let revisions = await load()
  for (let builds = 1; ; builds += 1) {
    const before = filesMade()
    const result = await build(revisions)
    const latest = await load()
    const last = builds === MAX_BUILDS
    if (isDeepStrictEqual(revisions, latest)) {
      if (last || filesMade() === before) return { result, revisions }
    } else if (last) {
      throw new Error(`revisions kept changing during ${MAX_BUILDS} builds`)
    }
    revisions = latest
  }
}

/** The edits of an event that the ledger holds, or null when it or the question it answers was deleted. */
const changesOf = (
  event: { id: string; type: CanonicalType; replyTo?: string | null },
  revisions: Revisions,
): EventChanges | null =>
  changesTo(
    event.type,
    revisionFor(revisions, { eventId: event.id, type: event.type, replyTo: event.replyTo }),
  )

/** The strays with the ledger's edits and deletes applied. */
export const reviseStrays = (strays: StrayEvent[], revisions: Revisions): StrayEvent[] =>
  strays
    .flatMap((stray) => {
      const changes = changesOf(stray, revisions)
      if (changes === null) return []
      const { text, createdAt, place } = changes
      return [
        {
          ...stray,
          ...(text === undefined ? {} : { text: text || null }),
          ...(createdAt === undefined ? {} : { t: createdAt }),
          ...(place === undefined ? {} : { lat: place?.lat ?? null, lon: place?.lon ?? null }),
        },
      ]
    })
    .sort((a, b) =>
      byCapture({ t: Date.parse(a.t), seq: a.seq }, { t: Date.parse(b.t), seq: b.seq }),
    )

/**
 * The stays in which no deleted event with coordinates was captured
 * (shared/src/stays.ts). The capture times come from the ledger, and from the
 * deletes the archive source applied. Where the ledger does not say whether a
 * deleted event had coordinates, its place in the snapshot does, so this reads
 * a snapshot to which no edit or delete of the ledger was applied.
 */
export function reviseStays(
  stays: SnapshotStay[],
  snapshot: TripSnapshot,
  revisions: Revisions,
): SnapshotStay[] {
  const fixTimes = [
    ...deletedFixTimes(revisions),
    ...snapshot.track.flatMap((fix) => {
      const revision = revisions.get(fix.id.toLowerCase())
      const t = revision?.deleted && canDelete(fix.type) ? deletedFixTime(revision, fix) : undefined
      return t === undefined ? [] : [t]
    }),
    ...(snapshot.deletedFixTimes ?? []),
  ]
  return stays.filter(
    (stay) =>
      !holdsDeletedFix({ startT: Date.parse(stay.start), endT: Date.parse(stay.end) }, fixTimes),
  )
}

/** The event at the time and place the ledger's edits give it, or null when it was deleted. */
function reviseRow(row: TripRow, revisions: Revisions): TripRow | null {
  const { id, type, shown } = row
  const changes = changesOf({ id, type, replyTo: shown?.replyTo }, revisions)
  if (changes === null) return null
  const { createdAt, place } = changes
  return {
    ...row,
    ...(place === undefined ? {} : { place }),
    ...(createdAt === undefined ? {} : { t: Date.parse(createdAt) }),
    ...(createdAt === undefined || !shown ? {} : { shown: { ...shown, t: createdAt } }),
  }
}

/**
 * The snapshot with the ledger's edits and deletes applied, which its source
 * may lack. The result is the snapshot that `buildSnapshotFromEnvelopes` gives
 * for the revised events: once an event moved or went, the route, its length
 * and the borrowed places are worked out again (projection.ts). A snapshot
 * whose source has applied everything stays as it is, except for a stay kept
 * from the page around an event that the source has left out. That check needs
 * no revisions, so it also runs where there is no ledger.
 */
export function reviseSnapshot(snapshot: TripSnapshot, revisions: Revisions): TripSnapshot {
  const stays = reviseStays(snapshot.stays, snapshot, revisions)
  const rows = rowsOf(snapshot)
  const kept = rows.flatMap((row) => reviseRow(row, revisions) ?? [])
  const arranged = isDeepStrictEqual(kept, rows) ? snapshot : { ...snapshot, ...project(kept) }

  const editedText = (event: SnapshotEvent): string | undefined => changesOf(event, revisions)?.text
  const events = arranged.events.map((event) => {
    const text = editedText(event)
    return text === undefined ? event : { ...event, text: text || null }
  })
  const start = events.find((event) => event.type === 'trip_start')
  return {
    ...arranged,
    name: (start && editedText(start)) ?? snapshot.name,
    summary: summaryOf(events),
    stays,
    events,
    totalEvents:
      snapshot.totalEvents - (rows.length - kept.length) - (snapshot.stays.length - stays.length),
  }
}

/** Web-bucket keys of every file a deleted event may have published under `pageDir`. */
export const deletedAssetKeys = (pageDir: string, revisions: Revisions): string[] =>
  [...revisions].flatMap(([id, revision]) => (revision.deleted ? assetKeysFor(pageDir, id) : []))
