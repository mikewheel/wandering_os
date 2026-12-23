import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Neo4jContainer, type StartedNeo4jContainer } from '@testcontainers/neo4j'
import {
  createGraphClient,
  graphConfigFromEnv,
  runTransactionWork,
  type GraphClient,
  type RunFn,
} from '../src/index.js'

const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/**
 * Passes bytes between the driver and the server with a delay of `delayMs` each
 * way, and counts the round trips: how often the driver sends something after
 * the server has answered.
 */
const startRelay = async (host: string, port: number, delayMs = 0) => {
  let trips = 0
  let last: 'driver' | 'server' = 'server'
  const relay = createServer((driver) => {
    const server = connect(port, host)
    driver.on('data', (chunk) => {
      if (last === 'server') trips += 1
      last = 'driver'
      setTimeout(() => server.write(chunk), delayMs)
    })
    server.on('data', (chunk) => {
      last = 'server'
      setTimeout(() => driver.write(chunk), delayMs)
    })
    for (const socket of [driver, server]) {
      socket.on('error', () => {}).on('close', () => {
        driver.destroy()
        server.destroy()
      })
    }
  })
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
  return {
    uri: `bolt://127.0.0.1:${(relay.address() as AddressInfo).port}`,
    /** The round trips `work` takes. */
    count: async (work: () => Promise<unknown>) => {
      const before = trips
      await work()
      return trips - before
    },
    close: () => relay.close(),
  }
}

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

describe('runTransactionWork', () => {
  it('rejects with the failure of the earliest statement, and so does a later one that is refused before it', async () => {
    const sent: string[] = []
    let failOne = (_: Error) => {}
    // As the driver does while it resets the connection: TWO is refused before ONE is reported.
    const send: RunFn = (cypher) => {
      sent.push(cypher)
      if (cypher !== 'ONE') return Promise.reject(new Error('refused'))
      return new Promise((_, reject) => {
        failOne = reject
      })
    }
    let two: unknown
    const done = runTransactionWork(send, async (run) => {
      void run('ONE')
      two = await run('TWO').catch((err: unknown) => err)
      void run('THREE')
    })
    setTimeout(() => failOne(new Error('deadlock')), 5)
    await expect(done).rejects.toThrow('deadlock')
    expect(String(two)).toBe('Error: deadlock')
    expect(sent).toEqual(['ONE', 'TWO'])
  })
})

