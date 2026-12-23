import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type { LiveStatsRecord } from './stats.js'

/**
 * Publish marker (PRD §9.3, §9.7): what the live-publisher remembers about
 * one page between invocations. A trip's marker is the ledger row
 * `TRIP#<tripId>/PUBLISH`, beside the trip's `STATE` row; the homepage map's
 * is `ATLAS/PUBLISH`.
 */
export interface PublishMarker extends PublishedState, Partial<PendingMark> {
  /** Raised by every write to the row. A row written before `rev` existed has none. */
  rev?: number
}

/** The part of a marker that says its page is behind. */
export interface PendingMark {
  /**
   * When the page fell behind: the first batch the debounce skipped, or the
   * start of a rebuild whose marker write was lost, or that read the archive
   * because the graph did not answer.
   */
  pendingSince: string
  /** Earliest time of the next scheduled rebuild attempt. */
  retryAt?: string
  /**
   * The page was built from the archive because the graph did not answer. The
   * next scheduled rebuild compares the two, because a graph that answers
   * again can lack events of the outage.
   */
  fromArchive?: boolean
}

/** The part of a marker that a finished rebuild writes. */
export interface PublishedState {
  lastPublishedAt?: string
  headEventId?: string
  stats?: LiveStatsRecord
  /**
   * The trip's end, from its trip_end or from the page of a rebuild. It keeps
   * later pages archived while the graph lacks the trip_end.
   */
  endedAt?: string
}

/** Names one marker row: a trip's, or the homepage map's. */
export type MarkerKey = { tripId: string } | { atlas: true }

export const ATLAS_MARKER: MarkerKey = { atlas: true }

/**
 * Partition key of the homepage marker. It lies outside `TRIP#<id>`, so no
 * trip id can address it.
 */
export const ATLAS_MARKER_PK = 'ATLAS'

/**
 * A pending row carries `gsi1pk = PUBLISH#PENDING` and `gsi1sk = <its pk>`,
 * which lists it in the ledger's `gsi1` index. Event rows use the same index
 * under `gsi1pk = TRIP#<tripId>`.
 */
export const PENDING_INDEX = 'gsi1'
export const PENDING_INDEX_PK = 'PUBLISH#PENDING'

/**
 * Every write raises `rev`. `claimFlush` and `putIfUnchanged` write only while
 * `rev` is the value their caller read, so a rebuild learns when a skipped
 * batch or another rebuild of the same page wrote the row while it ran.
 */
export interface MarkerStore {
  /** A consistent read. */
  get(key: MarkerKey): Promise<PublishMarker | undefined>
  /** Keeps the statistics record with the newest `windowEnd`. */
  mergeStats(tripId: string, stats: LiveStatsRecord): Promise<void>
  /**
   * Records that the page is behind: sets `pendingSince` unless it is set,
   * and lists the row for `listPending`. `endedAt` and `fromArchive` keep what
   * a rebuild found whose marker write was lost. `releaseClaim` removes
   * `retryAt`, so that the next tick can rebuild the page. Callers use it once
   * the rebuild that took the claim is over.
   */
  markPending(
    key: MarkerKey,
    at: string,
    extra?: { endedAt?: string; fromArchive?: boolean; releaseClaim?: boolean },
  ): Promise<void>
  /**
   * Sets `retryAt` on a pending row, which reserves it until then for one
   * scheduled rebuild. Returns the new `rev`, or `false` when the row changed
   * since it was read.
   */
  claimFlush(key: MarkerKey, retryAt: string, readRev: number): Promise<number | false>
  /**
   * Replaces the row with `state`. That clears `pendingSince`, `retryAt` and
   * the index keys, unless `pending` is given for a page that was rebuilt and
   * is still behind. Returns `false`, and writes nothing, when the row changed
   * since it was read.
   */
  putIfUnchanged(
    key: MarkerKey,
    state: PublishedState,
    readRev: number,
    pending?: PendingMark,
  ): Promise<boolean>
  /** Rows marked pending, from the index. It can trail the table by a moment. */
  listPending(): Promise<MarkerKey[]>
}

