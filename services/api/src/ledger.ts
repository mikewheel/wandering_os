import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import {
  createDdbTripTombstoneStore,
  geoOf,
  holdsPage,
  isImported,
  type CanonicalType,
  type Envelope,
} from '@wos/shared'

/**
 * DynamoDB single-table ledger (PRD §5.7):
 * - `EV#<eventId>` / `META` — idempotency + status (`received → archived/graphed → failed`),
 *   and the capture time and whether the event came with coordinates
 * - `TRIP#<tripId>` / `STATE` — trip window + writer chain pointers, and the
 *   tombstone `deletedAt` of a deleted trip (shared `createDdbTripTombstoneStore`)
 * - `ACTIVE` / `TRIP` — the active-trip pointer for legacy stamping
 * - `REV#<tripId>` / `<eventId>` — edits and deletes (shared `createDdbRevisionStore`)
 * GSI1 (gsi1pk = TRIP#…, gsi1sk = seq) orders a trip's events by receipt.
 */
export type PutOutcome =
  | { kind: 'created' }
  /**
   * the event was ledgered AND produced before — a true duplicate POST. The
   * ORIGINAL seq/receivedAt come back so the 202 echoes stable receipt
   * identifiers (the responder keys its inbox rows on seq)
   */
  | ({ kind: 'duplicate-produced' } & Receipt)
  /**
   * the event was ledgered but never confirmed on the bus (a crash between the
   * conditional put and the Kafka send) — the retry must re-produce it, with
   * the ORIGINAL seq/receivedAt so replays stay byte-consistent
   */
  | ({ kind: 'duplicate-unproduced' } & Receipt)

/** What the first attempt wrote into the event's row. */
interface Receipt {
  seq?: string
  receivedAt?: string
  tripId?: string | null
}

export interface Ledger {
  /** Conditional put (PRD §5.4 step 4) with produce-repair semantics. */
  putEventIfAbsent(env: Envelope, extra?: { s3Key?: string }): Promise<PutOutcome>
  /** Confirm the envelope reached the bus — the send/ledger pair is repaired on retry. */
  markProduced(eventId: string): Promise<void>
  getActiveTripId(): Promise<string | null>
  /** What the ledger knows of a received event; undefined when it never arrived. */
  getReceived(eventId: string): Promise<ReceivedEvent | undefined>
  /** A trip's start and end as its row holds them; undefined when there is no row. */
  getTripWindow(tripId: string): Promise<TripWindow | undefined>
  /**
   * Trip rows for trip_start, trip_end, trip_summary and trip_delete. Runs
   * again on every retry, so repeats must leave whatever happened since in
   * place.
   */
  applyTripLifecycle(env: Envelope): Promise<void>
  /** A new trip name or summary, from an edit of the event that set it. */
  setTripText(tripId: string, field: 'name' | 'summary', text: string): Promise<void>
}

export interface ReceivedEvent {
  type: CanonicalType
  tripId: string | null
  /** ISO-8601, as captured */
  createdAt?: string
  /** Whether it came with coordinates. Absent on a row from before the API recorded it. */
  located?: boolean
}

/** ISO-8601 times from the trip's trip_start and trip_end. */
export interface TripWindow {
  startedAt?: string
  endedAt?: string
}

