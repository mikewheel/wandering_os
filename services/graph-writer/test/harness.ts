import { execSync } from 'node:child_process'
import { Neo4jContainer, type StartedNeo4jContainer } from '@testcontainers/neo4j'
import {
  createGraphClient,
  createLogger,
  createMemoryRevisionStore,
  newSeq,
  oneAtATime,
  runTransactionWork,
  type Envelope,
  type GraphClient,
  type RunFn,
} from '@wos/shared'
import { createGraphWriterHandler, type GraphWriterPorts } from '../src/handler.js'
import { createMemoryWriterLedger } from '../src/ledger.js'
import type { TripState, WriterPorts } from '../src/writer.js'

export const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

export interface Harness {
  graph: GraphClient
  /** Undefined when WOS_GRAPH_URI names the graph. */
  container: StartedNeo4jContainer | undefined
  makePorts: () => WriterPorts & { botJobs: Envelope[]; ledger: ReturnType<typeof createMemoryWriterLedger> }
  stop: () => Promise<void>
}

/**
 * Integration harness (PRD §6.2 dialect note): a real always-on Cypher engine.
 * Locally + CI this is a Neo4j 5 container; set WOS_GRAPH_URI/USER/PASSWORD to
 * point at an external instance instead. `stop` then removes the `test-` trips
 * and the events that were written through `graph`.
 */
export async function startHarness(): Promise<Harness> {
  let container: StartedNeo4jContainer | undefined
  let uri = process.env.WOS_GRAPH_URI
  let password = process.env.WOS_GRAPH_PASSWORD ?? 'wanderingos'
  const user = process.env.WOS_GRAPH_USER ?? 'neo4j'
  if (!uri) {
    container = await new Neo4jContainer('neo4j:5').withPassword('wanderingos').start()
    uri = container.getBoltUri()
    password = container.getPassword()
  }
  const client = createGraphClient({ mode: 'aura', uri, user, password })
  // a statement that creates a trip or an event names it in `tripId` or `eventId`
  const trips = new Set<string>()
  const events = new Set<string>()
  const graph: GraphClient = {
    read: (cypher, params) => client.read(cypher, params),
    transaction: (work) =>
      client.transaction((run) =>
        work((cypher, params) => {
          if (typeof params?.tripId === 'string' && params.tripId.startsWith('test-')) trips.add(params.tripId)
          if (typeof params?.eventId === 'string') events.add(params.eventId)
          return run(cypher, params)
        }),
      ),
    close: () => client.close(),
  }

  return {
    graph,
    container,
    makePorts: () => {
      const botJobs: Envelope[] = []
      const ledger = createMemoryWriterLedger()
      return {
        graph,
        ledger,
        revisions: createMemoryRevisionStore(),
        botJobs,
        produceBotJob: async (envelope: Envelope) => {
          botJobs.push(envelope)
        },
      }
    },
    stop: async () => {
      if (!container) await remove(client, [...trips], [...events])
      await client.close()
      await container?.stop()
    },
  }
}

async function remove(graph: GraphClient, trips: string[], events: string[]): Promise<void> {
  await graph.transaction(async (run) => {
    void run(
      `MATCH (t:Trip) WHERE t.tripId IN $trips
       OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n) DETACH DELETE n, t`,
      { trips },
    )
    // of a trip whose node a test deleted, and of no trip
    void run(`MATCH (d:Day) WHERE split(d.key, '#')[0] IN $trips DETACH DELETE d`, { trips })
    void run(`MATCH (e:Event) WHERE e.eventId IN $events DETACH DELETE e`, { events })
  })
}

/** What a trigger hands the Lambda for one batch: the envelopes as consecutive records of one partition. */
export const kafkaBatch = (envelopes: Envelope[], topic = 'wos.events.v1') => ({
  records: {
    [`${topic}-0`]: envelopes.map((envelope, offset) => ({
      topic,
      partition: 0,
      offset,
      timestamp: 0,
      timestampType: 'CREATE_TIME',
      key: Buffer.from(envelope.tripId ?? envelope.eventId).toString('base64'),
      value: Buffer.from(JSON.stringify(envelope)).toString('base64'),
      headers: [],
    })),
  },
})

/** Run the envelopes through the handler in batches of `size`; returns its `processed` lines and the ids it forwards. */
export async function deliverInBatches(ports: GraphWriterPorts, envelopes: Envelope[], size: number) {
  const processed: Record<string, unknown>[] = []
  const forwarded: string[] = []
  const handler = createGraphWriterHandler({
    ports,
    forward: async (records) => {
      forwarded.push(...records.map((record) => (JSON.parse(record.value) as Envelope).eventId))
    },
    log: createLogger('graph-writer', (line) => {
      const fields = JSON.parse(line) as Record<string, unknown>
      if (fields.msg === 'processed') processed.push(fields)
    }),
  })
  for (let from = 0; from < envelopes.length; from += size) {
    await handler(kafkaBatch(envelopes.slice(from, from + size)))
  }
  return { processed, forwarded }
}

/**
 * Answers for a graph that stands in for the database: an event's neighbours
 * (src/chains.ts), among the events stored before, and no rows for any other
 * statement.
 */
