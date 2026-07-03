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

/**
 * PUT /v1/privacy-zones (owner PUTs the full list) and GET for client sync on
 * launch (PRD §4.6/§5.6). Server-side scrub layers read the same table, so
 * zones apply retroactively to fixes captured before the zone existed.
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
        return json(200, { zones: result.Item?.zones ?? [] })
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
      await deps.ddb.send(
        new PutCommand({
          TableName: deps.env.zonesTable,
          Item: {
            pk: 'OWNER',
            sk: 'ZONES',
            zones: zones.data.zones,
            updatedAt: new Date().toISOString(),
          },
        }),
      )
      log.info('zones replaced', { count: zones.data.zones.length })
      return json(200, { zones: zones.data.zones })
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
