import { createHash, timingSafeEqual } from 'node:crypto'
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
  resolveSecretEnv,
  verifyToken,
  type Logger,
  type TokenEntry,
} from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { createDeletedEventSource } from './deletedEvents.js'
import { hiddenTripsFor } from './hiddenTrips.js'
import {
  cachedLedgerScanSource,
  createLedgerScanSource,
  type LedgerScanSource,
} from './ledgerScan.js'
import { createS3Presigner } from './presign.js'
import { createRateLimiter, type RateLimiter } from './rate-limit.js'
import { createWosMcpServer, type WosMcpDeps, type WosRole } from './server.js'
import { cachedZoneSource, createDdbZoneSource } from './zones.js'

/**
 * Lambda Function URL adapter (PRD §7.1): one stateless λ, streamable HTTP
 * with buffered JSON responses. Identity (bearer, ?token=, or the anonymous
 * public tier) and the §16.7 rate limit run *before* any MCP machinery; a
 * fresh McpServer + transport pair is built per request — the stateless
 * pattern from the SDK docs.
 */
export interface McpHandlerDeps {
  loadTokens(): Promise<TokenEntry[]>
  createServer(role: WosRole): McpServer
  rateLimiter?: RateLimiter
  log: Logger
  /**
   * `WOS_MCP_PUBLIC === 'true'`: tokenless requests are served as role
   * 'public' — same read powers as 'friend', every privacy scrub unchanged.
   * A request that presents a token that fails verification still 401s
   * regardless of this flag: explicit credentials are explicit intent.
   */
  publicAccess?: boolean
  /**
   * `WOS_ORIGIN_VERIFY`: when set, every request must carry an
   * `x-origin-verify` header exactly equal to it (constant-time compare) or
   * it is 403ed before any other processing. CloudFront injects the header
   * as an origin custom header, locking the Function URL down to
   * CloudFront-only traffic. Unset = no check (dev/direct mode).
   */
  originVerifySecret?: string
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
  // Path-agnostic on purpose: behind CloudFront the server is mounted at
  // /mcp and the path is forwarded verbatim, direct Function URL calls hit
  // /. The streamable-HTTP transport never inspects the path, so any POST
  // path serves; `|| '/'` just keeps the URL constructor happy if a proxy
  // hands us an empty rawPath.
  const url = `https://${host}${event.rawPath || '/'}${query}`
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

/** Constant-time equality: hash both sides so length mismatches can't shortcut. */
const secretMatches = (presented: string, expected: string): boolean => {
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(presented), digest(expected))
}

/**
 * Rate-limit identity (§16.7): the token hash when credentials are
 * presented, else the client IP. Behind CloudFront the viewer address is the
 * *first* x-forwarded-for entry (sourceIp would be CloudFront's own). The
 * `ip:` prefix keeps a crafted XFF value from ever colliding with a
 * token-hash bucket.
 */
const rateLimitKey = (
  token: string | undefined,
  headers: Record<string, string | undefined>,
  event: APIGatewayProxyEventV2,
): string => {
  if (token !== undefined) return hashToken(token)
  const forwarded = headers['x-forwarded-for']?.split(',')[0]?.trim()
  return `ip:${forwarded || event.requestContext.http.sourceIp}`
}

