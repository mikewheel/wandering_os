import type { AtlasStrayEntry } from './atlas'
import { OVERLAY_TTL_MS, type OwnerChange } from './ownerChanges'

/**
 * The owner's accepted edits and deletes of strays, shown on the homepage
 * before the atlas shows them. The atlas is rebuilt within about two minutes
 * of a change, and the homepage reads it again only while a trip is live.
 * Each atlas the page reads drops the changes it shows, and those it has not
 * shown within `OVERLAY_TTL_MS`, as on a trip page: the atlas then holds what
 * the API has, a newer edit made on the phone for one. A page that reads no
 * newer atlas keeps a change until it reloads.
 *
 * The rules mirror how the publisher builds a stray (services/publisher:
 * `reviseRow` in revisions.ts and the stray excerpt in atlas.ts).
 */

/** How much of a stray's text the atlas keeps (`ATLAS_STRAY_TEXT_MAX` in services/publisher/src/schema.ts). */
export const STRAY_TEXT_MAX = 200

/** A stray's text as the atlas shows it after an edit: an excerpt, and an empty text as none. */
export const strayExcerpt = (text: string): string | null =>
  text === '' ? null : text.slice(0, STRAY_TEXT_MAX)

/** The strays with the changes applied in the order they were accepted. */
export function applyStrayChanges(
  strays: AtlasStrayEntry[],
  changes: readonly OwnerChange[],
): AtlasStrayEntry[] {
  if (changes.length === 0) return strays
  let shown = strays
  for (const change of changes) {
    if (change.kind === 'delete') {
      shown = shown.filter((stray) => stray.eventId !== change.eventId)
    } else if (change.kind === 'text') {
      const text = strayExcerpt(change.text)
      shown = shown.map((stray) => (stray.eventId === change.eventId ? { ...stray, text } : stray))
    }
  }
  return shown
}

/** The changes that the fetched strays do not show yet, accepted less than `OVERLAY_TTL_MS` before `now`. */
export function pendingStrayChanges(
  fetched: readonly AtlasStrayEntry[],
  changes: readonly OwnerChange[],
  now: number,
): OwnerChange[] {
  return changes.filter((change) => {
    if (change.kind !== 'text' && change.kind !== 'delete') return false
    if (now - change.acceptedAt >= OVERLAY_TTL_MS) return false
    const stray = fetched.find((s) => s.eventId === change.eventId)
    if (change.kind === 'delete') return stray !== undefined
    // an edit of a stray that has left the atlas has nothing left to show
    return stray !== undefined && stray.text !== strayExcerpt(change.text)
  })
}
