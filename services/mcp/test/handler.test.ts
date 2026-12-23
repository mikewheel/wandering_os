import { describe, expect, it } from 'vitest'
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import { hashToken, type TokenEntry } from '@wos/shared'
import { createMcpHandler, createRoleServerFactory, type McpHandlerDeps } from '../src/handler.js'
import { cachedLedgerScanSource } from '../src/ledgerScan.js'
import { createRateLimiter } from '../src/rate-limit.js'
import { ledgerOf } from './ledger.js'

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
    // an empty graph, and a ledger with no trips
    createServer: createRoleServerFactory({
      graph: { read: async () => [] },
      zones: { load: async () => [] },
      ledger: ledgerOf([]),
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
    sourceIp?: string
    rawPath?: string
  } = {},
): APIGatewayProxyEventV2 {
  const method = overrides.method ?? 'POST'
  const rawQueryString = overrides.query ?? ''
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: overrides.rawPath ?? '/',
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
        sourceIp: overrides.sourceIp ?? '203.0.113.7',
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
      'where_at',
    ])
  })

  it('lists query_graph to the owner token only', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: TOOLS_LIST, headers: { authorization: `Bearer ${OWNER_TOKEN}` } }),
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

describe('public access tier (WOS_MCP_PUBLIC)', () => {
  it('401s tokenless requests when the flag is explicitly off, same as absent', async () => {
    const handler = createMcpHandler(makeDeps({ publicAccess: false }))
    const result = await handler(makeEvent({ body: INITIALIZE }))
    expect(result.statusCode).toBe(401)
  })

  it('serves tokenless requests as role public when the flag is on', async () => {
    const deps = makeDeps({ publicAccess: true }) as McpHandlerDeps & {
      __logs: { fields?: { role?: string } }[]
    }
    const handler = createMcpHandler(deps)
    const result = await handler(makeEvent({ body: INITIALIZE }))
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'wandering-os' } },
    })
    expect(deps.__logs.some((entry) => entry.fields?.role === 'public')).toBe(true)
  })

  it('lists the seven tools over the wire anonymously, without query_graph', async () => {
    const handler = createMcpHandler(makeDeps({ publicAccess: true }))
    const result = await handler(makeEvent({ body: TOOLS_LIST }))
    expect(result.statusCode).toBe(200)
    const body = bodyOf(result) as { result: { tools: { name: string }[] } }
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([
      'get_event',
      'get_route',
      'get_stays',
      'get_timeline',
      'get_trip',
      'list_trips',
      'where_at',
    ])
  })

  it('passes the public role into createServer', async () => {
    const roles: unknown[] = []
    const deps = makeDeps({ publicAccess: true })
    const original = deps.createServer
    deps.createServer = (role) => {
      roles.push(role)
      return original(role)
    }
    const result = await createMcpHandler(deps)(makeEvent({ body: INITIALIZE }))
    expect(result.statusCode).toBe(200)
    expect(roles).toEqual(['public'])
  })

  it('still 401s a token that fails verification — explicit credentials, explicit intent', async () => {
    const handler = createMcpHandler(makeDeps({ publicAccess: true }))
    const viaHeader = await handler(
      makeEvent({ body: INITIALIZE, headers: { authorization: 'Bearer nope' } }),
    )
    expect(viaHeader.statusCode).toBe(401)
    const viaQuery = await handler(makeEvent({ body: INITIALIZE, query: 'token=nope' }))
    expect(viaQuery.statusCode).toBe(401)
  })

  it('a valid friend token keeps its friend role when the flag is on', async () => {
    const deps = makeDeps({ publicAccess: true }) as McpHandlerDeps & {
      __logs: { fields?: { role?: string } }[]
    }
    const handler = createMcpHandler(deps)
    const result = await handler(
      makeEvent({ body: INITIALIZE, headers: { authorization: `Bearer ${FRIEND_TOKEN}` } }),
    )
    expect(result.statusCode).toBe(200)
    expect(deps.__logs.some((entry) => entry.fields?.role === 'friend')).toBe(true)
    expect(deps.__logs.some((entry) => entry.fields?.role === 'public')).toBe(false)
  })
})

