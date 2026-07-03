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

export type RunFn = (
  cypher: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>[]>

export interface GraphClient {
  /** Read-only query. Aura runs it inside executeRead — the server itself rejects writes (PRD §7.1). */
  read: RunFn
  /**
   * A unit of graph work. Aura: one managed write transaction (atomic).
   * Neptune: sequential autocommit statements — atomicity is per statement;
   * safe here because the partition key makes each trip single-writer.
   */
  transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T>
  close(): Promise<void>
}

class AuraClient implements GraphClient {
  private driver: Driver
  private database?: string

  constructor(config: GraphConfig) {
    this.driver = neo4j.driver(
      config.uri,
      neo4j.auth.basic(config.user ?? 'neo4j', config.password ?? ''),
      { disableLosslessIntegers: true },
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
      return await session.executeWrite(async (tx) => {
        const run: RunFn = async (cypher, params) => {
          const result = await tx.run(cypher, params ?? {})
          return result.records.map((record) => record.toObject() as Record<string, unknown>)
        }
        return fn(run)
      })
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
    return fn((cypher, params) => this.execute(cypher, params))
  }

  async close(): Promise<void> {
    // stateless HTTPS — nothing to close
  }
}

export function createGraphClient(config: GraphConfig): GraphClient {
  return config.mode === 'aura' ? new AuraClient(config) : new NeptuneClient(config)
}
