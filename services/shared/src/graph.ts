import neo4j, { type Driver } from 'neo4j-driver'
import { SignatureV4 } from '@aws-sdk/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'
import { HttpRequest } from '@smithy/protocol-http'

export type GraphMode = 'aura' | 'neptune'

export interface GraphConfig {
  mode: GraphMode
  /** aura: bolt/neo4j(+s) URI · neptune: https://<cluster>:8182 */
  uri: string
  user?: string
  password?: string
  region?: string
  database?: string
}

/**
 * Graph provider is decision D-3 (PRD §16.2): AuraDB (full Cypher via
 * neo4j-driver) is the default; Neptune (openCypher HTTPS + SigV4) is the
 * stay-in-AWS alternative. Everything goes through this client — queries must
 * stay inside the openCypher common subset (no APOC).
 */
export function graphConfigFromEnv(env: Record<string, string | undefined> = process.env): GraphConfig {
  const mode = (env.WOS_GRAPH_MODE ?? 'aura') as GraphMode
  if (mode === 'aura') {
    const uri = env.WOS_GRAPH_URI
    if (!uri) throw new Error('WOS_GRAPH_URI is not set (neo4j+s://… for Aura, bolt://… locally)')
    return {
      mode,
      uri,
      user: env.WOS_GRAPH_USER ?? 'neo4j',
      password: env.WOS_GRAPH_PASSWORD ?? '',
      database: env.WOS_GRAPH_DATABASE,
    }
  }
  if (mode === 'neptune') {
    const uri = env.WOS_NEPTUNE_ENDPOINT
    if (!uri) throw new Error('WOS_NEPTUNE_ENDPOINT is not set (https://<cluster>:8182)')
    return { mode, uri, region: env.AWS_REGION ?? 'us-east-1' }
  }
  throw new Error(`WOS_GRAPH_MODE must be aura|neptune, got ${mode as string}`)
}

export interface GraphClientOptions {
  /**
   * How long to try to reach the server, in milliseconds (aura only). It
   * limits each attempt to connect and the time in which a call is tried
   * again. The last try can start a few seconds after that. A query that was
   * sent is not cut short, also when the server has gone silent. Without the
   * option, a call waits for 30 seconds or more.
   */
  giveUpAfterMs?: number
}

