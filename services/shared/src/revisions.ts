import {
  GetCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type { CanonicalType, Envelope } from './schema.js'
import { deletedTripIds } from './tripTombstones.js'

/**
 * Changes to events already posted. `event_edit` replaces the target's text and
 * `event_delete` removes it from the graph, the published pages and MCP. Both
 * name the target in `meta.targetEventId` and carry the target's tripId, so
 * they share its Kafka partition. The S3 archive keeps the original event.
 */
export type Revision =
  | { kind: 'edit'; targetEventId: string; text: string; at: string }
  | { kind: 'delete'; targetEventId: string; at: string }

/** What consumers apply to one event once every revision of it is merged. */
export interface EventRevision {
  deleted: boolean
  text?: string
  /**
   * Capture time, in epoch ms, of a deleted event that had coordinates. The
   * graph-writer records it, and a stay whose window holds it is removed
   * (stays.ts).
   */
  fixT?: number
}

const EDITABLE: ReadonlySet<CanonicalType> = new Set<CanonicalType>([
  'note',
  'location',
  'photo',
  'video',
  'audio',
  'workout',
  'trip_start', // its text is the trip name
  'trip_summary',
])

/** The trip window must survive; stays are derived, so deleting one would not last. */
const UNDELETABLE: ReadonlySet<CanonicalType> = new Set<CanonicalType>([
  'trip_start',
  'trip_end',
  'stay',
  'event_edit',
  'event_delete',
  'trip_delete',
])

export const canEditText = (type: CanonicalType): boolean => EDITABLE.has(type)
export const canDelete = (type: CanonicalType): boolean => !UNDELETABLE.has(type)

export const isRevision = (env: Envelope): boolean =>
  env.type === 'event_edit' || env.type === 'event_delete'

export function revisionOf(env: Envelope): Revision | null {
  if (!isRevision(env)) return null
  const targetEventId = String(env.meta.targetEventId).toLowerCase()
  const at = new Date(env.createdAt).toISOString()
  return env.type === 'event_edit'
    ? { kind: 'edit', targetEventId, text: env.text ?? '', at }
    : { kind: 'delete', targetEventId, at }
}

/**
 * The event with its merged revision applied, or null when it was deleted.
 * A revision its type does not allow has no effect, and neither does an edit
 * that would leave a trip without a name.
 */
export function reviseEnvelope(env: Envelope, revision: EventRevision | undefined): Envelope | null {
  if (!revision) return env
  if (revision.deleted && canDelete(env.type)) return null
  if (revision.text === undefined || !canEditText(env.type)) return env
  if (env.type === 'trip_start' && revision.text.trim() === '') return env
  return { ...env, text: revision.text }
}

const isNewer = (a: { at: string; seq: string }, b: { at: string; seq: string }): boolean =>
  a.at > b.at || (a.at === b.at && a.seq >= b.seq)

/** Merge the revision records found in a set of envelopes: newest edit wins, a delete is final. */
export function collectRevisions(all: Envelope[]): Map<string, EventRevision> {
  const merged = new Map<string, EventRevision>()
  const newest = new Map<string, { at: string; seq: string }>()
  for (const env of all) {
    const revision = revisionOf(env)
    if (!revision) continue
    const entry = merged.get(revision.targetEventId) ?? { deleted: false }
    if (revision.kind === 'delete') {
      entry.deleted = true
    } else {
      const stamp = { at: revision.at, seq: env.seq ?? '' }
      const previous = newest.get(revision.targetEventId)
      if (!previous || isNewer(stamp, previous)) {
        entry.text = revision.text
        newest.set(revision.targetEventId, stamp)
      }
    }
    merged.set(revision.targetEventId, entry)
  }
  return merged
}

/**
 * Archived envelopes as a reader should see them: edits applied, deleted
 * events and revision records gone, and nothing left of a trip that has a
 * `trip_delete`.
 */
export function applyRevisions(all: Envelope[]): Envelope[] {
  const revisions = collectRevisions(all)
  const deletedTrips = deletedTripIds(all)
  return all.flatMap((env) => {
    if (isRevision(env)) return []
    if (env.tripId !== null && deletedTrips.has(env.tripId)) return []
    const revised = reviseEnvelope(env, revisions.get(env.eventId.toLowerCase()))
    return revised ? [revised] : []
  })
}

/**
 * Merged revisions in the ledger table: pk `REV#<tripId>` (or `REV#UNTRIPPED`),
 * sk = the target's eventId. The produce Lambda writes them before the event
 * reaches Kafka, so a consumer that runs ahead of the graph-writer still hides
 * a deleted event. The graph-writer adds `fixT` to the row of a deleted event
 * that had coordinates. Reads are strongly consistent.
 */
export interface RevisionStore {
  /** Merge one event_edit or event_delete. Repeats and late arrivals are harmless. */
  record(env: Envelope): Promise<void>
  /** Store the capture time, in epoch ms, of a deleted event that had coordinates. The first value is kept. */
  recordDeletedFix(tripId: string | null, eventId: string, t: number): Promise<void>
  get(tripId: string | null, eventId: string): Promise<EventRevision | undefined>
  /** every revision in a trip, or of untripped events when tripId is null */
  list(tripId: string | null): Promise<Map<string, EventRevision>>
}

const revisionPk = (tripId: string | null): string => `REV#${tripId ?? 'UNTRIPPED'}`

const fromItem = (item: Record<string, unknown>): EventRevision => ({
  deleted: item.deletedAt !== undefined,
  ...(typeof item.text === 'string' ? { text: item.text } : {}),
  ...(typeof item.fixT === 'number' ? { fixT: item.fixT } : {}),
})

export function createDdbRevisionStore(ddb: DynamoDBDocumentClient, table: string): RevisionStore {
  return {
    async record(env) {
      const revision = revisionOf(env)
      if (!revision) return
      const Key = { pk: revisionPk(env.tripId), sk: revision.targetEventId }
      if (revision.kind === 'delete') {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key,
            UpdateExpression: 'SET deletedAt = if_not_exists(deletedAt, :at)',
            ExpressionAttributeValues: { ':at': revision.at },
          }),
        )
        return
      }
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key,
            UpdateExpression: 'SET #text = :text, editedAt = :at, editSeq = :seq',
            ConditionExpression:
              'attribute_not_exists(editedAt) OR editedAt < :at OR (editedAt = :at AND editSeq <= :seq)',
            ExpressionAttributeNames: { '#text': 'text' },
            ExpressionAttributeValues: {
              ':text': revision.text,
              ':at': revision.at,
              ':seq': env.seq ?? '',
            },
          }),
        )
      } catch (err) {
        // a newer edit is already stored
        if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
      }
    },

    async recordDeletedFix(tripId, eventId, t) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: revisionPk(tripId), sk: eventId.toLowerCase() },
          UpdateExpression: 'SET fixT = if_not_exists(fixT, :t)',
          ExpressionAttributeValues: { ':t': t },
        }),
      )
    },

    async get(tripId, eventId) {
      const result = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: revisionPk(tripId), sk: eventId.toLowerCase() },
          ConsistentRead: true,
        }),
      )
      return result.Item ? fromItem(result.Item) : undefined
    },

    async list(tripId) {
      const revisions = new Map<string, EventRevision>()
      let start: Record<string, unknown> | undefined
      do {
        const page = await ddb.send(
          new QueryCommand({
            TableName: table,
            KeyConditionExpression: 'pk = :pk',
            ExpressionAttributeValues: { ':pk': revisionPk(tripId) },
            ConsistentRead: true,
            ExclusiveStartKey: start,
          }),
        )
        for (const item of page.Items ?? []) revisions.set(item.sk as string, fromItem(item))
        start = page.LastEvaluatedKey
      } while (start)
      return revisions
    },
  }
}