describe('rate limit client identity (§16.7 behind CloudFront)', () => {
  it('keys anonymous clients by the first x-forwarded-for entry', async () => {
    const handler = createMcpHandler(
      makeDeps({ publicAccess: true, rateLimiter: createRateLimiter(1, () => 0) }),
    )
    const fromA = makeEvent({
      body: INITIALIZE,
      headers: { 'x-forwarded-for': '198.51.100.1, 130.176.0.9' },
    })
    const fromB = makeEvent({
      body: INITIALIZE,
      headers: { 'x-forwarded-for': '198.51.100.2, 130.176.0.9' },
    })
    expect((await handler(fromA)).statusCode).toBe(200)
    // the same client IP shares a bucket…
    const limited = await handler(fromA)
    expect(limited.statusCode).toBe(429)
    expect(bodyOf(limited)).toMatchObject({ error: expect.stringContaining('rate limit') })
    // …a different client IP (same CloudFront hop) does not
    expect((await handler(fromB)).statusCode).toBe(200)
  })

  it('falls back to sourceIp when x-forwarded-for is absent', async () => {
    const handler = createMcpHandler(
      makeDeps({ publicAccess: true, rateLimiter: createRateLimiter(1, () => 0) }),
    )
    expect((await handler(makeEvent({ body: INITIALIZE, sourceIp: '203.0.113.50' }))).statusCode).toBe(200)
    expect((await handler(makeEvent({ body: INITIALIZE, sourceIp: '203.0.113.50' }))).statusCode).toBe(429)
    expect((await handler(makeEvent({ body: INITIALIZE, sourceIp: '203.0.113.51' }))).statusCode).toBe(200)
  })

  it('tokened requests stay keyed by token hash, not by IP', async () => {
    const handler = createMcpHandler(
      makeDeps({ publicAccess: true, rateLimiter: createRateLimiter(1, () => 0) }),
    )
    const xff = { 'x-forwarded-for': '198.51.100.7' }
    // an anonymous request burns the IP bucket…
    expect((await handler(makeEvent({ body: INITIALIZE, headers: xff }))).statusCode).toBe(200)
    expect((await handler(makeEvent({ body: INITIALIZE, headers: xff }))).statusCode).toBe(429)
    // …but the friend token from the same IP has its own bucket
    const tokened = makeEvent({
      body: INITIALIZE,
      headers: { ...xff, authorization: `Bearer ${FRIEND_TOKEN}` },
    })
    expect((await handler(tokened)).statusCode).toBe(200)
    expect((await handler(tokened)).statusCode).toBe(429)
    // …and the owner token yet another
    const owner = makeEvent({
      body: INITIALIZE,
      headers: { ...xff, authorization: `Bearer ${OWNER_TOKEN}` },
    })
    expect((await handler(owner)).statusCode).toBe(200)
  })
})

describe('origin verification (WOS_ORIGIN_VERIFY)', () => {
  const SECRET = 'cf-shared-secret-123'
  const authed = { authorization: `Bearer ${FRIEND_TOKEN}` }

  it('403s when the header is missing', async () => {
    const handler = createMcpHandler(makeDeps({ originVerifySecret: SECRET }))
    const result = await handler(makeEvent({ body: INITIALIZE, headers: authed }))
    expect(result.statusCode).toBe(403)
    expect(bodyOf(result)).toEqual({ error: 'forbidden' })
  })

  it('403s when the header is wrong, whatever its length', async () => {
    const handler = createMcpHandler(makeDeps({ originVerifySecret: SECRET }))
    for (const wrong of ['nope', `${SECRET}x`, SECRET.slice(0, -1), '']) {
      const result = await handler(
        makeEvent({ body: INITIALIZE, headers: { ...authed, 'x-origin-verify': wrong } }),
      )
      expect(result.statusCode, `header ${JSON.stringify(wrong)}`).toBe(403)
    }
  })

  it('passes with the exact header and still runs auth', async () => {
    const handler = createMcpHandler(makeDeps({ originVerifySecret: SECRET }))
    const ok = await handler(
      makeEvent({ body: INITIALIZE, headers: { ...authed, 'x-origin-verify': SECRET } }),
    )
    expect(ok.statusCode).toBe(200)
    const noToken = await handler(
      makeEvent({ body: INITIALIZE, headers: { 'x-origin-verify': SECRET } }),
    )
    expect(noToken.statusCode).toBe(401) // origin ok, auth still enforced
  })

  it('rejects before anything else: bad origin is 403, never 401 or 405', async () => {
    const handler = createMcpHandler(makeDeps({ originVerifySecret: SECRET }))
    // tokenless AND bad origin → the origin check answers first
    expect((await handler(makeEvent({ body: INITIALIZE }))).statusCode).toBe(403)
    // wrong method AND bad origin → still the origin check first
    expect((await handler(makeEvent({ method: 'GET' }))).statusCode).toBe(403)
  })

  it('does not check when unset — a stray header is ignored', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({ body: INITIALIZE, headers: { ...authed, 'x-origin-verify': 'anything' } }),
    )
    expect(result.statusCode).toBe(200)
  })
})

describe('path tolerance (mounted at /mcp behind CloudFront)', () => {
  it.each(['/', '/mcp', '/mcp/'])('serves POST %s', async (rawPath) => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({
        body: INITIALIZE,
        rawPath,
        headers: { authorization: `Bearer ${FRIEND_TOKEN}` },
      }),
    )
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toMatchObject({ result: { serverInfo: { name: 'wandering-os' } } })
  })

  it('tolerates an empty rawPath from a misbehaving proxy', async () => {
    const handler = createMcpHandler(makeDeps())
    const result = await handler(
      makeEvent({
        body: INITIALIZE,
        rawPath: '',
        headers: { authorization: `Bearer ${FRIEND_TOKEN}` },
      }),
    )
    expect(result.statusCode).toBe(200)
  })
})