const pkOf = (key: MarkerKey): string =>
  'tripId' in key ? `TRIP#${key.tripId}` : ATLAS_MARKER_PK

const keyOf = (pk: unknown): MarkerKey | undefined => {
  if (pk === ATLAS_MARKER_PK) return ATLAS_MARKER
  if (typeof pk === 'string' && pk.startsWith('TRIP#')) return { tripId: pk.slice('TRIP#'.length) }
  return undefined
}

const publishedState = (state: PublishedState): PublishedState => ({
  ...(state.lastPublishedAt !== undefined ? { lastPublishedAt: state.lastPublishedAt } : {}),
  ...(state.headEventId !== undefined ? { headEventId: state.headEventId } : {}),
  ...(state.stats !== undefined ? { stats: state.stats } : {}),
  ...(state.endedAt !== undefined ? { endedAt: state.endedAt } : {}),
})

/** What a row carries while its page is pending: the mark, and the index keys that list it. */
const pendingFields = (pk: string, { pendingSince, retryAt, fromArchive }: PendingMark) => ({
  pendingSince,
  ...(retryAt !== undefined ? { retryAt } : {}),
  ...(fromArchive ? { fromArchive } : {}),
  gsi1pk: PENDING_INDEX_PK,
  gsi1sk: pk,
})

const conditionFailed = (err: unknown): boolean =>
  err instanceof Error && err.name === 'ConditionalCheckFailedException'

/** The condition "`rev` is still what the caller read". */
const unchangedSince = (
  readRev: number,
): { ConditionExpression: string; values: Record<string, unknown> } =>
  readRev === 0
    ? { ConditionExpression: 'attribute_not_exists(rev)', values: {} }
    : { ConditionExpression: 'rev = :readRev', values: { ':readRev': readRev } }

export function createDdbMarkerStore(
  ddb: DynamoDBDocumentClient,
  table: string,
): MarkerStore {
  const rowKey = (key: MarkerKey) => ({ pk: pkOf(key), sk: 'PUBLISH' })
  return {
    async get(key) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: rowKey(key), ConsistentRead: true }),
      )
      if (!result.Item) return undefined
      const { pk: _pk, sk: _sk, gsi1pk: _gsi1pk, gsi1sk: _gsi1sk, ...marker } = result.Item
      return marker as PublishMarker
    },

    async mergeStats(tripId, stats) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: rowKey({ tripId }),
            UpdateExpression: 'SET stats = :stats ADD rev :one',
            ConditionExpression:
              'attribute_not_exists(stats) OR stats.windowEnd < :windowEnd',
            ExpressionAttributeValues: {
              ':stats': stats,
              ':windowEnd': stats.windowEnd,
              ':one': 1,
            },
          }),
        )
      } catch (err) {
        if (conditionFailed(err)) return // a newer window is already stored
        throw err
      }
    },

    async markPending(key, at, { endedAt, fromArchive, releaseClaim } = {}) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: rowKey(key),
          UpdateExpression:
            'SET pendingSince = if_not_exists(pendingSince, :at), gsi1pk = :pending, gsi1sk = :pk' +
            (endedAt !== undefined ? ', endedAt = :endedAt' : '') +
            (fromArchive ? ', fromArchive = :fromArchive' : '') +
            (releaseClaim ? ' REMOVE retryAt' : '') +
            ' ADD rev :one',
          ExpressionAttributeValues: {
            ':at': at,
            ':pending': PENDING_INDEX_PK,
            ':pk': pkOf(key),
            ':one': 1,
            ...(endedAt !== undefined ? { ':endedAt': endedAt } : {}),
            ...(fromArchive ? { ':fromArchive': true } : {}),
          },
        }),
      )
    },

    async claimFlush(key, retryAt, readRev) {
      const { ConditionExpression, values } = unchangedSince(readRev)
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: rowKey(key),
            UpdateExpression: 'SET retryAt = :retryAt ADD rev :one',
            ConditionExpression,
            ExpressionAttributeValues: { ':retryAt': retryAt, ':one': 1, ...values },
          }),
        )
        return readRev + 1
      } catch (err) {
        if (conditionFailed(err)) return false
        throw err
      }
    },

    async putIfUnchanged(key, state, readRev, pending) {
      const { ConditionExpression, values } = unchangedSince(readRev)
      try {
        await ddb.send(
          new PutCommand({
            TableName: table,
            Item: {
              ...rowKey(key),
              ...publishedState(state),
              ...(pending ? pendingFields(pkOf(key), pending) : {}),
              rev: readRev + 1,
            },
            ConditionExpression,
            ...(readRev === 0 ? {} : { ExpressionAttributeValues: values }),
          }),
        )
        return true
      } catch (err) {
        if (conditionFailed(err)) return false
        throw err
      }
    },

    async listPending() {
      const keys: MarkerKey[] = []
      let startKey: Record<string, unknown> | undefined
      do {
        const page = await ddb.send(
          new QueryCommand({
            TableName: table,
            IndexName: PENDING_INDEX,
            KeyConditionExpression: 'gsi1pk = :pending',
            ExpressionAttributeValues: { ':pending': PENDING_INDEX_PK },
            ProjectionExpression: 'pk',
            ...(startKey ? { ExclusiveStartKey: startKey } : {}),
          }),
        )
        for (const item of page.Items ?? []) {
          const key = keyOf(item.pk)
          if (key) keys.push(key)
        }
        startKey = page.LastEvaluatedKey
      } while (startKey)
      return keys
    },
  }
}

