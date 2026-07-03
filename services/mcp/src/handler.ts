import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { S3Client } from '@aws-sdk/client-s3'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  bearerFrom,
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  hashToken,
  verifyToken,
  type Logger,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { createS3Presigner } from './presign.js'
import { createRateLimiter, type RateLimiter } from './rate-limit.js'
import { createWosMcpServer } from './server.js'
import { cachedZoneSource, createDdbZoneSource } from './zones.js'

/**
 * Lambda Function URL adapter (PRD §7.1): one stateless λ, streamable HTTP
 * with buffered JSON responses. Auth (bearer or ?token=) and the §16.7 rate
 * limit run *before* any MCP machinery; a fresh McpServer + transport pair is
 * built per request — the stateless pattern from the SDK docs.
 */
export interface McpHandlerDeps {
  loadTokens(): Promise<TokenEntry[]>
  createServer(role: 'owner' | 'friend'): McpServer
  rateLimiter?: RateLimiter
  log: Logger
}

const json = (
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const lowerHeaders = (event: APIGatewayProxyEventV2): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    out[key.toLowerCase()] = value
  }
  return out
}

function toWebRequest(event: APIGatewayProxyEventV2): Request {
  const headers = new Headers()
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(key, value)
  }
  const host = event.headers?.host ?? event.requestContext.domainName
  const query = event.rawQueryString ? `?${event.rawQueryString}` : ''
  const url = `https://${host}${event.rawPath}${query}`
  const body =
    event.body === undefined
      ? undefined
      : Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8')
  return new Request(url, { method: event.requestContext.http.method, headers, body })
}

async function fromWebResponse(response: Response): Promise<APIGatewayProxyStructuredResultV2> {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  return { statusCode: response.status, headers, body: await response.text() }
}

export function createMcpHandler(deps: McpHandlerDeps) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    try {
      const method = event.requestContext.http.method
      if (method !== 'POST') {
        // Stateless server: no SSE stream to GET, no session to DELETE.
        return json(405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed — POST only (stateless server)' },
          id: null,
        })
      }

      const token = bearerFrom(lowerHeaders(event), event.queryStringParameters)
      const entry = verifyToken(token, await deps.loadTokens())
      if (!entry) {
        return json(
          401,
          { error: 'missing or invalid bearer token' },
          { 'www-authenticate': 'Bearer realm="wandering-os-mcp"' },
        )
      }
      if (deps.rateLimiter && !deps.rateLimiter.allow(hashToken(token!))) {
        return json(429, { error: 'rate limit exceeded for this token — try again later' })
      }
      // §7.1: both roles may read; the role is recorded in logs.
      deps.log.info('mcp request', { role: entry.role, label: entry.label })

      const server = deps.createServer(entry.role)
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless mode
        enableJsonResponse: true, // buffered JSON — fits a non-streaming λ response
      })
      try {
        await server.connect(transport)
        const response = await transport.handleRequest(toWebRequest(event))
        return await fromWebResponse(response)
      } finally {
        await transport.close().catch(() => undefined)
        await server.close().catch(() => undefined)
      }
    } catch (err) {
      deps.log.error('mcp handler failed', { err })
      return json(500, {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      })
    }
  }
}

let cached: McpHandlerDeps | undefined

const defaultDeps = (): McpHandlerDeps => {
  if (!cached) {
    const log = createLogger('mcp')
    const graph = createGraphClient(graphConfigFromEnv())
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
    const zones = cachedZoneSource(
      createDdbZoneSource(ddb, process.env.WOS_ZONES_TABLE ?? ''),
    )
    const presign = createS3Presigner(new S3Client({}), process.env.WOS_ASSETS_BUCKET ?? '')
    const limit = Number(process.env.WOS_RATE_LIMIT_PER_HOUR)
    cached = {
      loadTokens: () => loadTokensFromSsm(),
      createServer: (role) => createWosMcpServer({ graph, zones, presign, log, role }),
      // §16.7 kill switch #4: unset (the default) = no limiting.
      rateLimiter: Number.isFinite(limit) && limit > 0 ? createRateLimiter(limit) : undefined,
      log,
    }
  }
  return cached
}

export const handler = (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => createMcpHandler(defaultDeps())(event)
