import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Neo4jContainer, type StartedNeo4jContainer } from '@testcontainers/neo4j'
import { createGraphClient, graphConfigFromEnv, type GraphClient } from '../src/index.js'

const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('graphConfigFromEnv (D-3, PRD §16.2)', () => {
  it('defaults to aura mode with sensible fallbacks', () => {
    const config = graphConfigFromEnv({
      WOS_GRAPH_URI: 'neo4j+s://abc.databases.neo4j.io',
      WOS_GRAPH_PASSWORD: 'pw',
    })
    expect(config).toMatchObject({ mode: 'aura', user: 'neo4j', password: 'pw' })
  })

  it('neptune mode reads the HTTPS endpoint + region', () => {
    const config = graphConfigFromEnv({
      WOS_GRAPH_MODE: 'neptune',
      WOS_NEPTUNE_ENDPOINT: 'https://cluster.us-east-1.neptune.amazonaws.com:8182',
      AWS_REGION: 'us-east-1',
    })
    expect(config).toMatchObject({ mode: 'neptune', region: 'us-east-1' })
  })

  it('fails actionably when the endpoint is missing or the mode is unknown', () => {
    expect(() => graphConfigFromEnv({})).toThrow(/WOS_GRAPH_URI/)
    expect(() => graphConfigFromEnv({ WOS_GRAPH_MODE: 'neptune' })).toThrow(/WOS_NEPTUNE_ENDPOINT/)
    expect(() => graphConfigFromEnv({ WOS_GRAPH_MODE: 'tinkerpop' })).toThrow(/WOS_GRAPH_MODE/)
  })
})

// PRD §15 / JULY4 report S11: the client wiring itself was only exercised by
// other workspaces' harnesses — the shared workspace (which OWNS graph.ts)
// never covered it, holding services/shared under its own 80% gate.
describe.skipIf(!dockerUp)('AuraClient against a real Cypher engine', () => {
  let container: StartedNeo4jContainer
  let graph: GraphClient

  beforeAll(async () => {
    container = await new Neo4jContainer('neo4j:5').withPassword('wanderingos').start()
    graph = createGraphClient({
      mode: 'aura',
      uri: container.getBoltUri(),
      user: 'neo4j',
      password: container.getPassword(),
    })
  }, 300_000)

  afterAll(async () => {
    await graph?.close()
    await container?.stop()
  })

  it('transaction() writes atomically and read() sees the result', async () => {
    const returned = await graph.transaction(async (run) => {
      await run(`CREATE (n:GraphTest {k: $k, n: $n})`, { k: 'test-shared-graph', n: 1 })
      const rows = await run(`MATCH (n:GraphTest {k: $k}) RETURN n.n AS n`, {
        k: 'test-shared-graph',
      })
      return rows[0]!.n
    })
    expect(returned).toBe(1) // disableLosslessIntegers: plain JS number
    const rows = await graph.read(`MATCH (n:GraphTest {k: $k}) RETURN n.n AS n`, {
      k: 'test-shared-graph',
    })
    expect(rows).toEqual([{ n: 1 }])
  })

  it('read() runs inside executeRead — the server itself rejects writes (§7.1)', async () => {
    await expect(graph.read(`CREATE (n:GraphTest {k: 'test-write-via-read'})`)).rejects.toThrow()
  })

  it('a throwing transaction rolls back', async () => {
    await expect(
      graph.transaction(async (run) => {
        await run(`CREATE (n:GraphTest {k: 'test-rollback'})`)
        throw new Error('abort')
      }),
    ).rejects.toThrow('abort')
    const rows = await graph.read(`MATCH (n:GraphTest {k: 'test-rollback'}) RETURN n`)
    expect(rows).toEqual([])
  })

  afterAll(async () => {
    // teardown convention: test- prefixed data is removed
    await graph?.transaction(async (run) => {
      await run(`MATCH (n:GraphTest) WHERE n.k STARTS WITH 'test-' DETACH DELETE n`)
    })
  })
})

describe('NeptuneClient (openCypher HTTPS + SigV4)', () => {
  const fetchMock = vi.fn()

  beforeAll(() => {
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIATEST')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret')
    vi.stubEnv('AWS_SESSION_TOKEN', undefined)
  })

  afterAll(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    fetchMock.mockReset()
    vi.useRealTimers()
  })

  const ok = (payload: unknown) =>
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => payload,
    } as Response)

  it('signs and POSTs to /openCypher with the explicit port + region', async () => {
    ok({ results: [{ n: 1 }] })
    const graph = createGraphClient({
      mode: 'neptune',
      uri: 'https://cluster.example.com:8182',
      region: 'us-west-2',
    })
    const rows = await graph.read('RETURN 1 AS n', { p: 1 })
    expect(rows).toEqual([{ n: 1 }])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://cluster.example.com:8182/openCypher')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ query: 'RETURN 1 AS n', parameters: { p: 1 } }))
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256/)
    expect(headers.authorization).toContain('us-west-2/neptune-db')
    expect(headers['x-amz-date']).toBeDefined()
    expect(headers.host).toBe('cluster.example.com:8182')
  })

  it('signs a fixed request at a fixed time with the expected SigV4 signature', async () => {
    vi.setSystemTime(new Date('2026-07-04T12:00:00Z'))
    ok({ results: [] })
    const graph = createGraphClient({
      mode: 'neptune',
      uri: 'https://cluster.example.com:8182',
      region: 'us-west-2',
    })
    await graph.read('RETURN 1 AS n', { p: 1 })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    const body = JSON.stringify({ query: 'RETURN 1 AS n', parameters: { p: 1 } })
    expect(headers['x-amz-date']).toBe('20260704T120000Z')
    expect(headers['x-amz-content-sha256']).toBe(createHash('sha256').update(body).digest('hex'))
    // The SigV4 signature of this request, key and time, computed with node:crypto.
    // A fault in the signer's SHA-256 or HMAC changes it.
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIATEST/20260704/us-west-2/neptune-db/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, ' +
        'Signature=8006b255cedc31f441281743dda9c22cada4390fbcd249681b6190b36b0fccef',
    )
  })

  it('defaults the port and region when the config omits them', async () => {
    ok({ results: [] })
    const graph = createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com' })
    await graph.read('RETURN 1')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://cluster.example.com/openCypher')
    const headers = init.headers as Record<string, string>
    expect(headers.host).toBe('cluster.example.com')
    expect(headers.authorization).toContain('us-east-1/neptune-db')
  })

  it('transaction() runs statements through the same signed path', async () => {
    ok({ results: [{ ok: true }] })
    const graph = createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com:8182' })
    const result = await graph.transaction(async (run) => run('CREATE (n) RETURN n'))
    expect(result).toEqual([{ ok: true }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a missing results field reads as an empty rowset', async () => {
    ok({})
    const graph = createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com:8182' })
    expect(await graph.read('RETURN 1')).toEqual([])
  })

  it('surfaces non-2xx responses with status and body', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => 'malformed openCypher',
    } as Response)
    const graph = createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com:8182' })
    await expect(graph.read('BROKEN')).rejects.toThrow(/neptune openCypher 400: malformed/)
  })

  it('close() is a stateless no-op', async () => {
    const graph = createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com:8182' })
    await expect(graph.close()).resolves.toBeUndefined()
  })
})