/** A `PUBLISH` row as stored: the marker plus its index keys while pending. */
type MarkerRow = PublishMarker & { gsi1pk?: string; gsi1sk?: string }

/**
 * The same rules in memory, for tests. `rows` is keyed by partition key
 * (`TRIP#<tripId>` or `ATLAS`).
 */
export function createMemoryMarkerStore(): MarkerStore & { rows: Map<string, MarkerRow> } {
  const rows = new Map<string, MarkerRow>()
  const revOf = (pk: string): number => rows.get(pk)?.rev ?? 0
  return {
    rows,
    async get(key) {
      const row = rows.get(pkOf(key))
      if (!row) return undefined
      const { gsi1pk: _gsi1pk, gsi1sk: _gsi1sk, ...marker } = row
      return structuredClone(marker)
    },
    async mergeStats(tripId, stats) {
      const pk = pkOf({ tripId })
      const row = rows.get(pk) ?? {}
      if (row.stats === undefined || row.stats.windowEnd < stats.windowEnd) {
        rows.set(pk, { ...row, stats: structuredClone(stats), rev: revOf(pk) + 1 })
      }
    },
    async markPending(key, at, { endedAt, fromArchive, releaseClaim } = {}) {
      const pk = pkOf(key)
      const { retryAt, ...row } = rows.get(pk) ?? {}
      rows.set(pk, {
        ...row,
        ...(retryAt !== undefined && !releaseClaim ? { retryAt } : {}),
        pendingSince: row.pendingSince ?? at,
        gsi1pk: PENDING_INDEX_PK,
        gsi1sk: pk,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(fromArchive ? { fromArchive } : {}),
        rev: revOf(pk) + 1,
      })
    },
    async claimFlush(key, retryAt, readRev) {
      const pk = pkOf(key)
      if (revOf(pk) !== readRev) return false
      rows.set(pk, { ...rows.get(pk), retryAt, rev: readRev + 1 })
      return readRev + 1
    },
    async putIfUnchanged(key, state, readRev, pending) {
      const pk = pkOf(key)
      if (revOf(pk) !== readRev) return false
      rows.set(pk, {
        ...structuredClone(publishedState(state)),
        ...(pending ? pendingFields(pk, pending) : {}),
        rev: readRev + 1,
      })
      return true
    },
    async listPending() {
      return [...rows]
        .filter(([, row]) => row.gsi1pk === PENDING_INDEX_PK)
        .map(([pk]) => pk)
        .sort()
        .flatMap((pk) => keyOf(pk) ?? [])
    },
  }
}
