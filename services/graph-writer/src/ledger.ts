import { GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { TripState, WriterLedger } from './writer.js'

/** DynamoDB implementation of the writer's ledger port (PRD §5.7). */
export function createDdbWriterLedger(ddb: DynamoDBDocumentClient, table: string): WriterLedger {
  return {
    async getEventStatus(eventId) {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `EV#${eventId}`, sk: 'META' } }),
      )
      return result.Item?.status as string | undefined
    },

    async markGraphed(eventId) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          UpdateExpression: 'SET #st = :graphed',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':graphed': 'graphed' },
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

    async putTripState(state) {
      await ddb.send(
        new PutCommand({
          TableName: table,
          Item: { pk: `TRIP#${state.tripId}`, sk: 'STATE', ...state },
        }),
      )
    },
  }
}

/** In-memory ledger for tests and replay dry-runs. */
export function createMemoryWriterLedger(): WriterLedger & {
  statuses: Map<string, string>
  trips: Map<string, TripState>
} {
  const statuses = new Map<string, string>()
  const trips = new Map<string, TripState>()
  return {
    statuses,
    trips,
    async getEventStatus(eventId) {
      return statuses.get(eventId)
    },
    async markGraphed(eventId) {
      statuses.set(eventId, 'graphed')
    },
    async getTripState(tripId) {
      const state = trips.get(tripId)
      return state ? structuredClone(state) : undefined
    },
    async putTripState(state) {
      trips.set(state.tripId, structuredClone(state))
    },
  }
}
