import type { AtlasStrayEntry } from './atlas'
import { leavesWith, OVERLAY_TTL_MS, recordChange, replaces, valueShown, type OwnerChange } from './ownerChanges'

/**
 * The owner's accepted edits and deletes of strays, shown on the homepage
 * before the atlas shows them. The atlas is rebuilt within about two minutes
 * of a change, and the homepage reads it again only while a trip is live and
 * for three minutes after a request whose answer was lost.
 * Each atlas the page reads drops the changes it shows, and those it has not
 * shown within `OVERLAY_TTL_MS`, as on a trip page. The page then shows what
 * the atlas has. An edit is done when that is another text than the atlas had
 * when the edit was sent, as a newer edit made on the phone replaced it. The
 * page counts the other changes until an atlas shows them. A page that reads
 * no newer atlas keeps a change until it reloads.
 *
 * The rules mirror how the publisher builds a stray (`reviseRow` in
 * services/publisher/src/revisions.ts and `strayExcerpt` in
 * services/shared/src/strays.ts). A deleted question takes the bot's reply
 * along, which the atlas marks with `replyTo`.
 */

/** How much of a stray's text the atlas keeps (`STRAY_TEXT_MAX` in services/shared/src/strays.ts). */
export const STRAY_TEXT_MAX = 200

/** A stray's text as the atlas shows it after an edit: an excerpt, and an empty text as none. */
export const strayExcerpt = (text: string): string | null =>
  text === '' ? null : text.slice(0, STRAY_TEXT_MAX)

/** Whether a delete of `eventId` takes this stray along. */
const goesWith = ({ eventId: id, type, replyTo }: AtlasStrayEntry, eventId: string): boolean =>
  leavesWith({ id, type, replyTo }, eventId)

/** The strays with the changes applied in the order they were accepted. */
export function applyStrayChanges(
  strays: AtlasStrayEntry[],
  changes: readonly OwnerChange[],
): AtlasStrayEntry[] {
  if (changes.length === 0) return strays
  let shown = strays
  for (const change of changes) {
    if (change.kind === 'delete') {
      shown = shown.filter((stray) => !goesWith(stray, change.eventId))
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
    pending: recordChange(pending, change, expired),
    expired: expired.filter((older) => !replaces(change, older)),
  }
}

/**
 * Sorts the changes the fetched strays do not show by age. Those they show
 * are done, and so is one that a newer edit has replaced once it is
 * `OVERLAY_TTL_MS` old.
 */
export function settleStrayChanges(
  fetched: readonly AtlasStrayEntry[],
  changes: readonly OwnerChange[],
  now: number,
): StraySettlement {
  const result: StraySettlement = { pending: [], expired: [] }
  for (const change of changes) {
    const shown = shows(fetched, change)
    const ended = now - change.acceptedAt >= OVERLAY_TTL_MS
    if (shown === 'yes' || (shown === 'replaced' && ended)) continue
    const unshown = ended ? result.expired : result.pending
    unshown.push(change)
  }
  return result
}

/** What the fetched strays show of an edit or a delete, the two changes a stray can have. */
function shows(fetched: readonly AtlasStrayEntry[], change: OwnerChange): 'yes' | 'not yet' | 'replaced' {
  if (change.kind === 'delete') return fetched.some((stray) => goesWith(stray, change.eventId)) ? 'not yet' : 'yes'
  if (change.kind !== 'text') return 'yes'
  const stray = fetched.find((s) => s.eventId === change.eventId)
  // an edit of a stray that has left the atlas has nothing left to show
  if (stray === undefined) return 'yes'
  return valueShown(change.text, change, (text) => strayExcerpt(text) === stray.text)
}

/** What the line under "Stray captures" says of the expired changes, or null while there are none. */
export function strayCatchUpStatus(expired: readonly OwnerChange[]): string | null {
  const count = expired.length
  if (count === 0) return null
  return `The public homepage does not show ${count} ${count === 1 ? 'change' : 'changes'} yet. Reload to check.`
}
