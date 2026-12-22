import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createDdbTripTombstoneStore, createLogger } from '@wos/shared'
import type { RecomputedTrip, TripState, WriterLedger } from './writer.js'

const log = createLogger('graph-writer')

const RECOMPUTED: readonly (keyof RecomputedTrip)[] = [
  'lastEventId',
  'lastEventT',
  'lastEventSeq',
  'lastGeoEventId',
  'lastGeoEventT',
  'lastGeoEventSeq',
  'lastGeoLat',
  'lastGeoLon',
  'firstEventId',
  'firstEventT',
  'firstEventSeq',
  'summary',
]

/**
 * DynamoDB implementation of the writer's ledger port (PRD §5.7).
 *
 * Field ownership on `EV#` items: the produce pipeline owns `status`
 * (received/produced), the archiver owns `archivedAt`, and this writer owns
 * `graphedAt` — three independent consumers that must never clobber each
 * other's idempotency markers.
 *
 * Trip counts live as flat `count_<Label>` attributes updated with atomic
 * ADDs, so derived-topic stays can't race the events-topic pointer writes.
 */
export function createDdbWriterLedger(ddb: DynamoDBDocumentClient, table: string): WriterLedger {
  const tombstones = createDdbTripTombstoneStore(ddb, table)
  return {
    async hasGraphed(eventId) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `EV#${eventId}`, sk: 'META' } }),
      )
      return result.Item?.graphedAt !== undefined
    },

    async markGraphed(eventId) {
      // Conditioned on the row still existing: an unconditioned update would
      // re-create a deleted row as a partial "zombie" (e.g. the smoke test
      // deletes its fixture row the moment graphedAt appears, and a duplicate
      // delivery re-graphs it), so late stamps of deleted rows are dropped.
      // Replay-safe: --reset's REMOVE re-creates missing rows, and re-graphing
      // a row-less event is a MERGE no-op (see test/ledger.test.ts).
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `EV#${eventId}`, sk: 'META' },
            UpdateExpression: 'SET graphedAt = :at',
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeValues: { ':at': new Date().toISOString() },
          }),
        )
      } catch (err) {
        if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
        log.info('ledger row already deleted; dropped graphed stamp', { eventId })
      }
    },

    async captureOf(eventId) {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          ConsistentRead: true,
        }),
      )
      const t = typeof Item?.createdAt === 'string' ? Date.parse(Item.createdAt) : Number.NaN
      return {
        ...(Number.isNaN(t) ? {} : { t }),
        ...(typeof Item?.located === 'boolean' ? { located: Item.located } : {}),
      }
    },

    async recordLocated(eventId, located) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `EV#${eventId}`, sk: 'META' },
            UpdateExpression: 'SET located = :located',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(located)',
            ExpressionAttributeValues: { ':located': located },
          }),
        )
      } catch (err) {
        if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
      }
    },

    async getTripState(tripId) {
      const result = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          ConsistentRead: true,
        }),
      )
      if (!result.Item) return undefined
      const { pk: _pk, sk: _sk, ...state } = result.Item
      return state as TripState
    },

    recordTripDeleted: (tripId, at) => tombstones.record(tripId, at),

    async updateTripState(changes) {
      const { tripId, ...fields } = changes
      const names: Record<string, string> = {}
      const values: Record<string, unknown> = {}
      const sets: string[] = []
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue
        names[`#${key}`] = key
        values[`:${key}`] = value
        sets.push(`#${key} = :${key}`)
      }
      if (sets.length === 0) return
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: `SET tripId = :tripId, ${sets.join(', ')}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ...values, ':tripId': tripId },
        }),
      )
    },

    async replaceRecomputed(tripId, recomputed) {
      const present = RECOMPUTED.filter((key) => recomputed[key] !== undefined)
      const absent = RECOMPUTED.filter((key) => recomputed[key] === undefined)
      const expression = [
        present.length > 0 ? `SET ${present.map((key) => `${key} = :${key}`).join(', ')}` : '',
        absent.length > 0 ? `REMOVE ${absent.join(', ')}` : '',
      ]
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: expression.filter(Boolean).join(' '),
          ...(present.length > 0
            ? {
                ExpressionAttributeValues: Object.fromEntries(
                  present.map((key) => [`:${key}`, recomputed[key]]),
                ),
              }
            : {}),
        }),
      )
    },

    async incrementTripCount(tripId, label, by = 1) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: 'ADD #count :by',
          ExpressionAttributeNames: { '#count': `count_${label}` },
          ExpressionAttributeValues: { ':by': by },
        }),
      )
    },
  }
}

/**
 * In-memory ledger for tests and replay dry-runs. `received` stands in for the
 * API's `EV#` rows; one without `located` is a row from before the API wrote it.
 */
export function createMemoryWriterLedger(): WriterLedger & {
  graphed: Set<string>
  trips: Map<string, TripState>
  counts: Map<string, number>
  received: Map<string, { createdAt: string; located?: boolean }>
} {
  const graphed = new Set<string>()
  const trips = new Map<string, TripState>()
  const counts = new Map<string, number>()
  const received = new Map<string, { createdAt: string; located?: boolean }>()
  return {
    graphed,
    trips,
    counts,
    received,
    async hasGraphed(eventId) {
      return graphed.has(eventId)
    },
    async markGraphed(eventId) {
      graphed.add(eventId)
    },
    async captureOf(eventId) {
      const row = received.get(eventId)
      if (!row) return {}
      return { t: Date.parse(row.createdAt), ...(row.located === undefined ? {} : { located: row.located }) }
    },
    async recordLocated(eventId, located) {
      const row = received.get(eventId)
      if (row && row.located === undefined) received.set(eventId, { ...row, located })
    },
    async getTripState(tripId) {
      const state = trips.get(tripId)
      return state ? structuredClone(state) : undefined
    },
    async recordTripDeleted(tripId, at) {
      const state = trips.get(tripId) ?? { tripId }
      trips.set(tripId, { ...state, deletedAt: state.deletedAt ?? new Date(at).toISOString() })
    },
    async updateTripState(changes) {
      const existing = trips.get(changes.tripId) ?? { tripId: changes.tripId }
      for (const [key, value] of Object.entries(changes)) {
        if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value
      }
      trips.set(changes.tripId, structuredClone(existing))
    },
    async replaceRecomputed(tripId, recomputed) {
      const state = { ...(trips.get(tripId) ?? { tripId }) }
      for (const key of RECOMPUTED) delete state[key]
      const present = JSON.parse(JSON.stringify(recomputed)) as RecomputedTrip
      trips.set(tripId, { ...state, ...present })
    },
    async incrementTripCount(tripId, label, by = 1) {
      const key = `${tripId}/${label}`
      counts.set(key, (counts.get(key) ?? 0) + by)
    },
  }
}
