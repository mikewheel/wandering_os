import { isPublishedType, round6, strayExcerpt } from '@wos/shared'

/**
 * Events outside every trip. The homepage shows some of them, its strays, and
 * a part of each (shared/src/strays.ts). Friends and anonymous callers get
 * the same from the tools, with a photo at the size it was uploaded, and the
 * owner gets every event whole.
 */

type Row = Record<string, unknown>

/** Whether an event outside every trip is a stray. */
export const isStray = (node: Row, labels: readonly string[]): boolean =>
  isPublishedType(node.type) && !labels.includes('Synthetic')

/** The same in Cypher, for the event in `node`. `$strayTypes` holds PUBLISHED_EVENT_TYPES. */
export const isStrayCypher = (node: string): string =>
  `(${node}.type IN $strayTypes AND NOT ${node}:Synthetic)`

/**
 * The labels that tell more of a stray than its type. The homepage shows none
 * of them, so `get_event` leaves them out and `graph://stats` does not count
 * them: a `Geo` for a stray without coordinates would tell that a privacy
 * zone removed them.
 */
const UNSHOWN_LABELS = ['Geo', 'Imported', 'Derived']

/** Cypher: whether the label in `label` tells no more of a stray than its type. */
export const isStrayLabelCypher = (label: string): string =>
  `NOT ${label} IN ${JSON.stringify(UNSHOWN_LABELS)}`

const rounded = (degrees: unknown): number | null => (typeof degrees === 'number' ? round6(degrees) : null)

/** What the homepage shows of a stray, besides its file. */
export const strayView = ({ eventId, type, createdAt, text, lat, lon }: Row): Row => ({
  eventId,
  type,
  createdAt,
  text: strayExcerpt((text as string | null | undefined) ?? null),
  lat: rounded(lat),
  lon: rounded(lon),
})
