import type { Logger } from '@wos/shared'
import { reviseSnapshot, reviseStrays, type RevisionLoader } from './revisions.js'
import {
  createFallbackStraySource,
  createFallbackTripSource,
  type StraySource,
  type TripSnapshot,
  type TripSource,
} from './source.js'

/**
 * Sources for a page that was built from the archive because the graph did not
 * answer. The graph-writer retries a batch for about ten minutes and gives it
 * up, so after a longer outage the graph answers and lacks events until
 * `just replay` has run. These sources read the graph and the archive, apply
 * the ledger's edits and deletes to both, and take the one that has every
 * event. A graph that does not answer, or that has no such trip, is handled as
 * by the fallback sources (source.ts).
 */

/**
 * The graph's answer if it has every event of the archive, and otherwise the
 * archive's. That has `fromFallback` when it lacks events of the graph in turn,
 * because the archiver is still storing the newest.
 */
function moreComplete<T extends { fromFallback?: boolean }>(
  graph: T,
  archive: T,
  idsOf: (loaded: T) => string[],
  onMissing: (missing: number) => void,
): T {
  const inGraph = new Set(idsOf(graph))
  const inArchive = new Set(idsOf(archive))
  const missing = [...inArchive].filter((id) => !inGraph.has(id)).length
  if (missing === 0) return graph
  onMissing(missing)
  return [...inGraph].every((id) => inArchive.has(id)) ? archive : { ...archive, fromFallback: true }
}

/** The events of a snapshot, stays aside: a snapshot gives them no id, and the archive lacks Flink's. */
const eventIds = ({ track, events, others }: TripSnapshot): string[] =>
  [...track, ...events, ...others].map(({ id }) => id)

export function createComparingTripSource(
  graph: TripSource,
  archive: TripSource,
  loadRevisions: RevisionLoader,
  log?: Logger,
): TripSource {
  const withFallback = createFallbackTripSource(graph, archive, log)
  return {
    async load(tripId) {
      const snapshot = await withFallback.load(tripId)
      // Only a snapshot of the archive lacks stays, and there is nothing to compare it with.
      if (snapshot.staysIncomplete) return snapshot
      const archived = await archive.load(tripId)
      const revisions = await loadRevisions(tripId)
      return moreComplete(
        snapshot,
        archived,
        (loaded) => eventIds(reviseSnapshot(loaded, revisions)),
        (missing) =>
          log?.warn('primary trip source lacks archived events — falling back to the S3 archive', {
            tripId,
            missing,
          }),
      )
    },
  }
}

export function createComparingStraySource(
  graph: StraySource,
  archive: StraySource,
  loadRevisions: RevisionLoader,
  log?: Logger,
): StraySource {
  const withFallback = createFallbackStraySource(graph, archive, log)
  return {
    async loadStrays() {
      const loaded = await withFallback.loadStrays()
      if (loaded.fromFallback) return loaded
      const archived = await archive.loadStrays()
      const revisions = await loadRevisions(null)
      return moreComplete(
        loaded,
        archived,
        ({ strays }) => reviseStrays(strays, revisions).map(({ id }) => id),
        (missing) =>
          log?.warn('primary stray source lacks archived events — falling back to the S3 archive', {
            missing,
          }),
      )
    },
  }
}
