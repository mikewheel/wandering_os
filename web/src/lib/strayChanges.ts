import type { AtlasStrayEntry } from './atlas'
import { OVERLAY_TTL_MS, recordChange, type OwnerChange } from './ownerChanges'

/**
 * The owner's accepted edits and deletes of strays, shown on the homepage
 * before the atlas shows them. The atlas is rebuilt within about two minutes
 * of a change, and the homepage reads it again only while a trip is live.
 * Each atlas the page reads drops the changes it shows, and those it has not
 * shown within `OVERLAY_TTL_MS`, as on a trip page: the page then shows what
 * the atlas has, a newer edit made on the phone for one, and says how many
 * changes the atlas lacks until an atlas shows them. A page that reads no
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

/** The accepted changes that no atlas has shown. */
export interface StraySettlement {
  /** Changes the atlas does not show yet. They stay on the page. */
  pending: OwnerChange[]
  /** Changes the atlas has not shown within `OVERLAY_TTL_MS`. They leave the page, which goes on counting them. */
  expired: OwnerChange[]
}

/** Adds an accepted change. It replaces older changes of the same stray as `recordChange` does, expired ones too. */
export function recordStrayChange({ pending, expired }: StraySettlement, change: OwnerChange): StraySettlement {
  return {
    pending: recordChange(pending, change),
    expired: recordChange(expired, change).filter((kept) => kept !== change),
  }
}

/** Sorts the changes the fetched strays do not show by age. Those they show are done. */
export function settleStrayChanges(
  fetched: readonly AtlasStrayEntry[],
  changes: readonly OwnerChange[],
  now: number,
): StraySettlement {
  const result: StraySettlement = { pending: [], expired: [] }
  for (const change of changes) {
    if (shows(fetched, change)) continue
    const unshown = now - change.acceptedAt < OVERLAY_TTL_MS ? result.pending : result.expired
    unshown.push(change)
  }
  return result
}

/** Whether the fetched strays show an edit or a delete, the two changes a stray can have. */
function shows(fetched: readonly AtlasStrayEntry[], change: OwnerChange): boolean {
  if (change.kind !== 'text' && change.kind !== 'delete') return true
  const stray = fetched.find((s) => s.eventId === change.eventId)
  if (change.kind === 'delete') return stray === undefined
  // an edit of a stray that has left the atlas has nothing left to show
  return stray === undefined || stray.text === strayExcerpt(change.text)
}

/** What the line under "Stray captures" says of the expired changes, or null while there are none. */
export function strayCatchUpStatus(expired: readonly OwnerChange[]): string | null {
  const count = expired.length
  if (count === 0) return null
  return `The public homepage does not show ${count} ${count === 1 ? 'change' : 'changes'} yet. Reload to check.`
}
