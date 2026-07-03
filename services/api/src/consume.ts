import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'
import {
  bearerFrom,
  createLogger,
  isSeq,
  verifyToken,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { error, json, type ApiResult } from './http.js'

const log = createLogger('consume')

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 50

export interface ConsumeDeps {
  ddb: DynamoDBDocumentClient
  loadTokens: () => Promise<TokenEntry[]>
  env: { inboxTable: string }
}

/** GET /v1/consume?cursor=<ulid>&limit=50 → {items, nextCursor} (PRD §5.6). Owner only. */
export function createConsumeHandler(deps: ConsumeDeps) {
  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(
        bearerFrom(event.headers ?? {}, event.queryStringParameters),
        await deps.loadTokens(),
      )
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'the inbox is owner-only')

      const cursor = event.queryStringParameters?.cursor
      if (cursor !== undefined && !isSeq(cursor)) {
        return error(400, 'cursor must be a ULID from a previous response')
      }
      const rawLimit = Number(event.queryStringParameters?.limit ?? DEFAULT_LIMIT)
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_LIMIT)
        : DEFAULT_LIMIT

      const result = await deps.ddb.send(
        new QueryCommand({
          TableName: deps.env.inboxTable,
          KeyConditionExpression: cursor ? 'pk = :pk AND sk > :cursor' : 'pk = :pk',
          ExpressionAttributeValues: cursor ? { ':pk': 'INBOX', ':cursor': cursor } : { ':pk': 'INBOX' },
          Limit: limit,
          ScanIndexForward: true,
        }),
      )
      const items = (result.Items ?? []).map((item) => item.envelope)
      const last = result.Items?.at(-1)?.sk as string | undefined
      return json(200, { items, nextCursor: last ?? cursor ?? null })
    } catch (err) {
      log.error('consume failed', { err })
      return error(500, 'internal error')
    }
  }
}

let defaults: ConsumeDeps | undefined

const defaultDeps = (): ConsumeDeps => {
  defaults ??= {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    loadTokens: loadTokensFromSsm,
    env: { inboxTable: process.env.WOS_INBOX_TABLE ?? '' },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createConsumeHandler(defaultDeps())(event)