export type RunFn = (
  cypher: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>[]>

export interface GraphClient {
  /** Read-only query. Aura runs it inside executeRead — the server itself rejects writes (PRD §7.1). */
  read: RunFn
  /**
   * A unit of graph work. Aura: one managed write transaction (atomic), run
   * again from the start when the server asks for a retry.
   * Neptune: sequential autocommit statements — atomicity is per statement;
   * safe here because the partition key makes each trip single-writer.
   *
   * Statements run in the order they were issued, each after the one before
   * has finished, whether or not the caller awaits them. On Aura the ones
   * issued without waiting share a round trip. The transaction ends when all of
   * them are answered. After one fails the later ones do not run, and they and
   * the transaction reject with its error.
   */
  transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/**
 * Run the work of one transaction, and settle once every statement it issued
 * has settled. The first statement to fail decides the error, so that the
 * driver sees a failure the caller did not look at, and can tell whether a
 * retry may help. `send` has to run the statements in the order it gets them.
 *
 * A statement that fails waits for those before it, because the driver reports
 * a failure late. It resets the connection first, which takes a round trip, and
 * meanwhile refuses further statements at once, with an error of its own that
 * it does not retry.
 */
export async function runTransactionWork<T>(
  send: RunFn,
  work: (run: RunFn) => Promise<T>,
): Promise<T> {
  let settled: Promise<void> = Promise.resolve() // resolves once every statement issued so far has settled
  let failure: { cause: unknown } | undefined
  let ended = false
  const run: RunFn = (cypher, params) => {
    if (ended) return Promise.reject(new Error('statement issued after its transaction had ended'))
    const earlier = settled
    const sent = failure ? Promise.reject(failure.cause) : send(cypher, params)
    const rows = sent.catch(async (cause: unknown) => {
      await earlier
      failure ??= { cause }
      throw failure.cause
    })
    settled = Promise.allSettled([earlier, rows]).then(() => {})
    return rows
  }
  let result: T | undefined
  try {
    result = await work(run)
  } catch (cause) {
    failure ??= { cause }
  }
  let awaited: Promise<void>
  do {
    awaited = settled
    await awaited
  } while (awaited !== settled)
  ended = true
  if (failure) throw failure.cause
  return result as T
}

/** Starts each statement after the one before has succeeded; once one fails, the rest fail with it, unsent. */
export function oneAtATime(send: RunFn): RunFn {
  let last: Promise<unknown> = Promise.resolve()
  return (cypher, params) => {
    const rows = last.then(() => send(cypher, params))
    last = rows
    return rows
  }
}

class AuraClient implements GraphClient {
  private driver: Driver
  private database?: string

  constructor(config: GraphConfig, { giveUpAfterMs }: GraphClientOptions) {
    this.driver = neo4j.driver(
      config.uri,
      neo4j.auth.basic(config.user ?? 'neo4j', config.password ?? ''),
      {
        disableLosslessIntegers: true,
        // All rows at once: a result fetched in parts is still open when the next statement runs.
        fetchSize: -1,
        ...(giveUpAfterMs === undefined
          ? {}
          : {
              connectionTimeout: giveUpAfterMs,
              connectionAcquisitionTimeout: giveUpAfterMs,
              maxTransactionRetryTime: giveUpAfterMs,
            }),
      },
    )
    this.database = config.database
  }

  read: RunFn = async (cypher, params) => {
    const session = this.driver.session({ database: this.database })
    try {
      const result = await session.executeRead((tx) => tx.run(cypher, params ?? {}))
      return result.records.map((record) => record.toObject() as Record<string, unknown>)
    } finally {
      await session.close()
    }
  }

  async transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T> {
    const session = this.driver.session({ database: this.database })
    try {
      return await session.executeWrite((tx) =>
        // tx.run sends a statement without waiting for the answer to the one before.
        runTransactionWork(async (cypher, params) => {
          const result = await tx.run(cypher, params ?? {})
          return result.records.map((record) => record.toObject() as Record<string, unknown>)
        }, fn),
      )
    } finally {
      await session.close()
    }
  }

  async close(): Promise<void> {
    await this.driver.close()
  }
}

class NeptuneClient implements GraphClient {
  constructor(private config: GraphConfig) {}

  private async execute(cypher: string, params?: Record<string, unknown>) {
    const url = new URL('/openCypher', this.config.uri)
    const body = JSON.stringify({ query: cypher, parameters: params ?? {} })
    const request = new HttpRequest({
      method: 'POST',
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 8182,
      path: url.pathname,
      headers: {
        'content-type': 'application/json',
        host: url.port ? `${url.hostname}:${url.port}` : url.hostname,
      },
      body,
    })
    const signer = new SignatureV4({
      service: 'neptune-db',
      region: this.config.region ?? 'us-east-1',
      credentials: async () => ({
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
        sessionToken: process.env.AWS_SESSION_TOKEN,
      }),
      sha256: Sha256,
    })
    const signed = await signer.sign(request)
    const response = await fetch(`${url.origin}${url.pathname}`, {
      method: 'POST',
      headers: signed.headers,
      body,
    })
    if (!response.ok) {
      throw new Error(`neptune openCypher ${response.status}: ${await response.text()}`)
    }
    const payload = (await response.json()) as { results: Record<string, unknown>[] }
    return payload.results ?? []
  }

  read: RunFn = (cypher, params) => this.execute(cypher, params)

  async transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T> {
    return runTransactionWork(
      oneAtATime((cypher, params) => this.execute(cypher, params)),
      fn,
    )
  }

  async close(): Promise<void> {
    // stateless HTTPS — nothing to close
  }
}

export function createGraphClient(config: GraphConfig, options: GraphClientOptions = {}): GraphClient {
  return config.mode === 'aura' ? new AuraClient(config, options) : new NeptuneClient(config)
}