/** In-memory store for tests and dry runs. */
export function createMemoryRevisionStore(): RevisionStore {
  const recorded = new Map<string, Envelope[]>()
  const fixTimes = new Map<string, Map<string, number>>()
  const inTrip = (tripId: string | null): Map<string, EventRevision> => {
    const pk = revisionPk(tripId)
    const merged = collectRevisions(recorded.get(pk) ?? [])
    for (const [eventId, fixT] of fixTimes.get(pk) ?? []) {
      merged.set(eventId, { ...(merged.get(eventId) ?? { deleted: false }), fixT })
    }
    return merged
  }
  return {
    async record(env) {
      if (!isRevision(env)) return
      const pk = revisionPk(env.tripId)
      recorded.set(pk, [...(recorded.get(pk) ?? []), structuredClone(env)])
    },
    async recordDeletedFix(tripId, eventId, t) {
      const pk = revisionPk(tripId)
      const times = fixTimes.get(pk) ?? new Map<string, number>()
      if (!times.has(eventId.toLowerCase())) times.set(eventId.toLowerCase(), t)
      fixTimes.set(pk, times)
    },
    async get(tripId, eventId) {
      return inTrip(tripId).get(eventId.toLowerCase())
    },
    async list(tripId) {
      return inTrip(tripId)
    },
  }
}