describe('the per-role server the Lambda builds (createRoleServerFactory)', () => {
  const HELD = 'test-held-1'
  /** In the graph, with no STATE row in the ledger scan yet. */
  const UNKNOWN = 'test-unknown-1'
  const OPEN = 'test-open-1'
  /** A graph whose list_trips answer is a held trip, a trip the scan does not know, and an open trip. */
  const graph = {
    read: async (cypher: string) =>
      cypher.includes('AS eventCount')
        ? [HELD, UNKNOWN, OPEN].map((tripId) => ({ tripId, name: tripId, status: 'live', eventCount: 1, km: 0 }))
        : [],
  }
  const handler = createMcpHandler(
    makeDeps({
      createServer: createRoleServerFactory({
        graph,
        zones: { load: async () => [] },
        ledger: ledgerOf([[HELD, 'held'], [OPEN, null]]),
        presign: async (key) => `https://stub/${key}`,
      }),
      publicAccess: true,
    }),
  )
  const LIST_TRIPS = JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_trips', arguments: {} },
  })
  const listedTrips = async (headers: Record<string, string>): Promise<string[]> => {
    const result = await handler(makeEvent({ body: LIST_TRIPS, headers }))
    expect(result.statusCode).toBe(200)
    const rpc = bodyOf(result) as { result: { content: { text: string }[] } }
    const { trips } = JSON.parse(rpc.result.content[0]!.text) as { trips: { tripId: string }[] }
    return trips.map((trip) => trip.tripId)
  }

  it.each([
    ['an anonymous caller', {}],
    ['a friend token', { authorization: `Bearer ${FRIEND_TOKEN}` }],
  ])('leaves out a held trip and one the ledger does not know for %s', async (_, headers) => {
    expect(await listedTrips(headers)).toEqual([OPEN])
  })

  it('shows the owner token a held trip and one the ledger does not know', async () => {
    expect(await listedTrips({ authorization: `Bearer ${OWNER_TOKEN}` })).toEqual([HELD, UNKNOWN, OPEN])
  })

  it.each([
    ['an anonymous caller', {}],
    ['a friend token', { authorization: `Bearer ${FRIEND_TOKEN}` }],
    ['the owner token', { authorization: `Bearer ${OWNER_TOKEN}` }],
  ])('scans the ledger once for a request from %s when the cache is cold', async (_, headers) => {
    let scans = 0
    const coldHandler = createMcpHandler(
      makeDeps({
        createServer: createRoleServerFactory({
          graph,
          zones: { load: async () => [] },
          ledger: cachedLedgerScanSource({
            load: async () => {
              scans += 1
              return ledgerOf([[HELD, 'held'], [OPEN, null]]).load()
            },
          }),
          presign: async (key) => `https://stub/${key}`,
        }),
        publicAccess: true,
      }),
    )
    const result = await coldHandler(makeEvent({ body: LIST_TRIPS, headers }))
    expect(result.statusCode).toBe(200)
    expect(scans).toBe(1)
  })

  it('withholds a deleted event from every caller, with one lookup for the requests of a scan', async () => {
    const note = { eventId: '0197d2a6-0000-4000-8000-0000000000aa', type: 'note', t: 1, text: 'deleted' }
    let lookups = 0
    const deletingHandler = createMcpHandler(
      makeDeps({
        createServer: createRoleServerFactory({
          graph: {
            // the note: found by the lookup, and by get_event unless its query leaves the note out
            read: async (_cypher, params) => {
              if (params?.deleted) {
                lookups += 1
                return [{ properties: note, tripId: OPEN }]
              }
              return (params?.gone as string[]).includes(note.eventId)
                ? []
                : [{ event: note, labels: ['Event', 'Note'], tripId: OPEN }]
            },
          },
          zones: { load: async () => [] },
          ledger: ledgerOf([[OPEN, null]], [{ eventId: note.eventId, tripId: OPEN, moved: false }]),
          presign: async (key) => `https://stub/${key}`,
        }),
        publicAccess: true,
      }),
    )
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_event', arguments: { eventId: note.eventId } },
    })
    for (const token of [undefined, FRIEND_TOKEN, OWNER_TOKEN]) {
      const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
      const result = bodyOf(await deletingHandler(makeEvent({ body, headers })))
      expect(result).toMatchObject({
        result: { isError: true, content: [{ text: `no event ${note.eventId} is available` }] },
      })
    }
    expect(lookups).toBe(1)
  })
})