export function standInAnswers(): (
  cypher: string,
  params?: Record<string, unknown>,
) => Record<string, unknown>[] {
  const stored = new Map<string, Record<string, unknown>>()
  const byTime = (a: Record<string, unknown>, b: Record<string, unknown>): number =>
    (a.t as number) - (b.t as number) || (a.seq as string).localeCompare(b.seq as string)
  return (cypher, params = {}) => {
    const { eventId, tripId, props } = params as { eventId: string; tripId: string; props?: object }
    if (props) stored.set(eventId, { ...props })
    if (cypher.includes('MERGE (t)-[:INCLUDES]->(e)')) stored.get(eventId)!.tripId = tripId
    if (!cypher.includes('a.eventId <> $eventId')) return []
    const side = cypher.includes('a.t < $t') ? -1 : 1
    return [...stored.values()]
      .filter((a) => a.tripId === tripId && a.eventId !== eventId && a.type !== 'stay')
      .filter((a) => !cypher.includes('a:Geo') || a.lat !== undefined)
      .filter((a) => side * byTime(a, params) > 0)
      .sort((a, b) => side * byTime(a, b))
      .slice(0, 1)
  }
}

/**
 * A graph a long way off, with the answers of `standInAnswers`. It keeps the
 * statements and counts the round trips: statements issued without waiting are
 * answered together, and BEGIN and COMMIT take one each.
 */
export function distantGraph(): {
  graph: GraphClient
  roundTrips: () => number
  statements: string[]
} {
  let roundTrips = 0
  const statements: string[] = []
  const rowsFor = standInAnswers()
  let unanswered: (() => void)[] = []
  const answer = () => {
    roundTrips += 1
    const arrived = unanswered
    unanswered = []
    for (const resolve of arrived) resolve()
  }
  const run: RunFn = (cypher, params) =>
    new Promise((resolve) => {
      statements.push(cypher)
      const rows = rowsFor(cypher, params)
      if (unanswered.length === 0) setImmediate(answer)
      unanswered.push(() => resolve(rows))
    })
  return {
    graph: {
      read: run,
      transaction: async (work) => {
        await run('BEGIN')
        const result = await runTransactionWork(run, work)
        await run('COMMIT')
        return result
      },
      close: async () => {},
    },
    roundTrips: () => roundTrips,
    statements,
  }
}

/**
 * The harness graph with every statement committed on its own, as Neptune does
 * (shared/src/graph.ts). It fails once `limit` statements have run, which
 * leaves the graph as a Lambda that dies at that point does.
 */
export function statementByStatement(
  graph: GraphClient,
  limit = Infinity,
): { graph: GraphClient; statements: () => number } {
  let count = 0
  const send: RunFn = async (cypher, params) => {
    const rows = await graph.transaction((run) => run(cypher, params))
    count += 1
    if (count >= limit) throw new Error('cut short')
    return rows
  }
  return {
    graph: {
      read: graph.read,
      transaction: (work) => runTransactionWork(oneAtATime(send), work),
      close: () => graph.close(),
    },
    statements: () => count,
  }
}

export interface TripGraph {
  nodes: { id: string; labels: string[]; props: Record<string, unknown> }[]
  edges: { from: string; type: string; to: string; props: Record<string, unknown> }[]
}

/** A trip's whole graph: its nodes with their labels and properties, and every edge out of them with its own. */
export async function readGraph(graph: GraphClient, tripId: string): Promise<TripGraph> {
  const nodesOfTrip = `MATCH (:Trip {tripId:$tripId})-[:INCLUDES|COVERS*0..1]->(n) WITH DISTINCT n`
  const id = (node: string) => `coalesce(${node}.eventId, ${node}.key, ${node}.tripId)`
  const nodes = (await graph.read(
    `${nodesOfTrip} RETURN ${id('n')} AS id, labels(n) AS labels, properties(n) AS props ORDER BY id`,
    { tripId },
  )) as unknown as TripGraph['nodes']
  const edges = (await graph.read(
    `${nodesOfTrip} MATCH (n)-[r]->(m)
     RETURN ${id('n')} AS from, type(r) AS type, ${id('m')} AS to, properties(r) AS props
     ORDER BY from, type, to`,
    { tripId },
  )) as unknown as TripGraph['edges']
  return { nodes: nodes.map((node) => ({ ...node, labels: [...node.labels].sort() })), edges }
}

/**
 * What `just replay --reset` does to the ledger before it reads the archive:
 * the trip's chain positions and the counts go.
 */
export async function forgetPositions(
  ports: ReturnType<Harness['makePorts']>,
  tripId: string,
): Promise<void> {
  const state = await ports.ledger.getTripState(tripId)
  ports.ledger.counts.clear()
  const kept = Object.entries(state ?? { tripId }).filter(
    ([key]) => !/^(first|last)(Event|Geo)/.test(key),
  )
  ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)
}

/** All that `just replay --reset` does to the ledger before it sends a trip again: the graphed markers go too. */
export async function resetForReplay(
  ports: ReturnType<Harness['makePorts']>,
  tripId: string,
): Promise<void> {
  await forgetPositions(ports, tripId)
  ports.ledger.graphed.clear()
}

let seqCounter = 0

/** Envelope factory: monotonically-increasing seq mimics receipt order. */
export function makeEnvelope(partial: Partial<Envelope> & { eventId: string }): Envelope {
  seqCounter += 1
  return {
    schema: 1,
    type: 'note',
    createdAt: '2026-06-03T18:00:00.000Z',
    tzOffsetMin: -420,
    tripId: null,
    streamSessionId: null,
    text: null,
    meta: {},
    seq: newSeq(1_751_500_000_000 + seqCounter * 1000),
    receivedAt: '2026-07-02T09:00:00.000Z',
    ...partial,
  }
}

export const eid = (n: number): string =>
  `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`

/** Deterministic PRNG (mulberry32) for seeded shuffles. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffled<T>(items: T[], random: () => number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
  }
  return copy
}
