import { describe, expect, it } from 'vitest'
import { createMemoryRevisionStore, type Envelope, type PrivacyZone } from '@wos/shared'
import { dataKeyFor, publishTrip, type PublishPorts } from '../src/core.js'
import { dataJsonSchema } from '../src/schema.js'
import { buildSnapshotFromEnvelopes, createArchiveTripSource, type TripSource } from '../src/source.js'
import { at, eid, makeEnvelope, memoryWebWriter, type MemoryWebWriter } from './helpers.js'

/**
 * Flink's stays go to the graph, and the archive has none of them. A page that
 * is rebuilt from the archive, as for an edit made while the graph is paused,
 * keeps the stays it shows.
 */

const TRIP = 'test-archive-stays'
const HARBOR = { lat: 44.3876, lon: -68.2039 }
const PIER = { lat: 44.391, lon: -68.209 }

const event = (n: number, type: Envelope['type'], sec: number, meta: Envelope['meta'] = {}) =>
  makeEnvelope({ eventId: eid(n), type, tripId: TRIP, text: `event ${n}`, createdAt: at(sec), meta })
const stay = (n: number, start: number, end: number, place: typeof HARBOR) =>
  event(n, 'stay', start, { ...place, start: at(start), end: at(end), durationMin: (end - start) / 60 })

const events = [
  event(1, 'trip_start', 0),
  event(2, 'location', 60, HARBOR),
  event(3, 'note', 90),
  event(4, 'location', 1000, PIER),
]
const atHarbor = stay(5, 30, 630, HARBOR)
const atPier = stay(6, 900, 1500, PIER)

/** The graph, or what a test has it hold. */
const graphOf = (held: Envelope[]): TripSource => ({ load: async () => buildSnapshotFromEnvelopes(TRIP, held) })
const archiveOf = (held: Envelope[]): TripSource => {
  const objects = new Map(held.map((env) => [`events/${env.eventId}/event.json`, JSON.stringify(env)]))
  return createArchiveTripSource({
    async *listEventKeys() {
      yield* objects.keys()
    },
    get: async (key) => objects.get(key)!,
  })
}

const publish = async (writer: MemoryWebWriter, source: TripSource, over: Partial<PublishPorts> = {}) => {
  const assets = { publishPhoto: async () => null }
  await publishTrip(TRIP, { source, loadZones: async () => [], assets, writer, ...over })
  return dataJsonSchema.parse(writer.files.get(dataKeyFor(TRIP)))
}

/** A page built from the graph with both stays, and its writer. */
const publishedPage = async () => {
  const writer = memoryWebWriter()
  const page = await publish(writer, graphOf([...events, atHarbor, atPier]))
  expect(page.stays.map((shown) => shown.start)).toEqual([at(30), at(900)])
  return { writer, page }
}

describe('a page rebuilt from the archive', () => {
  it('keeps the stays it shows, however often it is rebuilt', async () => {
    const { writer, page } = await publishedPage()
    expect(await publish(writer, archiveOf(events))).toEqual(page)
    expect(await publish(writer, archiveOf(events))).toEqual(page)
  })

  it('loses the stay around a deleted fix', async () => {
    const { writer, page } = await publishedPage()
    const revisions = createMemoryRevisionStore()
    await revisions.record(event(9, 'event_delete', 2000, { targetEventId: eid(2) }), {
      t: Date.parse(at(60)),
      located: true,
    })
    const rebuilt = await publish(writer, archiveOf(events), { loadRevisions: (tripId) => revisions.list(tripId) })
    expect(rebuilt.stays).toEqual([page.stays[1]])
    // the fix and the stay around it are gone
    expect(rebuilt.trip.stats.events).toBe(page.trip.stats.events - 2)
  })

  it('loses it without a ledger too, by the delete in the archive', async () => {
    // `just publish --from-archive` without WOS_LEDGER_TABLE
    const { writer, page } = await publishedPage()
    const deletion = event(9, 'event_delete', 2000, { targetEventId: eid(2) })
    const rebuilt = await publish(writer, archiveOf([...events, deletion]))
    expect(rebuilt.stays).toEqual([page.stays[1]])
    expect(rebuilt.trip.stats.events).toBe(page.trip.stats.events - 2)
  })

  it('loses a stay inside a privacy zone added since', async () => {
    const { writer, page } = await publishedPage()
    const zone: PrivacyZone = { id: 'z', name: 'hotel', kind: 'lodging', center: HARBOR, radiusM: 100 }
    const rebuilt = await publish(writer, archiveOf(events), { loadZones: async () => [zone] })
    expect(rebuilt.stays).toEqual([page.stays[1]])
  })

  it('shows a stay that the archive does hold once', async () => {
    const { writer, page } = await publishedPage()
    expect(await publish(writer, archiveOf([...events, atPier]))).toEqual(page)
  })

  it('has none when it is the first, or when the stored page cannot be read', async () => {
    const writer = memoryWebWriter()
    expect((await publish(writer, archiveOf(events))).stays).toEqual([])
    writer.files.set(dataKeyFor(TRIP), { stays: 'unreadable' })
    expect((await publish(writer, archiveOf(events))).stays).toEqual([])
  })
})

it('a page rebuilt from the graph has the stays of the graph alone', async () => {
  const { writer, page } = await publishedPage()
  expect((await publish(writer, graphOf([...events, atPier]))).stays).toEqual([page.stays[1]])
})