describe('AuraClient with a server that does not answer', () => {
  // The driver's own limits take 30 seconds and more, so without the option each case times out.
  it.each<[string, ((socket: Socket) => void) | undefined]>([
    ['refuses connections', undefined],
    ['closes every connection', (socket) => socket.destroy()],
    ['accepts connections and stays silent', () => {}],
  ])('gives up when told to, and the server %s', async (_, onConnection) => {
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket.on('error', () => {}))
      onConnection?.(socket)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    if (!onConnection) server.close() // nothing listens on the port from here on
    const client = createGraphClient(
      { mode: 'aura', uri: `bolt://127.0.0.1:${port}` },
      { giveUpAfterMs: 200 },
    )
    try {
      await expect(client.read('RETURN 1 AS n')).rejects.toThrow()
    } finally {
      for (const socket of sockets) socket.destroy()
      server.close()
      await client.close()
    }
  }, 15_000)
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

  describe('statements a transaction issues without waiting', () => {
    const count = async (k: string) => {
      const [row] = await graph.read(`MATCH (n:GraphTest {k: $k}) RETURN count(n) AS n`, { k })
      return row!.n
    }

    /** Runs `work` with a client whose messages take `delayMs` each way. */
    const throughRelay = async (
      delayMs: number,
      work: (client: GraphClient, roundTrips: (work: () => Promise<unknown>) => Promise<number>) => Promise<void>,
    ) => {
      const relay = await startRelay(container.getHost(), container.getMappedPort(7687), delayMs)
      const client = createGraphClient({
        mode: 'aura',
        uri: relay.uri,
        user: 'neo4j',
        password: container.getPassword(),
      })
      try {
        await client.read('RETURN 1 AS n') // connects
        await work(client, relay.count)
      } finally {
        await client.close()
        relay.close()
      }
    }

    it('run in the order they were issued', async () => {
      const k = 'test-order'
      const value = await graph.transaction(async (run) => {
        void run(`CREATE (:GraphTest {k: $k, n: 1})`, { k })
        for (let digit = 0; digit < 20; digit += 1) {
          void run(`MATCH (n:GraphTest {k: $k}) SET n.n = n.n * 2 + $digit`, { k, digit: digit % 2 })
        }
        const [row] = await run(`MATCH (n:GraphTest {k: $k}) RETURN n.n AS n`, { k })
        return row!.n
      })
      expect((value as number).toString(2)).toBe(`1${'01'.repeat(10)}`)
    })

    it('leave together: twenty take one round trip, beside BEGIN and COMMIT', async () => {
      const twenty = Array.from({ length: 20 }, (_, n) => n)
      const statement = `CREATE (:GraphTest {k: 'test-round-trips', n: $n})`
      await throughRelay(0, async (client, roundTrips) => {
        const together = await roundTrips(() =>
          client.transaction(async (run) => {
            for (const n of twenty) void run(statement, { n })
          }),
        )
        const oneByOne = await roundTrips(() =>
          client.transaction(async (run) => {
            for (const n of twenty) await run(statement, { n })
          }),
        )
        expect({ together, oneByOne }).toEqual({ together: 3, oneByOne: 22 })
      })
      expect(await count('test-round-trips')).toBe(40)
    })

    it('are finished before the next one starts, also when one returns thousands of rows', async () => {
      const k = 'test-many-rows'
      await graph.transaction((run) =>
        run(`UNWIND range(1, 2500) AS n CREATE (:GraphTest {k: $k, n: n})`, { k }),
      )
      const rows = await graph.transaction(async (run) => {
        const read = run(`MATCH (n:GraphTest {k: $k}) RETURN n.n AS n`, { k })
        void run(`MATCH (n:GraphTest {k: $k}) DETACH DELETE n`, { k })
        return read
      })
      expect(rows).toHaveLength(2500)
      expect(await count(k)).toBe(0)
    })

    it.each([
      ['does not look at it', false],
      ['has ignored it', true],
    ])('fail the transaction when one fails and the caller %s, and nothing is stored', async (_, ignored) => {
      const k = `test-unseen-failure-${ignored}`
      await expect(
        graph.transaction(async (run) => {
          void run(`CREATE (:GraphTest {k: $k})`, { k })
          const failing = run(`THIS IS NOT CYPHER`)
          void run(`CREATE (:GraphTest {k: $k})`, { k })
          if (ignored) await failing.catch(() => {})
          return 'done'
        }),
      ).rejects.toThrow(/Invalid input 'THIS'/)
      expect(await count(k)).toBe(0)
    })

    it('reject with the cause of the first failure, whichever one the caller looks at', async () => {
      const first = /Invalid input 'THIS'/
      let later: unknown
      await expect(
        graph.transaction(async (run) => {
          await Promise.allSettled([run(`THIS IS NOT CYPHER`), run(`RETURN 1 AS n`)])
          later = await run(`RETURN 1 AS n`).catch((err: unknown) => err)
          await run(`RETURN 1 AS n`)
        }),
      ).rejects.toThrow(first)
      expect(String(later)).toMatch(first)
    })

    /**
     * Two transactions take the same two locks in opposite order, so the server
     * ends one of them with a deadlock, which is safe to retry. Both do the
     * `rest` of their work without looking whether they got the second lock.
     */
    const deadlock = async (client: GraphClient, rest: (run: RunFn) => Promise<unknown>) => {
      const keys = ['test-lock-a', 'test-lock-b']
      await client.transaction(async (run) => {
        for (const k of keys) void run(`MERGE (n:GraphTest {k: $k}) SET n.n = 0`, { k })
      })
      let attempts = 0
      let arrived = 0
      let bothHoldALock = () => {}
      const locked = new Promise<void>((resolve) => {
        bothHoldALock = resolve
      })
      const countUp = ([held, wanted]: string[]) =>
        client.transaction(async (run) => {
          attempts += 1
          await run(`MATCH (n:GraphTest {k: $k}) SET n.n = n.n + 1`, { k: held })
          arrived += 1
          if (arrived === 2) bothHoldALock()
          await locked
          void run(`MATCH (n:GraphTest {k: $k}) SET n.n = n.n + 1`, { k: wanted })
          await rest(run)
        })
      await Promise.all([countUp(keys), countUp([...keys].reverse())])
      const rows = await client.read(`MATCH (n:GraphTest) WHERE n.k IN $keys RETURN n.n AS n`, { keys })
      return { attempts, counted: rows.map((row) => row.n) }
    }

    it('are all sent again when the server asks for a retry, though the caller did not look', async () => {
      expect(await deadlock(graph, async () => {})).toEqual({ attempts: 3, counted: [2, 2] })
    }, 30_000)

    // The pause ends while the driver resets the connection after the deadlock.
    it('are all sent again when the driver refuses the next one before it reports the failure', async () => {
      const delayMs = 50
      await throughRelay(delayMs, async (client) => {
        const outcome = await deadlock(client, async (run) => {
          await new Promise((resolve) => setTimeout(resolve, 3 * delayMs))
          await run(`RETURN 1 AS n`)
        })
        expect(outcome).toEqual({ attempts: 3, counted: [2, 2] })
      })
    }, 30_000)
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

  describe('statements a transaction issues without waiting', () => {
    const neptune = () => createGraphClient({ mode: 'neptune', uri: 'https://cluster.example.com:8182' })
    const sent = () =>
      fetchMock.mock.calls.map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { query: string }).query)
    /** Each request waits until the test answers it. */
    const answerByHand = () => {
      const open: ((response: unknown) => void)[] = []
      fetchMock.mockImplementation(() => new Promise((resolve) => open.push(resolve)))
      const next = async () => {
        await vi.waitFor(() => expect(open).not.toHaveLength(0))
        return open.shift()!
      }
      return {
        rows: async (results: unknown[]) => (await next())({ ok: true, json: async () => ({ results }) }),
        refuse: async (text: string) => (await next())({ ok: false, status: 400, text: async () => text }),
      }
    }

    it('go out one at a time, in the order they were issued', async () => {
      const answer = answerByHand()
      const done = neptune().transaction(async (run) => {
        void run('ONE')
        void run('TWO')
        return run('THREE')
      })
      await answer.rows([])
      await vi.waitFor(() => expect(sent()).toEqual(['ONE', 'TWO']))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sent()).toEqual(['ONE', 'TWO'])
      await answer.rows([])
      await answer.rows([{ n: 3 }])
      expect(await done).toEqual([{ n: 3 }])
    })

    it('are answered before the transaction ends', async () => {
      const answer = answerByHand()
      let ended = false
      const done = neptune()
        .transaction(async (run) => {
          void run('ONE')
          return 'returned at once'
        })
        .finally(() => {
          ended = true
        })
      await vi.waitFor(() => expect(sent()).toEqual(['ONE']))
      expect(ended).toBe(false)
      await answer.rows([])
      expect(await done).toBe('returned at once')
    })

    it('stop at the first that fails, whose error the transaction rejects with', async () => {
      const answer = answerByHand()
      const later: unknown[] = []
      const done = neptune().transaction(async (run) => {
        void run('ONE')
        void run('TWO')
        void run('THREE').catch((err: unknown) => later.push(err))
        return 'returned at once'
      })
      const outcome = expect(done).rejects.toThrow(/neptune openCypher 400: malformed/)
      await answer.rows([])
      await answer.refuse('malformed')
      await outcome
      expect(sent()).toEqual(['ONE', 'TWO'])
      expect(later.map(String)).toEqual([expect.stringMatching(/neptune openCypher 400: malformed/)])
    })

    it('do not hide the error of the work itself, and are over when it is reported', async () => {
      const answer = answerByHand()
      const done = neptune().transaction(async (run) => {
        void run('ONE')
        throw new Error('abort')
      })
      const outcome = expect(done).rejects.toThrow('abort')
      await answer.refuse('malformed')
      await outcome
      expect(sent()).toEqual(['ONE'])
    })

    it('are refused once the transaction has ended', async () => {
      let kept: RunFn | undefined
      await neptune().transaction(async (run) => {
        kept = run
      })
      await expect(kept!('ONE')).rejects.toThrow(/after its transaction had ended/)
      expect(sent()).toEqual([])
    })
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
