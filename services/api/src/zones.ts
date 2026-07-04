import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import {
  bearerFrom,
  createLogger,
  verifyToken,
  zoneListSchema,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { bodyBuffer, error, json, type ApiResult } from './http.js'

const log = createLogger('zones')

export interface ZonesDeps {
  ddb: DynamoDBDocumentClient
  loadTokens: () => Promise<TokenEntry[]>
  env: { zonesTable: string }
}

/** Stored version: pre-guard items lack the field (read as 1); empty store is 0. */
const versionOf = (item: Record<string, unknown> | undefined): number => {
  if (item === undefined) return 0
  return typeof item.version === 'number' ? item.version : 1
}

/**
 * PUT /v1/privacy-zones (owner PUTs the full list) and GET for client sync on
 * launch (PRD §4.6/§5.6). Server-side scrub layers read the same table, so
 * zones apply retroactively to fixes captured before the zone existed.
 *
 * Lost-update guard (JULY4 report S1): PUT is full-list replace, so a stale
 * client could silently clobber polygon zones minted elsewhere. Every
 * response carries a `version`; clients send it back as `If-Match` (plain
 * integer; quoted ETag style tolerated). A mismatch is 409 — pull, merge,
 * retry. Old clients that never send If-Match still write unconditionally
 * (no protection, but no break), and the conditional write catches the
 * read-modify-write race either way.
 */
export function createZonesHandler(deps: ZonesDeps) {
  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'privacy zones are owner-only')

      const method = event.requestContext.http.method
      if (method === 'GET') {
        const result = await deps.ddb.send(
          new GetCommand({ TableName: deps.env.zonesTable, Key: { pk: 'OWNER', sk: 'ZONES' } }),
        )
        return json(200, { zones: result.Item?.zones ?? [], version: versionOf(result.Item) })
      }
      if (method !== 'PUT') return error(405, 'use PUT to replace zones or GET to fetch them')

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyBuffer(event).toString('utf8'))
      } catch {
        return error(400, 'body is not valid JSON')
      }
      const zones = zoneListSchema.safeParse(parsed)
      if (!zones.success) {
        const issue = zones.error.issues[0]
        return error(400, `invalid zones: ${issue?.path.join('.')}: ${issue?.message}`)
      }

      const current = versionOf(
        (
          await deps.ddb.send(
            new GetCommand({ TableName: deps.env.zonesTable, Key: { pk: 'OWNER', sk: 'ZONES' } }),
          )
        ).Item,
      )
      const ifMatch = event.headers?.['if-match']?.replace(/^"|"$/g, '')
      if (ifMatch !== undefined && Number(ifMatch) !== current) {
        return error(409, `zone list is at version ${current}, not ${ifMatch} — GET the latest, merge, retry`)
      }

      const next = current + 1
      try {
        await deps.ddb.send(
          new PutCommand({
            TableName: deps.env.zonesTable,
            Item: {
              pk: 'OWNER',
              sk: 'ZONES',
              zones: zones.data.zones,
              version: next,
              updatedAt: new Date().toISOString(),
            },
            // Guard the read-modify-write: pre-guard items have no version
            // attribute; a concurrent bump fails the condition instead of
            // being clobbered.
            ...(current === 0
              ? { ConditionExpression: 'attribute_not_exists(pk)' }
              : {
                  ConditionExpression: 'attribute_not_exists(#v) OR #v = :cur',
                  ExpressionAttributeNames: { '#v': 'version' },
                  ExpressionAttributeValues: { ':cur': current },
                }),
          }),
        )
      } catch (err) {
        if (err instanceof Error && err.name === 'ConditionalCheckFailedException') {
          return error(409, 'zone list changed underneath this write — GET the latest, merge, retry')
        }
        throw err
      }
      log.info('zones replaced', { count: zones.data.zones.length, version: next })
      return json(200, { zones: zones.data.zones, version: next })
    } catch (err) {
      log.error('zones failed', { err })
      return error(500, 'internal error')
    }
  }
}

let defaults: ZonesDeps | undefined

const defaultDeps = (): ZonesDeps => {
  defaults ??= {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    loadTokens: loadTokensFromSsm,
    env: { zonesTable: process.env.WOS_ZONES_TABLE ?? '' },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createZonesHandler(defaultDeps())(event)
