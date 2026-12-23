import { isPublishedType, strayExcerpt } from '@wos/shared'

/**
 * Events outside every trip. The homepage shows some of them, its strays, and
 * a part of each (shared/src/strays.ts). Friends and anonymous callers get
 * the same from the tools, and the owner gets every event whole.
 */

type Row = Record<string, unknown>

/** Whether an event outside every trip is a stray. */
export const isStray = (node: Row, labels: readonly string[]): boolean =>
  isPublishedType(node.type) && !labels.includes('Synthetic')

/** The same in Cypher, for the event in `node`. `$strayTypes` holds PUBLISHED_EVENT_TYPES. */
export const isStrayCypher = (node: string): string =>
  `(${node}.type IN $strayTypes AND NOT ${node}:Synthetic)`

/**
 * What the homepage shows of a stray, besides its file. Its labels stay out
 * with the rest of the node, because `Geo` on an event without coordinates
 * tells that a privacy zone removed them.
 */
export const strayView = ({ eventId, type, createdAt, text, lat, lon }: Row): Row => ({
  eventId,
  type,
  createdAt,
  text: strayExcerpt((text as string | null | undefined) ?? null),
  lat: lat ?? null,
  lon: lon ?? null,
})
