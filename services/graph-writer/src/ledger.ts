import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { TripState, WriterLedger } from './writer.js'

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
  return {
    async hasGraphed(eventId) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `EV#${eventId}`, sk: 'META' } }),
      )
      return result.Item?.graphedAt !== undefined
    },

    async markGraphed(eventId) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          UpdateExpression: 'SET graphedAt = :at',
          ExpressionAttributeValues: { ':at': new Date().toISOString() },
        }),
      )
    },

    async getTripState(tripId) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `TRIP#${tripId}`, sk: 'STATE' } }),
      )
      if (!result.Item) return undefined
      const { pk: _pk, sk: _sk, ...state } = result.Item
      return state as TripState
    },

    async updateTripState(state) {
      const { tripId, ...fields } = state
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

    async incrementTripCount(tripId, label) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: 'ADD #count :one',
          ExpressionAttributeNames: { '#count': `count_${label}` },
          ExpressionAttributeValues: { ':one': 1 },
        }),
      )
    },
  }
}

/** In-memory ledger for tests and replay dry-runs. */
export function createMemoryWriterLedger(): WriterLedger & {
  graphed: Set<string>
  trips: Map<string, TripState>
  counts: Map<string, number>
} {
  const graphed = new Set<string>()
  const trips = new Map<string, TripState>()
  const counts = new Map<string, number>()
  return {
    graphed,
    trips,
    counts,
    async hasGraphed(eventId) {
      return graphed.has(eventId)
    },
    async markGraphed(eventId) {
      graphed.add(eventId)
    },
    async getTripState(tripId) {
      const state = trips.get(tripId)
      return state ? structuredClone(state) : undefined
    },
    async updateTripState(state) {
      const existing = trips.get(state.tripId) ?? { tripId: state.tripId }
      for (const [key, value] of Object.entries(state)) {
        if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value
      }
      trips.set(state.tripId, structuredClone(existing))
    },
    async incrementTripCount(tripId, label) {
      const key = `${tripId}/${label}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    },
  }
}
