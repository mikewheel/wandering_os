import {
  botReplyIdFor,
  canDelete,
  holdsDeletedFix,
  type CanonicalType,
  type DeletedEvent,
  type GraphClient,
  type RunFn,
  type StayWindow,
} from '@wos/shared'
import { timedRead } from './cypher-guard.js'
import type { LedgerScan, LedgerScanSource } from './ledgerScan.js'

type Row = Record<string, unknown>

/** A node the graph still holds although a delete in the ledger removes it. */
export interface DeletedNode {
  eventId: string
  /** null for a node outside a trip */
  tripId: string | null
  /** everything the node stores */
  properties: Readonly<Row>
}

/**
 * The nodes every tool leaves out, for every tier: each event with a delete in
 * the ledger, the bot replies to it, and the stays around it when it was a
 * fix. The API records a delete before it answers, and the graph-writer
 * applies it later, so the list is empty again once the graph has caught up.
 */
export interface DeletedEventSource {
  load(): Promise<readonly DeletedNode[]>
}

/** Whether the node is on the trip's route: it has coordinates of its own and is no stay. */
export const isFix = ({ properties }: DeletedNode): boolean =>
  properties.type !== 'stay' &&
  typeof properties.lat === 'number' &&
  typeof properties.lon === 'number'

/**
 * Looks the deletes of each ledger scan up in the graph, once per scan, so
 * their cost is one or two queries a minute and none per tool call. Without a
 * delete in the ledger it reads nothing. Calls that overlap share a lookup. A
 * failed one fails the call and is not kept, as a failed scan.
 */
export function createDeletedEventSource(
  graph: Pick<GraphClient, 'read'>,
  ledger: LedgerScanSource,
): DeletedEventSource {
  const read = timedRead(graph)
  let latest: { scan: LedgerScan; nodes: Promise<readonly DeletedNode[]> } | undefined
  return {
    async load() {
      const scan = await ledger.load()
      if (latest?.scan === scan) return latest.nodes
      const lookup = { scan, nodes: findDeletedNodes(read, scan.deletedEvents) }
      latest = lookup
      lookup.nodes.catch(() => {
        if (latest === lookup) latest = undefined
      })
      return lookup.nodes
    },
  }
}

const nodeOf = ({ properties, tripId }: Row): DeletedNode => ({
  eventId: (properties as Row).eventId as string,
  tripId: (tripId as string | null | undefined) ?? null,
  properties: properties as Row,
})

/**
 * What the graph-writer would remove for these deletes (graph-writer/src/revise.ts):
 *
 * - The event, unless its type cannot be deleted.
 * - The bot replies to it: found by the question a reply names in `replyTo`,
 *   by its `REPLIES_TO` edge, or by its id, which derives from the question's.
 * - The stays of its trip whose window holds its capture time, when it was
 *   captured with coordinates (shared/src/stays.ts). The graph-writer records
 *   that time in the ledger as `fixT` when it applies the delete. Until then
 *   it is read from the event's node (`captureTimeOf`).
 */
async function findDeletedNodes(
  read: RunFn,
  deletedEvents: readonly DeletedEvent[],
): Promise<readonly DeletedNode[]> {
  if (deletedEvents.length === 0) return []
  // The API stores every id in lower case. A node replayed from an older archive object can hold capitals.
  const spellings = ({ eventId }: DeletedEvent) => [eventId, eventId.toUpperCase()]
  const deletes = new Map(deletedEvents.flatMap((event) => spellings(event).map((id) => [id, event])))
  const deleted = [...deletes.keys()]
  const rows = await read(
    `MATCH (e:Event) WHERE e.eventId IN $ids
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     RETURN properties(e) AS properties, t.tripId AS tripId
     UNION ALL
     MATCH (e:Reply) WHERE e.replyTo IN $deleted
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     RETURN properties(e) AS properties, t.tripId AS tripId
     UNION ALL
     MATCH (e:Reply)-[:REPLIES_TO]->(q:Event) WHERE q.eventId IN $deleted
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     RETURN properties(e) AS properties, t.tripId AS tripId`,
    { deleted, ids: [...deleted, ...deleted.map(botReplyIdFor)] },
  )
  const nodes = new Map<string, DeletedNode>()
  for (const node of rows.map(nodeOf)) {
    if (canDelete(node.properties.type as CanonicalType)) nodes.set(node.eventId, node)
  }

  const fixTimes = new Map<string | null, number[]>()
  const addFixTime = (tripId: string | null, t: number): void => {
    const times = fixTimes.get(tripId)
    if (times) times.push(t)
    else fixTimes.set(tripId, [t])
  }
  for (const { tripId, fixT } of deletedEvents) if (fixT !== undefined) addFixTime(tripId, fixT)
  for (const node of nodes.values()) {
    const event = deletes.get(node.eventId) // none for a reply that goes with its question
    const t = event && captureTimeOf(node, event)
    if (t !== undefined) addFixTime(node.tripId, t)
  }
  for (const stay of await staysOf(read, fixTimes)) nodes.set(stay.eventId, stay)
  return [...nodes.values()]
}

/**
 * When a deleted event was captured, if it was captured with coordinates, as
 * far as its node tells:
 *
 * - An edit of the place leaves the time, but the node no longer shows whether
 *   the event came with coordinates, so the event counts as if it had. The
 *   stays around one that came without return once the graph-writer has
 *   applied the delete.
 * - An edit of the time replaces the one on the node once the graph-writer has
 *   applied it. The stays around such an event are left out once the ledger has
 *   its `fixT`. While the graph has applied an earlier edit of the time and not
 *   the newest, the stays around that earlier time are left out.
 */
const captureTimeOf = (
  node: DeletedNode,
  { createdAt: newTime, place: newPlace }: DeletedEvent,
): number | undefined => {
  const t = node.properties.t as number
  if (newTime !== undefined && Date.parse(newTime) === t) return undefined
  return isFix(node) || newPlace !== undefined ? t : undefined
}

/** The stays whose window holds one of their trip's deleted fixes; those outside a trip go by the fixes outside a trip. */
async function staysOf(
  read: RunFn,
  fixTimes: ReadonlyMap<string | null, readonly number[]>,
): Promise<DeletedNode[]> {
  if (fixTimes.size === 0) return []
  const rows = await read(
    `MATCH (e:Stay)
     OPTIONAL MATCH (t:Trip)-[:INCLUDES]->(e)
     WITH e, t WHERE t IS NULL OR t.tripId IN $trips
     RETURN properties(e) AS properties, t.tripId AS tripId`,
    { trips: [...fixTimes.keys()].filter((tripId) => tripId !== null) },
  )
  return rows
    .map(nodeOf)
    .filter((stay) => holdsDeletedFix(windowOf(stay), fixTimes.get(stay.tripId) ?? []))
}

/** The span of a stay's node. One stored without its exact end lasts its duration, which is rounded to the minute. */
const windowOf = ({ properties }: DeletedNode): StayWindow => {
  const { t, endT, durationMin } = properties as { t: number; endT?: number; durationMin?: number }
  return { startT: t, endT: endT ?? t + (durationMin ?? 0) * 60_000 }
}
