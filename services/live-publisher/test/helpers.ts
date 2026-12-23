import {
  TOPICS,
  createLogger,
  createMemoryRevisionStore,
  newSeq,
  withheldReason,
  type Envelope,
  type PrivacyZone,
  type RevisionStore,
  type TripVisibilityState,
} from '@wos/shared'
import {
  buildSnapshotFromEnvelopes,
  strayEventsFromEnvelopes,
  type PublishPorts,
  type PublishedAsset,
} from '@wos/publisher'
import { createMemoryMarkerStore } from '../src/markers.js'
import type { LivePublisherDeps } from '../src/live.js'

let seqCounter = 0

export function makeEnvelope(partial: Partial<Envelope> & { eventId: string }): Envelope {
  seqCounter += 1
  return {
    schema: 1,
    type: 'note',
    createdAt: '2026-07-02T15:05:00.000Z',
    tzOffsetMin: -420,
    tripId: null,
    streamSessionId: null,
    text: null,
    meta: {},
    seq: newSeq(1_751_500_000_000 + seqCounter * 1000),
    receivedAt: '2026-07-02T15:05:01.000Z',
    ...partial,
  }
}

export const eid = (n: number): string =>
  `0197ec00-0000-4000-8000-${String(n).padStart(12, '0')}`

export const at = (sec: number, base = Date.parse('2026-07-02T15:05:00.000Z')): string =>
  new Date(base + sec * 1000).toISOString()

/** Encode messages the way a Lambda self-managed-Kafka ESM delivers them. */
export function esmEvent(
  messages: { value: unknown; topic?: string }[],
): { records: Record<string, unknown[]> } {
  const records: Record<string, { topic: string; partition: number; offset: number; timestamp: number; key: null; value: string; headers: never[] }[]> = {}
  messages.forEach((message, i) => {
    const topic = message.topic ?? TOPICS.graphed
    const key = `${topic}-0`
    records[key] ??= []
    records[key].push({
      topic,
      partition: 0,
      offset: i,
      timestamp: 0,
      key: null,
      value: Buffer.from(JSON.stringify(message.value)).toString('base64'),
      headers: [],
    })
  })
  return { records }
}

/** The fields of a `TRIP#<id>/STATE` row that the live path reads. */
export type FakeTripState = TripVisibilityState & { startedAt?: string }

export interface FakeWorld {
  deps: LivePublisherDeps
  /** what the graph "contains" — the fake source snapshots this on every load */
  store: Envelope[]
  zones: PrivacyZone[]
  /** ledger visibility overlay — tripIds in here read as 'hidden' */
  hidden: Set<string>
  /**
   * The ledger's `TRIP#<id>/STATE` rows, written before the event reaches
   * Kafka. The shared rule reads them for the hold. With `states` given, a
   * trip counts as started only once its row has `startedAt`; without it,
   * the handler has no `tripStarted` dependency.
   */
  states: Map<string, FakeTripState>
  writer: PublishPorts['writer'] & {
    puts: { key: string; body: unknown; cacheControl: string }[]
    deletes: string[]
    files: Map<string, unknown>
  }
  markers: ReturnType<typeof createMemoryMarkerStore>
  clock: { now: number; advanceSec(sec: number): void }
  /** the ledger's edits and deletes, written before the event reaches Kafka */
  revisions: RevisionStore
  invalidations: { path: string; reference: string }[]
  /** the handler's log lines, parsed */
  logs: { level: string; msg: string; [field: string]: unknown }[]
  /** what the handler loaded: the trip id of each trip load, and the count of stray loads */
  loads: { trips: string[]; strays: number }
  /** loads that reject, as when neither the graph nor the archive answers */
  broken: { trips: Set<string>; strays: boolean }
  /**
   * Runs `fn` once, inside the next trip or stray load, after that load has
   * taken its snapshot of `store`: whatever `fn` does overlaps the rebuild.
   */
  duringNextLoad(fn: () => Promise<void>): void
  dataWrites(tripId: string): unknown[]
}

