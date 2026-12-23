import {
  GetCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import { placeSchema, type CanonicalType, type Envelope } from './schema.js'
import { deletedTripIds } from './tripTombstones.js'

/**
 * Changes to events already posted. `event_edit` replaces the target's text,
 * its time (`meta.newCreatedAt`) or its place (`meta.place`), and
 * `event_delete` removes it from the graph, the published pages and MCP. Both
 * name the target in `meta.targetEventId` and carry the target's tripId, so
 * they share its Kafka partition. The S3 archive keeps the original event.
 */
export type Revision =
  | {
      kind: 'edit'
      targetEventId: string
      at: string
      text?: string
      createdAt?: string
      place?: Place | null
    }
  | { kind: 'delete'; targetEventId: string; at: string }

/** Coordinates in degrees, as an edit sets them. */
export interface Place {
  lat: number
  lon: number
}

/** What consumers apply to one event once every revision of it is merged. */
export interface EventRevision {
  deleted: boolean
  text?: string
  /** The event's new capture time, ISO-8601 in UTC. */
  createdAt?: string
  /** The event's new coordinates; null removes its own. */
  place?: Place | null
  /**
   * Capture time, in epoch ms, of a deleted event that was captured with
   * coordinates, and null for one captured without. A stay whose window holds
   * the time is removed (stays.ts). The API stores it with the delete. Absent
   * while the ledger does not know, until the graph-writer has the event.
   */
  fixT?: number | null
  /**
   * The capture time of a deleted event, stored in place of `fixT` when the
   * event's `EV#` row does not say whether it came with coordinates.
   */
  captureT?: number
}

/** An event as it was captured, as far as its `EV#` row in the ledger tells. Edits leave that row alone. */
export interface Capture {
  /** epoch ms */
  t?: number
  /** Whether the event came with coordinates. Absent on a row from before the API recorded it. */
  located?: boolean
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

/**
 * Content events and single positions. Trip markers set the trip's dates, and
 * stream fixes, sensor and bluetooth readings, model exchanges, replies and
 * stays keep the time and place they were recorded with.
 */
const MOVABLE: ReadonlySet<CanonicalType> = new Set<CanonicalType>([
  'note',
  'location',
  'photo',
  'video',
  'audio',
  'workout',
])

export const canMove = (type: CanonicalType): boolean => MOVABLE.has(type)
/** A `location` event is a position, so it can move but not lose its place. */
export const canClearPlace = (type: CanonicalType): boolean => canMove(type) && type !== 'location'

export const isRevision = (env: Envelope): boolean =>
  env.type === 'event_edit' || env.type === 'event_delete'

/** A place read from an edit or a ledger row: null to clear, undefined when absent or unreadable. */
const placeOf = (value: unknown): Place | null | undefined => {
  if (value === null) return null
  const place = placeSchema.safeParse(value)
  return place.success ? place.data : undefined
}

export function revisionOf(env: Envelope): Revision | null {
  if (!isRevision(env)) return null
  const targetEventId = String(env.meta.targetEventId).toLowerCase()
  const at = new Date(env.createdAt).toISOString()
  if (env.type === 'event_delete') return { kind: 'delete', targetEventId, at }
  const { newCreatedAt } = env.meta
  const createdAt = typeof newCreatedAt === 'string' ? new Date(newCreatedAt).toISOString() : undefined
  const place = placeOf(env.meta.place)
  return {
    kind: 'edit',
    targetEventId,
    at,
    ...(env.text === null ? {} : { text: env.text }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(place === undefined ? {} : { place }),
  }
}

/** Coordinate keys of both spellings (envelope.ts `geoOf`); a new place replaces them all. */
const COORDINATE_KEYS = [
  'lat',
  'lon',
  'alt',
  'hAcc',
  'latitude',
  'longitude',
  'altitude',
  'horizontalAccuracy',
]

const withPlace = (meta: Envelope['meta'], place: Place | null): Envelope['meta'] => {
  const rest = Object.fromEntries(
    Object.entries(meta).filter(([key]) => !COORDINATE_KEYS.includes(key)),
  )
  return place === null ? rest : { ...rest, lat: place.lat, lon: place.lon }
}

/** What the edits of an event change about it. */
export type EventChanges = Pick<EventRevision, 'text' | 'createdAt' | 'place'>

/**
 * What a merged revision changes about an event of this type, or null when it
 * deletes the event. A revision the type does not allow has no effect, and
 * neither does an edit that would leave a trip without a name or take a
 * `location` event's place.
 */
export function changesTo(
  type: CanonicalType,
  revision: EventRevision | undefined,
): EventChanges | null {
  if (!revision) return {}
  if (revision.deleted && canDelete(type)) return null
  const { text, createdAt, place } = revision
  const keepsName = type === 'trip_start' && text?.trim() === ''
  const keepsPlace = place === null && !canClearPlace(type)
  return {
    ...(text !== undefined && canEditText(type) && !keepsName ? { text } : {}),
    ...(createdAt !== undefined && canMove(type) ? { createdAt } : {}),
    ...(place !== undefined && canMove(type) && !keepsPlace ? { place } : {}),
  }
}

/** The event with its merged revision applied (`changesTo`), or null when it was deleted. */
export function reviseEnvelope(env: Envelope, revision: EventRevision | undefined): Envelope | null {
  const changes = changesTo(env.type, revision)
  if (changes === null) return null
  const { place, ...fields } = changes
  return {
    ...env,
    ...fields,
    ...(place === undefined ? {} : { meta: withPlace(env.meta, place) }),
  }
}

interface Stamp {
  at: string
  seq: string
}

const isNewer = (a: Stamp, b: Stamp): boolean => a.at > b.at || (a.at === b.at && a.seq >= b.seq)

/** The fields an edit can carry, each merged on its own. */
const EDIT_FIELDS = ['text', 'createdAt', 'place'] as const
type EditField = (typeof EDIT_FIELDS)[number]

/**
 * Merge the revision records found in a set of envelopes: text, time and place
 * each come from the newest edit that carries them, and a delete is final.
 */
export function collectRevisions(all: Envelope[]): Map<string, EventRevision> {
  const merged = new Map<string, EventRevision>()
  const newest = new Map<string, Partial<Record<EditField, Stamp>>>()
  for (const env of all) {
    const revision = revisionOf(env)
    if (!revision) continue
    const entry = merged.get(revision.targetEventId) ?? { deleted: false }
    if (revision.kind === 'delete') {
      entry.deleted = true
    } else {
      const stamp = { at: revision.at, seq: env.seq ?? '' }
      const stamps = newest.get(revision.targetEventId) ?? {}
      for (const field of EDIT_FIELDS) {
        if (revision[field] === undefined) continue
        const previous = stamps[field]
        if (previous && !isNewer(stamp, previous)) continue
        Object.assign(entry, { [field]: revision[field] })
        stamps[field] = stamp
      }
      newest.set(revision.targetEventId, stamps)
    }
    merged.set(revision.targetEventId, entry)
  }
  return merged
}

/**
 * The eventId of the question a `bot_reply` answers (`meta.replyTo`),
 * lowercased as revisions are keyed. Undefined for every other type.
 */
export const questionOf = (type: CanonicalType, replyTo: unknown): string | undefined =>
  type === 'bot_reply' && typeof replyTo === 'string' ? replyTo.toLowerCase() : undefined

/**
 * The revision to apply to an event, from its own merged revision and that of
 * the question it answers. A `bot_reply` counts as deleted once its question
 * has a delete revision, whether the reply arrived before the delete or after
 * it. Edits of the question leave the reply as it is.
 */
export const withQuestionDelete = (
  own: EventRevision | undefined,
  question: EventRevision | undefined,
): EventRevision | undefined => (question?.deleted === true ? { ...own, deleted: true } : own)

/**
 * The revision to apply to one event, read from merged revisions keyed by
 * lowercased eventId (`collectRevisions`, `RevisionStore.list`). `replyTo` is
 * the `meta.replyTo` of a bot reply.
 */
export function revisionFor(
  revisions: ReadonlyMap<string, EventRevision>,
  event: { eventId: string; type: CanonicalType; replyTo?: unknown },
): EventRevision | undefined {
  const question = questionOf(event.type, event.replyTo)
  return withQuestionDelete(
    revisions.get(event.eventId.toLowerCase()),
    question === undefined ? undefined : revisions.get(question),
  )
}

/**
 * Archived envelopes as a reader should see them: edits applied, deleted
 * events, the replies to deleted questions and revision records gone, and
 * nothing left of a trip that has a `trip_delete`.
 */
export function applyRevisions(all: Envelope[]): Envelope[] {
  const revisions = collectRevisions(all)
  const deletedTrips = deletedTripIds(all)
  return all.flatMap((env) => {
    if (isRevision(env)) return []
    if (env.tripId !== null && deletedTrips.has(env.tripId)) return []
    const revision = revisionFor(revisions, {
      eventId: env.eventId,
      type: env.type,
      replyTo: env.meta.replyTo,
    })
    const revised = reviseEnvelope(env, revision)
    return revised ? [revised] : []
  })
}

/**
 * Merged revisions in the ledger table: pk `REV#<tripId>` (or `REV#UNTRIPPED`),
 * sk = the target's eventId. The produce Lambda writes them before the event
 * reaches Kafka, so a consumer that runs ahead of the graph-writer, and the
 * MCP server while the graph lags, still hide a deleted event. Text, time and
 * place each keep the stamp of the edit that set them. A delete carries what
 * the API knows of its target's capture, and the graph-writer adds `fixT`
 * where that leaves it open. Reads are strongly consistent.
 */
export interface RevisionStore {
  /**
   * Merge one event_edit or event_delete. Repeats and late arrivals are
   * harmless. `capture` is that of the event a delete names; the first value
   * stored is kept.
   */
  record(env: Envelope, capture?: Capture): Promise<void>
  /** Store the `fixT` of a deleted event: null when it came without coordinates. The first value is kept. */
  recordDeletedFix(tripId: string | null, eventId: string, t: number | null): Promise<void>
  get(tripId: string | null, eventId: string): Promise<EventRevision | undefined>
  /** every revision in a trip, or of untripped events when tripId is null */
  list(tripId: string | null): Promise<Map<string, EventRevision>>
}

/** Every row of the store has a pk that starts with this. */
export const REVISION_PK_PREFIX = 'REV#'

/** What follows the prefix in the rows of events outside a trip. */
const UNTRIPPED = 'UNTRIPPED'

const revisionPk = (tripId: string | null): string => `${REVISION_PK_PREFIX}${tripId ?? UNTRIPPED}`

/** Row attributes of each edit field: the value and the stamp of the edit that set it. */
const FIELD_COLUMNS: Record<EditField, { value: string; at: string; seq: string }> = {
  text: { value: 'text', at: 'editedAt', seq: 'editSeq' },
  createdAt: { value: 'newCreatedAt', at: 'timeEditedAt', seq: 'timeEditSeq' },
  place: { value: 'place', at: 'placeEditedAt', seq: 'placeEditSeq' },
}

/** What a delete's row says of its target's capture. */
type CaptureFields = Pick<EventRevision, 'fixT' | 'captureT'>

const captureFields = ({ t, located }: Capture = {}): CaptureFields => {
  if (located === false) return { fixT: null }
  if (t === undefined) return {}
  return located ? { fixT: t } : { captureT: t }
}

const fromItem = (item: Record<string, unknown>): EventRevision => {
  const place = placeOf(item.place)
  return {
    deleted: item.deletedAt !== undefined,
    ...(typeof item.text === 'string' ? { text: item.text } : {}),
    ...(typeof item.newCreatedAt === 'string' ? { createdAt: item.newCreatedAt } : {}),
    ...(place === undefined ? {} : { place }),
    ...(typeof item.fixT === 'number' || item.fixT === null ? { fixT: item.fixT } : {}),
    ...(typeof item.captureT === 'number' ? { captureT: item.captureT } : {}),
  }
}

/** A deleted event, with what its row in the store says of its capture. */
export interface DeletedEvent extends CaptureFields {
  /** lowercased, as the store keys it */
  eventId: string
  /** null for an event outside a trip */
  tripId: string | null
}

/** The attributes `deletedEventOf` reads, for the projection of a scan. */
export const DELETED_EVENT_FIELDS: readonly string[] = ['pk', 'sk', 'deletedAt', 'fixT', 'captureT']

/**
 * The deleted event a scanned ledger row stands for, or undefined for every
 * other row: a scan of the table finds the deletes of all trips at once, where
 * `RevisionStore.list` reads one trip.
 */
export function deletedEventOf(item: Record<string, unknown>): DeletedEvent | undefined {
  const { pk, sk } = item
  if (typeof pk !== 'string' || typeof sk !== 'string' || !pk.startsWith(REVISION_PK_PREFIX)) {
    return undefined
  }
  const { deleted, fixT, captureT } = fromItem(item)
  if (!deleted) return undefined
  const trip = pk.slice(REVISION_PK_PREFIX.length)
  return {
    eventId: sk,
    tripId: trip === UNTRIPPED ? null : trip,
    ...(fixT === undefined ? {} : { fixT }),
    ...(captureT === undefined ? {} : { captureT }),
  }
}

export function createDdbRevisionStore(ddb: DynamoDBDocumentClient, table: string): RevisionStore {
  return {
    async record(env, capture) {
      const revision = revisionOf(env)
      if (!revision) return
      const Key = { pk: revisionPk(env.tripId), sk: revision.targetEventId }
      if (revision.kind === 'delete') {
        const fields = Object.entries({ deletedAt: revision.at, ...captureFields(capture) })
        const sets = fields.map(([name]) => `${name} = if_not_exists(${name}, :${name})`)
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key,
            UpdateExpression: `SET ${sets.join(', ')}`,
            ExpressionAttributeValues: Object.fromEntries(
              fields.map(([name, value]) => [`:${name}`, value]),
            ),
          }),
        )
        return
      }
      for (const field of EDIT_FIELDS) {
        if (revision[field] === undefined) continue
        const columns = FIELD_COLUMNS[field]
        try {
          await ddb.send(
            new UpdateCommand({
              TableName: table,
              Key,
              UpdateExpression: 'SET #value = :value, #at = :at, #seq = :seq',
              ConditionExpression:
                'attribute_not_exists(#at) OR #at < :at OR (#at = :at AND #seq <= :seq)',
              ExpressionAttributeNames: {
                '#value': columns.value,
                '#at': columns.at,
                '#seq': columns.seq,
              },
              ExpressionAttributeValues: {
                ':value': revision[field],
                ':at': revision.at,
                ':seq': env.seq ?? '',
              },
            }),
          )
        } catch (err) {
          // a newer edit of this field is already stored
          if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
        }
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
  const captured = new Map<string, Map<string, CaptureFields>>()
  const keepFirst = (tripId: string | null, eventId: string, fields: CaptureFields): void => {
    const pk = revisionPk(tripId)
    const rows = captured.get(pk) ?? new Map<string, CaptureFields>()
    rows.set(eventId, { ...fields, ...rows.get(eventId) })
    captured.set(pk, rows)
  }
  const inTrip = (tripId: string | null): Map<string, EventRevision> => {
    const pk = revisionPk(tripId)
    const merged = collectRevisions(recorded.get(pk) ?? [])
    for (const [eventId, fields] of captured.get(pk) ?? []) {
      merged.set(eventId, { ...(merged.get(eventId) ?? { deleted: false }), ...fields })
    }
    return merged
  }
  return {
    async record(env, capture) {
      const revision = revisionOf(env)
      if (!revision) return
      const pk = revisionPk(env.tripId)
      recorded.set(pk, [...(recorded.get(pk) ?? []), structuredClone(env)])
      if (revision.kind === 'delete') keepFirst(env.tripId, revision.targetEventId, captureFields(capture))
    },
    async recordDeletedFix(tripId, eventId, t) {
      keepFirst(tripId, eventId.toLowerCase(), { fixT: t })
    },
    async get(tripId, eventId) {
      return inTrip(tripId).get(eventId.toLowerCase())
    },
    async list(tripId) {
      return inTrip(tripId)
    },
  }
}
