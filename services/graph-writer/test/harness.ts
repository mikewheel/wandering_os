import { execSync } from 'node:child_process'
import { Neo4jContainer, type StartedNeo4jContainer } from '@testcontainers/neo4j'
import { createGraphClient, createMemoryRevisionStore, newSeq, type Envelope, type GraphClient } from '@wos/shared'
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
  container: StartedNeo4jContainer
  makePorts: () => WriterPorts & { botJobs: Envelope[]; ledger: ReturnType<typeof createMemoryWriterLedger> }
  stop: () => Promise<void>
}

/**
 * Integration harness (PRD §6.2 dialect note): a real always-on Cypher engine.
 * Locally + CI this is a Neo4j 5 container; set WOS_GRAPH_URI/USER/PASSWORD to
 * point at an external instance instead (tripId prefix `test-` + teardown
 * still applies).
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
  const graph = createGraphClient({ mode: 'aura', uri, user, password })

  return {
    graph,
    container: container!,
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
      await graph.close()
      await container?.stop()
    },
  }
}

/**
 * What `just replay --reset` does to the ledger before it sends a trip again:
 * the graphed markers, the trip's chain positions and the counts go.
 */
export async function resetForReplay(
  ports: ReturnType<Harness['makePorts']>,
  tripId: string,
): Promise<void> {
  const state = await ports.ledger.getTripState(tripId)
  ports.ledger.graphed.clear()
  ports.ledger.counts.clear()
  const kept = Object.entries(state ?? { tripId }).filter(
    ([key]) => !/^(first|last)(Event|Geo)/.test(key),
  )
  ports.ledger.trips.set(tripId, Object.fromEntries(kept) as unknown as TripState)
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