/** A controllable little universe: fake clock, in-memory graph/web/markers. */
export function fakeWorld(options: {
  store?: Envelope[]
  zones?: PrivacyZone[]
  hidden?: string[]
  states?: Record<string, FakeTripState>
  debounceSec?: number
  startMs?: number
} = {}): FakeWorld {
  const store = options.store ?? []
  const zones = options.zones ?? []
  const hidden = new Set(options.hidden ?? [])
  const states = new Map(Object.entries(options.states ?? {}))
  const clock = {
    now: options.startMs ?? Date.parse('2026-07-02T16:00:00.000Z'),
    advanceSec(sec: number) {
      this.now += sec * 1000
    },
  }
  const revisions = createMemoryRevisionStore()
  const puts: FakeWorld['writer']['puts'] = []
  const deletes: string[] = []
  const files = new Map<string, unknown>()
  const versions = new Map<string, number>()
  const record = (key: string, body: unknown, cacheControl: string) => {
    puts.push({ key, body: structuredClone(body), cacheControl })
    files.set(key, structuredClone(body))
    versions.set(key, (versions.get(key) ?? 0) + 1)
  }
  const writer = {
    puts,
    deletes,
    files,
    async putJson(key: string, body: unknown, cacheControl: string) {
      record(key, body, cacheControl)
    },
    async getJson(key: string) {
      const body = files.get(key)
      return body === undefined ? null : structuredClone(body)
    },
    async deletePrefix(prefix: string) {
      deletes.push(prefix)
      let removed = 0
      for (const key of [...files.keys()]) {
        if (key.startsWith(prefix)) {
          files.delete(key)
          removed += 1
        }
      }
      return removed
    },
    async deleteKeys(keys: string[]) {
      for (const key of keys) files.delete(key)
    },
    async getJsonWithEtag(key: string) {
      if (!files.has(key)) return null
      return { body: structuredClone(files.get(key)), etag: String(versions.get(key)) }
    },
    async putJsonIf(key: string, body: unknown, cacheControl: string, etag: string | null) {
      const current = files.has(key) ? String(versions.get(key)) : null
      if (current !== etag) return false
      record(key, body, cacheControl)
      return true
    },
  }
  let duringLoad: (() => Promise<void>) | undefined
  const interrupt = async (): Promise<void> => {
    const fn = duringLoad
    duringLoad = undefined
    if (fn) await fn()
  }
  const loads: FakeWorld['loads'] = { trips: [], strays: 0 }
  const broken: FakeWorld['broken'] = { trips: new Set(), strays: false }
  const publish: PublishPorts = {
    source: {
      load: async (tripId) => {
        loads.trips.push(tripId)
        if (broken.trips.has(tripId)) throw new Error(`no source could load ${tripId}`)
        const snapshot = buildSnapshotFromEnvelopes(tripId, store)
        await interrupt()
        return snapshot
      },
    },
    loadZones: async () => zones,
    assets: {
      async publishPhoto(_tripId, eventId): Promise<PublishedAsset> {
        return { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1600, h: 1067 }
      },
      // writes the files it reports, so a test can see a delete remove them
      async publishMedia(pageDir, eventId, _s3Key, kind) {
        if (kind === 'audio') {
          files.set(`${pageDir}/assets/${eventId}.m4a`, 'audio')
          return { media: { kind, src: `assets/${eventId}.m4a`, durationSec: 3.1 }, poster: null }
        }
        const poster = { src: `assets/${eventId}.jpg`, thumb: `assets/${eventId}.thumb.jpg`, w: 1280, h: 720 }
        files.set(`${pageDir}/${poster.src}`, 'jpeg')
        files.set(`${pageDir}/${poster.thumb}`, 'jpeg')
        files.set(`${pageDir}/assets/${eventId}.mp4`, 'video')
        return { media: { kind, src: `assets/${eventId}.mp4`, durationSec: 42.5, w: 1280, h: 720 }, poster }
      },
    },
    writer,
    withheldReason: async (tripId) =>
      hidden.has(tripId) ? 'hidden' : withheldReason(states.get(tripId)),
    loadRevisions: (tripId) => revisions.list(tripId),
  }
  const invalidations: FakeWorld['invalidations'] = []
  const logs: FakeWorld['logs'] = []
  const markers = createMemoryMarkerStore()
  const deps: LivePublisherDeps = {
    publish,
    strays: {
      loadStrays: async () => {
        loads.strays += 1
        if (broken.strays) throw new Error('no source could load the strays')
        const strays = strayEventsFromEnvelopes(store)
        await interrupt()
        return { strays }
      },
    },
    markers,
    invalidate: async (path, reference) => {
      invalidations.push({ path, reference })
    },
    debounceSec: options.debounceSec ?? 45,
    now: () => new Date(clock.now),
    log: createLogger('live-publisher', (line) => logs.push(JSON.parse(line))),
    ...(options.states
      ? { tripStarted: async (tripId: string) => states.get(tripId)?.startedAt !== undefined }
      : {}),
  }
  return {
    deps,
    store,
    zones,
    hidden,
    states,
    writer,
    markers,
    clock,
    revisions,
    invalidations,
    logs,
    loads,
    broken,
    duringNextLoad: (fn) => {
      duringLoad = fn
    },
    dataWrites: (tripId) => puts.filter((p) => p.key === `trips/${tripId}/data.json`).map((p) => p.body),
  }
}
