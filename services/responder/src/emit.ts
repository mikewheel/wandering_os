import {
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import { isSeq, type Envelope, type JsonValue } from '@wos/shared'
import type { AskedGap } from './gaps.js'

/** Inbox items expire after 30 days (PRD §5.6). */
export const INBOX_TTL_DAYS = 30

export interface EmitConfig {
  produceUrl: string
  ownerToken: string
  inboxTable: string
}

/**
 * Emit a reply (PRD §8.1 step 5): the canonical bot_reply goes **through
 * POST /v1/produce** — events are the only write path (tenet 2) — and then an
 * inbox item is written for the phone's GET /v1/consume. The reply eventId is
 * deterministic (see respond.ts), so a crash between the two steps converges
 * on retry: produce answers duplicate:true and the inbox put runs again.
 *
 * The inbox sort key is the reply's ledger receipt seq echoed by produce —
 * stable across ESM redeliveries, so the retried put OVERWRITES the same row
 * instead of duplicating the reply in the phone's Inbox, while staying a ULID
 * so consume's `sk > cursor` paging keeps working.
 */
export function createReplyEmitter(
  ddb: DynamoDBDocumentClient,
  config: EmitConfig,
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): (reply: Envelope) => Promise<void> {
  return async (reply) => {
    const form = new FormData()
    form.append('event', JSON.stringify(reply))
    const response = await fetchFn(config.produceUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.ownerToken}` },
      body: form,
    })
    if (!response.ok) {
      throw new Error(`produce rejected bot_reply: ${response.status} ${await response.text()}`)
    }
    const receipt = (await response.json().catch(() => ({}))) as { seq?: unknown }
    if (typeof receipt.seq !== 'string' || !isSeq(receipt.seq)) {
      // Never fall back to a fresh ULID: an unkeyed row would resurrect the
      // double-inbox bug. Throw → ESM retry (produce converges on duplicate).
      throw new Error('produce response carries no receipt seq — cannot key the inbox row')
    }

    const at = now()
    await ddb.send(
      new PutCommand({
        TableName: config.inboxTable,
        Item: {
          pk: 'INBOX',
          sk: receipt.seq,
          envelope: reply,
          ttl: Math.floor(at.getTime() / 1000) + INBOX_TTL_DAYS * 86_400,
        },
      }),
    )
  }
}

interface InboxItem {
  envelope?: {
    type?: string
    tripId?: string | null
    meta?: Record<string, JsonValue>
  }
}

/**
 * Gaps already asked about, recovered from this responder's own inbox writes
 * (meta.gapStart/gapEnd ride on every interview reply). Complements the
 * Reply-node graph query in trip.ts (covers replies not yet graphed);
 * respond.ts unions the two.
 */
export function createInboxAskedGaps(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<AskedGap[]> {
  return async (tripId) => {
    const asked: AskedGap[] = []
    let cursor: Record<string, unknown> | undefined
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': 'INBOX' },
          ExclusiveStartKey: cursor,
        }),
      )
      for (const item of (page.Items ?? []) as InboxItem[]) {
        const envelope = item.envelope
        if (
          envelope?.type === 'bot_reply' &&
          envelope.tripId === tripId &&
          typeof envelope.meta?.gapStart === 'string' &&
          typeof envelope.meta.gapEnd === 'string'
        ) {
          asked.push({ gapStart: envelope.meta.gapStart, gapEnd: envelope.meta.gapEnd })
        }
      }
      cursor = page.LastEvaluatedKey
    } while (cursor)
    return asked
  }
}
