import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type { Envelope } from '@wos/shared'

/**
 * DynamoDB single-table ledger (PRD §5.7):
 * - `EV#<eventId>` / `META` — idempotency + status (`received → archived/graphed → failed`)
 * - `TRIP#<tripId>` / `STATE` — trip window + writer chain pointers
 * - `ACTIVE` / `TRIP` — the active-trip pointer for legacy stamping
 * GSI1 (gsi1pk = TRIP#…, gsi1sk = seq) orders a trip's events by receipt.
 */
export type PutOutcome =
  | { kind: 'created' }
  /**
   * the event was ledgered AND produced before — a true duplicate POST. The
   * ORIGINAL seq/receivedAt come back so the 202 echoes stable receipt
   * identifiers (the responder keys its inbox rows on seq)
   */
  | { kind: 'duplicate-produced'; seq?: string; receivedAt?: string }
  /**
   * the event was ledgered but never confirmed on the bus (a crash between the
   * conditional put and the Kafka send) — the retry must re-produce it, with
   * the ORIGINAL seq/receivedAt so replays stay byte-consistent
   */
  | { kind: 'duplicate-unproduced'; seq?: string; receivedAt?: string }

export interface Ledger {
  /** Conditional put (PRD §5.4 step 4) with produce-repair semantics. */
  putEventIfAbsent(env: Envelope, extra?: { s3Key?: string }): Promise<PutOutcome>
  /** Confirm the envelope reached the bus — the send/ledger pair is repaired on retry. */
  markProduced(eventId: string): Promise<void>
  getActiveTripId(): Promise<string | null>
  applyTripLifecycle(env: Envelope): Promise<void>
}

export function createLedger(ddb: DynamoDBDocumentClient, table: string): Ledger {
  return {
    async putEventIfAbsent(env, extra) {
      try {
        await ddb.send(
          new PutCommand({
            TableName: table,
            Item: {
              pk: `EV#${env.eventId}`,
              sk: 'META',
              eventId: env.eventId,
              status: 'received',
              type: env.type,
              tripId: env.tripId,
              createdAt: env.createdAt,
              receivedAt: env.receivedAt,
              seq: env.seq,
              ...(extra?.s3Key ? { s3Key: extra.s3Key } : {}),
              gsi1pk: `TRIP#${env.tripId ?? 'UNTRIPPED'}`,
              gsi1sk: env.seq,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        )
        return { kind: 'created' }
      } catch (err) {
        if (err instanceof Error && err.name === 'ConditionalCheckFailedException') {
          const existing = await ddb.send(
            new GetCommand({ TableName: table, Key: { pk: `EV#${env.eventId}`, sk: 'META' } }),
          )
          const receipt = {
            seq: existing.Item?.seq as string | undefined,
            receivedAt: existing.Item?.receivedAt as string | undefined,
          }
          if (existing.Item?.status === 'produced') return { kind: 'duplicate-produced', ...receipt }
          return { kind: 'duplicate-unproduced', ...receipt }
        }
        throw err
      }
    },

    async markProduced(eventId) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          UpdateExpression: 'SET #st = :produced',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':produced': 'produced' },
        }),
      )
    },

    async getActiveTripId() {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: 'ACTIVE', sk: 'TRIP' } }),
      )
      const tripId = result.Item?.tripId
      return typeof tripId === 'string' ? tripId : null
    },

    async applyTripLifecycle(env) {
      if (!env.tripId) return
      if (env.type === 'trip_start') {
        await ddb.send(
          new PutCommand({
            TableName: table,
            Item: {
              pk: `TRIP#${env.tripId}`,
              sk: 'STATE',
              tripId: env.tripId,
              name: env.text ?? env.tripId,
              startedAt: env.createdAt,
              tz: env.tzOffsetMin,
              status: 'live',
            },
          }),
        )
        await ddb.send(
          new PutCommand({
            TableName: table,
            Item: { pk: 'ACTIVE', sk: 'TRIP', tripId: env.tripId, since: env.createdAt },
          }),
        )
      } else if (env.type === 'trip_end') {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `TRIP#${env.tripId}`, sk: 'STATE' },
            UpdateExpression: 'SET #st = :archived, endedAt = :endedAt',
            ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ':archived': 'archived', ':endedAt': env.createdAt },
          }),
        )
        const active = await ddb.send(
          new GetCommand({ TableName: table, Key: { pk: 'ACTIVE', sk: 'TRIP' } }),
        )
        if (active.Item?.tripId === env.tripId) {
          await ddb.send(new DeleteCommand({ TableName: table, Key: { pk: 'ACTIVE', sk: 'TRIP' } }))
        }
      } else if (env.type === 'trip_summary') {
        await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `TRIP#${env.tripId}`, sk: 'STATE' },
            UpdateExpression: 'SET summary = :summary',
            ExpressionAttributeValues: { ':summary': env.text ?? '' },
          }),
        )
      }
    },
  }
}