export function createMcpHandler(deps: McpHandlerDeps) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    try {
      const headers = lowerHeaders(event)
      // Origin lock: when the secret is set, only CloudFront (which injects
      // it as an origin custom header) may reach the Function URL. Checked
      // before any other processing — a missing or wrong header is a hard 403.
      if (deps.originVerifySecret !== undefined) {
        const presented = headers['x-origin-verify']
        if (presented === undefined || !secretMatches(presented, deps.originVerifySecret)) {
          return json(403, { error: 'forbidden' })
        }
      }

      const method = event.requestContext.http.method
      if (method !== 'POST') {
        // Stateless server: no SSE stream to GET, no session to DELETE.
        return json(405, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed — POST only (stateless server)' },
          id: null,
        })
      }

      const token = bearerFrom(headers, event.queryStringParameters)
      const unauthorized = (): APIGatewayProxyStructuredResultV2 =>
        json(
          401,
          { error: 'missing or invalid bearer token' },
          { 'www-authenticate': 'Bearer realm="wandering-os-mcp"' },
        )
      let role: WosRole
      let label: string | undefined
      if (token === undefined) {
        // Anonymous callers are served only when the public tier is enabled.
        if (!deps.publicAccess) return unauthorized()
        role = 'public'
      } else {
        // Presented credentials must verify even when the public tier is
        // open — explicit credentials are explicit intent.
        const entry = verifyToken(token, await deps.loadTokens())
        if (!entry) return unauthorized()
        role = entry.role
        label = entry.label
      }
      // Belt-and-braces behind the CloudFront+WAF edge limits (§16.7 #4).
      if (deps.rateLimiter && !deps.rateLimiter.allow(rateLimitKey(token, headers, event))) {
        return json(429, { error: 'rate limit exceeded — try again later' })
      }
      // §7.1: every tier may read; the role is recorded in logs.
      deps.log.info('mcp request', { role, label })

      const server = deps.createServer(role)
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

/** What every per-request server shares. */
export interface RoleServerDeps {
  graph: WosMcpDeps['graph']
  zones: WosMcpDeps['zones']
  ledger: LedgerScanSource
  presign: WosMcpDeps['presign']
  log?: Logger
}

/**
 * Builds the server for one request in the caller's role: hidden and deleted
 * trips and deleted events are withheld from every role, and held trips and
 * trips the ledger scan does not know from every role but `owner`. The
 * servers share one lookup of the deleted events, so it runs once per scan.
 */
export function createRoleServerFactory(deps: RoleServerDeps): (role: WosRole) => McpServer {
  const deletedEvents = createDeletedEventSource(deps.graph, deps.ledger)
  return (role) =>
    createWosMcpServer({
      graph: deps.graph,
      zones: deps.zones,
      hiddenTrips: hiddenTripsFor(role, deps.ledger),
      deletedEvents,
      presign: deps.presign,
      log: deps.log,
      role,
    })
}

let cached: McpHandlerDeps | undefined

// Cold-start seam: WOS_GRAPH_SECRET_ARN / WOS_ORIGIN_VERIFY_SECRET_ARN resolve
// here, not at deploy time (resolveSecretEnv). A failed resolve leaves
// `cached` unset so the next invocation retries instead of caching a broken
// container.
const defaultDeps = async (): Promise<McpHandlerDeps> => {
  if (!cached) {
    const env = await resolveSecretEnv()
    const log = createLogger('mcp')
    const graph = createGraphClient(graphConfigFromEnv(env))
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
    const zones = cachedZoneSource(
      createDdbZoneSource(ddb, env.WOS_ZONES_TABLE ?? ''),
    )
    // Takedown overlay (UNPUBLISH plan): hidden and deleted trips and deleted
    // events filter out of every tool, and held trips (§9.3) and trips the
    // scan does not know yet out of every tool for friends and anonymous
    // callers; ~60 s cache like the zone loader, fails closed like it too.
    const ledger = cachedLedgerScanSource(createLedgerScanSource(ddb, env.WOS_LEDGER_TABLE ?? ''))
    const presign = createS3Presigner(new S3Client({}), env.WOS_ASSETS_BUCKET ?? '')
    const limit = Number(env.WOS_RATE_LIMIT_PER_HOUR)
    cached = {
      loadTokens: () => loadTokensFromSsm(),
      createServer: createRoleServerFactory({ graph, zones, ledger, presign, log }),
      // §16.7 kill switch #4: unset (the default) = no limiting.
      rateLimiter: Number.isFinite(limit) && limit > 0 ? createRateLimiter(limit) : undefined,
      // Public tier: tokenless requests are served as 'public' when set.
      publicAccess: env.WOS_MCP_PUBLIC === 'true',
      // Origin lock: set in prod by the stack that fronts the λ with CloudFront.
      originVerifySecret: env.WOS_ORIGIN_VERIFY || undefined,
      log,
    }
  }
  return cached
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => createMcpHandler(await defaultDeps())(event)
