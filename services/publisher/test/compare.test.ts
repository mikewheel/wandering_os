import { describe, expect, it } from 'vitest'
import { createLogger, createMemoryRevisionStore, type Envelope } from '@wos/shared'
import { createComparingStraySource, createComparingTripSource } from '../src/compare.js'
import {
  TripNotFoundError,
  buildSnapshotFromEnvelopes,
  strayEventsFromEnvelopes,
  type LoadedStrays,
  type StraySource,
  type TripSnapshot,
  type TripSource,
} from '../src/source.js'
import { at, eid, makeEnvelope } from './helpers.js'

/**
 * A page that was built from the archive takes its events from the graph
 * again once the graph has all of them. After an outage longer than the
 * graph-writer's retries it lacks some until a replay.
 */

const TRIP = 'test-compared-1'

const PLACE = { lat: 44.3876, lon: -68.2039 }
const KINDS = {
  'a note': { type: 'note', text: 'coffee' },
  'a point of the route': { type: 'location_stream', meta: PLACE },
  'a sensor reading': { type: 'sensor_snapshot', meta: { steps: 12 } },
  'the end of the trip': { type: 'trip_end' },
} satisfies Record<string, Partial<Envelope>>

/** What a graph and an archive hold: events, and the edits and deletes they have applied. */
interface Held {
  graph: Envelope[] | Error
  archive: Envelope[] | Error
  /** edits and deletes in the ledger, which has them before both */
  ledger?: Envelope[]
}

/** Loads the events of a trip, or those outside every trip, and says how. */
async function load({ graph, archive, ledger = [] }: Held, tripId: string | null) {
  const revisions = createMemoryRevisionStore()
  for (const env of ledger) await revisions.record(env)
  const warnings: Record<string, unknown>[] = []
  const log = createLogger('publisher', (line) => warnings.push(JSON.parse(line) as Record<string, unknown>))
  const reads = { graph: 0, archive: 0 }
  const held = (name: 'graph' | 'archive'): Envelope[] => {
    reads[name] += 1
    const events = { graph, archive }[name]
    if (events instanceof Error) throw events
    return events
  }
  const trips = (name: 'graph' | 'archive'): TripSource => ({
    load: async (id) => ({
      ...buildSnapshotFromEnvelopes(id, held(name)),
      ...(name === 'archive' ? { staysIncomplete: true } : {}),
    }),
  })
  const strays = (name: 'graph' | 'archive'): StraySource => ({
    loadStrays: async () => ({ strays: strayEventsFromEnvelopes(held(name)) }),
  })
  const loaded: TripSnapshot | LoadedStrays =
    tripId === null
      ? await createComparingStraySource(strays('graph'), strays('archive'), revisions.list, log).loadStrays()
      : await createComparingTripSource(trips('graph'), trips('archive'), revisions.list, log).load(tripId)
  const ids =
    'strays' in loaded
      ? loaded.strays.map(({ id }) => id)
      : [...loaded.track, ...loaded.events, ...loaded.others].map(({ id }) => id)
  return {
    ids: [...new Set(ids)].sort(),
    fromFallback: loaded.fromFallback,
    reads,
    warnings: warnings.map(({ msg, tripId, missing }) => ({ msg, tripId, missing })),
  }
}

describe.each([
  ['a trip', TRIP, 'trip'],
  ['the homepage strays', null, 'stray'],
])('%s, compared', (_, tripId, name) => {
  const event = (n: number, over: Partial<Envelope> = {}): Envelope =>
    makeEnvelope({ eventId: eid(n), tripId, text: `note ${n}`, createdAt: at(n * 60), ...over })
  const removalOf = (n: number): Envelope =>
    event(50 + n, { type: 'event_delete', text: null, meta: { targetEventId: eid(n) } })
  const lacking = (missing: number) => ({
    msg: `primary ${name} source lacks archived events — falling back to the S3 archive`,
    ...(tripId === null ? {} : { tripId }),
    missing,
  })
  const both = [event(1), event(2)]

  it.each<[string, Envelope[], Envelope[]]>([
    ['has the same events', both, both],
    ['has events that the archiver has yet to store', [...both, event(3)], both],
  ])('comes from the graph when the graph %s', async (_, graph, archive) => {
    expect(await load({ graph, archive }, tripId)).toEqual({
      ids: graph.map((env) => env.eventId),
      fromFallback: undefined,
      reads: { graph: 1, archive: 1 },
      warnings: [],
    })
  })

  it('comes from the archive, and is complete, when only the graph lacks events', async () => {
    const archive = [...both, event(3), event(4)]
    expect(await load({ graph: both, archive }, tripId)).toEqual({
      ids: archive.map((env) => env.eventId),
      fromFallback: undefined,
      reads: { graph: 1, archive: 1 },
      warnings: [lacking(2)],
    })
  })

  it('comes from the archive, and is behind, when each lacks an event of the other', async () => {
    const loaded = await load({ graph: [...both, event(4)], archive: [...both, event(3)] }, tripId)
    expect(loaded).toMatchObject({
      ids: [eid(1), eid(2), eid(3)],
      fromFallback: true,
      warnings: [lacking(1)],
    })
  })

  it('is complete from the archive when the graph has only a deleted event more', async () => {
    const removal = removalOf(2)
    const loaded = await load(
      { graph: both, archive: [...both, event(3), removal], ledger: [removal] },
      tripId,
    )
    expect(loaded).toMatchObject({ ids: [eid(1), eid(3)], fromFallback: undefined, warnings: [lacking(1)] })
  })

  it('comes from the graph when it lacks only an event that the ledger has as deleted', async () => {
    const loaded = await load({ graph: [event(1)], archive: both, ledger: [removalOf(2)] }, tripId)
    expect(loaded).toMatchObject({ ids: [eid(1)], fromFallback: undefined, warnings: [] })
  })

  it('comes from the archive, read once, when the graph does not answer', async () => {
    const loaded = await load({ graph: new Error('ServiceUnavailable'), archive: both }, tripId)
    expect(loaded).toMatchObject({
      ids: [eid(1), eid(2)],
      fromFallback: true,
      reads: { graph: 1, archive: 1 },
      warnings: [{ msg: `primary ${name} source failed — falling back to the S3 archive` }],
    })
  })

  it('fails when the archive cannot be read, although the graph answered', async () => {
    await expect(load({ graph: both, archive: new Error('access denied') }, tripId)).rejects.toThrow('access denied')
  })
})

describe('the comparison of a trip', () => {
  const start = makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Maine', createdAt: at(0) })

  it.each(Object.entries(KINDS))('comes from the archive when the graph lacks only %s', async (_, kind) => {
    const lost = makeEnvelope({ eventId: eid(2), tripId: TRIP, createdAt: at(60), ...kind })
    const loaded = await load({ graph: [start], archive: [start, lost] }, TRIP)
    expect(loaded).toMatchObject({ ids: [eid(1), eid(2)], fromFallback: undefined })
  })

  it('comes from the archive, read once, and is complete when the graph has no such trip', async () => {
    const loaded = await load({ graph: [], archive: [start] }, TRIP)
    expect(loaded).toMatchObject({ ids: [eid(1)], fromFallback: undefined, reads: { graph: 1, archive: 1 } })
  })

  it('is not found when the archive has none of it, or its trip_delete', async () => {
    const removal = makeEnvelope({ eventId: eid(9), type: 'trip_delete', tripId: TRIP, createdAt: at(90) })
    for (const archive of [[], [start, removal]]) {
      await expect(load({ graph: [start], archive }, TRIP)).rejects.toBeInstanceOf(TripNotFoundError)
    }
  })
})