export function createLedger(ddb: DynamoDBDocumentClient, table: string): Ledger {
  const tombstones = createDdbTripTombstoneStore(ddb, table)

  /** Remove the active-trip pointer when it names this trip. */
  const clearActiveTrip = async (tripId: string): Promise<void> => {
    try {
      await ddb.send(
        new DeleteCommand({
          TableName: table,
          Key: { pk: 'ACTIVE', sk: 'TRIP' },
          ConditionExpression: 'tripId = :tripId',
          ExpressionAttributeValues: { ':tripId': tripId },
        }),
      )
    } catch (err) {
      if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
    }
  }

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
              // with createdAt, the event as captured, which edits leave alone
              located: geoOf(env) !== null,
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
            new GetCommand({
              TableName: table,
              Key: { pk: `EV#${env.eventId}`, sk: 'META' },
              // an overlapping request may have written the row a moment ago
              ConsistentRead: true,
            }),
          )
          const { seq, receivedAt, tripId } = (existing.Item ?? {}) as Receipt
          const receipt: Receipt = { seq, receivedAt, tripId }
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

    async getReceived(eventId) {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `EV#${eventId}`, sk: 'META' },
          ConsistentRead: true,
        }),
      )
      return Item && {
        type: Item.type as CanonicalType,
        tripId: Item.tripId ?? null,
        createdAt: Item.createdAt,
        located: Item.located,
      }
    },

    async getTripWindow(tripId) {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          ConsistentRead: true,
        }),
      )
      if (!Item) return undefined
      return {
        ...(typeof Item.startedAt === 'string' ? { startedAt: Item.startedAt } : {}),
        ...(typeof Item.endedAt === 'string' ? { endedAt: Item.endedAt } : {}),
      }
    },

    async applyTripLifecycle(env) {
      if (!env.tripId) return
      if (env.type === 'trip_start') {
        // if_not_exists on every field: a retry must not undo a rename, an
        // early trip_end, or the hidden flag and graph positions stored here.
        // The hold (PRD §9.3) is stored before the event reaches Kafka, so
        // the live-publisher reads it when trip_start arrives.
        const held = holdsPage(env)
        const { Attributes } = await ddb.send(
          new UpdateCommand({
            TableName: table,
            Key: { pk: `TRIP#${env.tripId}`, sk: 'STATE' },
            UpdateExpression:
              'SET tripId = :tripId, #name = if_not_exists(#name, :name), ' +
              'startedAt = if_not_exists(startedAt, :startedAt), tz = if_not_exists(tz, :tz), ' +
              '#st = if_not_exists(#st, :status)' +
              (held ? ', publishWhileLive = if_not_exists(publishWhileLive, :off)' : ''),
            ExpressionAttributeNames: { '#name': 'name', '#st': 'status' },
            ExpressionAttributeValues: {
              ':tripId': env.tripId,
              ':name': env.text ?? env.tripId,
              ':startedAt': env.createdAt,
              ':tz': env.tzOffsetMin,
              ':status': isImported(env) ? 'archived' : 'live',
              ...(held ? { ':off': false } : {}),
            },
            ReturnValues: 'ALL_NEW',
          }),
        )
        // a deleted trip never becomes the active one again
        if (isImported(env) || Attributes?.endedAt !== undefined || Attributes?.deletedAt !== undefined) {
          return
        }
        try {
          await ddb.send(
            new PutCommand({
              TableName: table,
              Item: {
                pk: 'ACTIVE',
                sk: 'TRIP',
                tripId: env.tripId,
                since: new Date(env.createdAt).toISOString(),
              },
              // an older trip_start that arrives late leaves the current trip active
              ConditionExpression: 'attribute_not_exists(pk) OR since <= :since',
              ExpressionAttributeValues: { ':since': new Date(env.createdAt).toISOString() },
            }),
          )
        } catch (err) {
          if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err
          return
        }
        // A trip_delete handled between the two writes found no pointer to clear.
        if (await tombstones.isDeleted(env.tripId)) await clearActiveTrip(env.tripId)
      } else if (env.type === 'trip_delete') {
        // The tombstone hides the trip from every reader before the event reaches Kafka.
        await tombstones.record(env.tripId, env.createdAt)
        await clearActiveTrip(env.tripId)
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
        await this.setTripText(env.tripId, 'summary', env.text ?? '')
      }
    },

    async setTripText(tripId, field, text) {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          UpdateExpression: 'SET #field = :text',
          ExpressionAttributeNames: { '#field': field },
          ExpressionAttributeValues: { ':text': text },
        }),
      )
    },
  }
}
