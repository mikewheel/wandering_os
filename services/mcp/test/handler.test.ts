import { describe, expect, it } from 'vitest'
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import { hashToken, type TokenEntry } from '@wos/shared'
import { createMcpHandler, type McpHandlerDeps } from '../src/handler.js'
import { createWosMcpServer } from '../src/server.js'
import { createRateLimiter } from '../src/rate-limit.js'

const FRIEND_TOKEN = 'friend-token-abc'
const OWNER_TOKEN = 'owner-token-xyz'
const ENTRIES: TokenEntry[] = [
  { hash: hashToken(FRIEND_TOKEN), role: 'friend', label: 'alice' },
  { hash: hashToken(OWNER_TOKEN), role: 'owner' },
]

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.0' },
  },
})

const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })

function makeDeps(overrides: Partial<McpHandlerDeps> = {}): McpHandlerDeps {
  const logs: unknown[] = []
  return {
    loadTokens: async () => ENTRIES,
    createServer: () =>
      createWosMcpServer({
        graph: { read: async () => [] },
        zones: { load: async () => [] },
        presign: async (key) => `https://stub/${key}`,
      }),
    log: {
      debug: () => {},
      info: (msg, fields) => logs.push({ msg, fields }),
      warn: () => {},
      error: () => {},
    },
    ...overrides,
    // expose for assertions
    ...({ __logs: logs } as object),
  } as McpHandlerDeps & { __logs: unknown[] }
}

function makeEvent(
  overrides: {
    method?: string
    body?: string
    headers?: Record<string, string>
    query?: string
  } = {},
): APIGatewayProxyEventV2 {
  const method = overrides.method ?? 'POST'
  const rawQueryString = overrides.query ?? ''
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/',
    rawQueryString,
    headers: {
      host: 'abc123.lambda-url.us-east-1.on.aws',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...overrides.headers,
    },
    queryStringParameters: rawQueryString
      ? Object.fromEntries(new URLSearchParams(rawQueryString))
      : undefined,
    requestContext: {
      accountId: 'anonymous',
      apiId: 'abc123',
      domainName: 'abc123.lambda-url.us-east-1.on.aws',
      domainPrefix: 'abc123',
      http: {
        method,
        path: '/',
        protocol: 'HTTP/1.1',
        sourceIp: '203.0.113.7',
        userAgent: 'test',
      },
      requestId: 'req-1',
      routeKey: '$default',
      stage: '$default',
      time: '',
      timeEpoch: 0,
    },
    body: overrides.body,
    isBase64Encoded: false,
  } as APIGatewayProxyEventV2
}

const bodyOf = (result: APIGatewayProxyStructuredResultV2): unknown =>
  JSON.parse(result.body ?? 'null')

describe('MCP Lambda handler auth (§7.1)', () => {
  it('401s without a token', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(makeEvent({ body: INITIALIZE }))
    expect(result.statusCode).toBe(401)
    expect(bodyOf(result)).toMatchObject({ error: expect.stringContaining('bearer') })
  })

  it('401s on an unknown token', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: INITIALIZE, headers: { authorization: 'Bearer nope' } }),
    )
    expect(result.statusCode).toBe(401)
  })

  it('serves an initialize round-trip with a Bearer header', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: INITIALIZE, headers: { authorization: `Bearer ${FRIEND_TOKEN}` } }),
    )
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'wandering-os' } },
    })
  })

  it('accepts the ?token= fallback for header-less clients', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: INITIALIZE, query: `token=${FRIEND_TOKEN}` }),
    )
    expect(result.statusCode).toBe(200)
  })

  it('records the token role in logs', async () => {
    const deps = makeDeps() as McpHandlerDeps & { __logs: { fields?: { role?: string } }[] }
    const handler = createMcpHandler(deps)
    await handler(
      makeEvent({ body: INITIALIZE, headers: { authorization: `Bearer ${OWNER_TOKEN}` } }),
    )
    expect(deps.__logs.some((entry) => entry.fields?.role === 'owner')).toBe(true)
  })

  it('lists tools over the wire (stateless: no prior initialize needed)', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: TOOLS_LIST, headers: { authorization: `Bearer ${FRIEND_TOKEN}` } }),
    )
    expect(result.statusCode).toBe(200)
    const body = bodyOf(result) as { result: { tools: { name: string }[] } }
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([
      'get_event',
      'get_route',
      'get_stays',
      'get_timeline',
      'get_trip',
      'list_trips',
      'query_graph',
      'where_at',
    ])
  })

  it('405s GET and DELETE (stateless server, POST only)', async () => {
    const handler = createMcpHandler(makeDeps())
    for (const method of ['GET', 'DELETE']) {
      const result = await handler(
        makeEvent({ method, headers: { authorization: `Bearer ${FRIEND_TOKEN}` } }),
      )
      expect(result.statusCode).toBe(405)
    }
  })
})

describe('MCP Lambda handler rate limit (§16.7 #4)', () => {
  it('429s over the per-token limit and keeps other tokens flowing', async () => {
    const handler = createMcpHandler(makeDeps({ rateLimiter: createRateLimiter(2, () => 0) }))
    const friendEvent = makeEvent({
      body: INITIALIZE,
      headers: { authorization: `Bearer ${FRIEND_TOKEN}` },
    })
    expect((await handler(friendEvent)).statusCode).toBe(200)
    expect((await handler(friendEvent)).statusCode).toBe(200)
    const limited = await handler(friendEvent)
    expect(limited.statusCode).toBe(429)
    expect(bodyOf(limited)).toMatchObject({ error: expect.stringContaining('rate limit') })
    // a different token is not affected
    const ownerEvent = makeEvent({
      body: INITIALIZE,
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    })
    expect((await handler(ownerEvent)).statusCode).toBe(200)
  })

  it('does not rate limit when no limiter is configured', async () => {
    const handler = createMcpHandler(makeDeps())
    const event = makeEvent({
      body: INITIALIZE,
      headers: { authorization: `Bearer ${FRIEND_TOKEN}` },
    })
    for (let i = 0; i < 5; i += 1) {
      expect((await handler(event)).statusCode).toBe(200)
    }
  })
})
