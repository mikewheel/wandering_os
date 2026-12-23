import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { botReplyIdFor, geoOf, haversineMeters, type DeletedEvent, type Envelope } from '@wos/shared'
import { writeEnvelope } from '@wos/graph-writer/src/writer.js'
import { dockerUp, eid, makeEnvelope, startHarness, type Harness } from '@wos/graph-writer/test/harness.js'
import { createDeletedEventSource } from '../src/deletedEvents.js'
import { createRoleServerFactory } from '../src/handler.js'
import type { LedgerScanSource } from '../src/ledgerScan.js'
import type { WosMcpDeps, WosRole } from '../src/server.js'
import { ledgerOf } from './ledger.js'

/**
 * An `event_delete` is in the ledger before the API answers, and the
 * graph-writer applies it later: seconds later, or after a `just replay` when
 * the graph was paused. In between, the graph still holds the event, and every
 * tool has to answer as if it did not. The trips here are written by the real
 * graph-writer, whose own delete is what the answers are compared with.
 */

type Row = Record<string, unknown>
type Ports = ReturnType<Harness['makePorts']>

const T0 = Date.parse('2026-08-20T15:00:00.000Z') // 08:00 in the trip's time zone
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString()
const DAY = 86_400

describe.skipIf(!dockerUp && !process.env.WOS_GRAPH_URI)('deletes that only the ledger has', () => {
  let harness: Harness
  /** The keys a tool asked a download link for. */
  let presigned: string[] = []
  const trips: string[] = []
  const strays: string[] = []

  beforeAll(async () => {
    harness = await startHarness()
  })

  afterEach(async () => {
    presigned = []
    await harness.graph.transaction(async (run) => {
      await run(
        `MATCH (t:Trip) WHERE t.tripId IN $trips OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n)
         DETACH DELETE t, n`,
        { trips },
      )
      await run(`MATCH (e:Event) WHERE e.eventId IN $strays DETACH DELETE e`, { strays })
    })
  })

  afterAll(async () => {
    await harness?.stop()
  })

  const newTrip = (): string => {
    const tripId = `test-mcp-deletes-${randomUUID()}`
    trips.push(tripId)
    return tripId
  }

  /** Events of one trip, or of none, in the order given. */
  const eventsOf = (tripId: string | null) => (eventId: string, sec: number, over: Partial<Envelope>) => {
    if (tripId === null) strays.push(eventId)
    return makeEnvelope({ tripId, eventId, createdAt: at(sec), ...over })
  }

  /** Hands events to the graph-writer, each with the row in which the API keeps it as captured. */
  const write = async (events: Envelope[], ports: Ports): Promise<void> => {
    for (const event of events) {
      const { createdAt } = event
      ports.ledger.received.set(event.eventId, { createdAt, located: geoOf(event) !== null })
      expect(await writeEnvelope(event, ports)).toBe('graphed')
    }
  }

  const editOf = (eventId: string, tripId: string | null, meta: Envelope['meta']): Envelope =>
    makeEnvelope({
      eventId: randomUUID(),
      type: 'event_edit',
      tripId,
      createdAt: at(2 * DAY),
      meta: { targetEventId: eventId, ...meta },
    })

  const deleteOf = (eventId: string, tripId: string | null): Envelope =>
    makeEnvelope({
      eventId: randomUUID(),
      type: 'event_delete',
      tripId,
      createdAt: at(3 * DAY),
      meta: { targetEventId: eventId },
    })

  /** The deletes in the writer's revision store, as the ledger scan returns them. */
  const deletedIn = async (ports: Ports, ...tripIds: (string | null)[]): Promise<DeletedEvent[]> => {
    const deleted: DeletedEvent[] = []
    for (const tripId of tripIds) {
      for (const [eventId, revision] of await ports.revisions.list(tripId)) {
        const { deleted: isDeleted, text: _text, ...rest } = revision
        if (isDeleted) deleted.push({ eventId, tripId, ...rest })
      }
    }
    return deleted
  }

  type Call = (name: string, args?: Row) => Promise<CallToolResult>

  /** Talk to the server the Lambda builds for a tier, over the real graph and the given ledger. */
  const asTier = async <T>(
    role: WosRole,
    ledger: LedgerScanSource,
    run: (call: Call) => Promise<T>,
    graph: WosMcpDeps['graph'] = harness.graph,
  ): Promise<T> => {
    const server = createRoleServerFactory({
      graph,
      zones: { load: async () => [] },
      ledger,
      presign: async (key) => {
        presigned.push(key)
        return `https://assets.test/${key}`
      },
    })(role)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: `deletes-${role}`, version: '0.0.0' })
    await client.connect(clientTransport)
    try {
      return await run(
        async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
      )
    } finally {
      await client.close()
      await server.close()
    }
  }

  const textOf = (result: CallToolResult): string => {
    const first = result.content?.[0]
    if (first?.type !== 'text') throw new Error('no text content')
    return first.text
  }

  const payloadOf = <T>(result: CallToolResult): T => {
    expect(result.isError, textOf(result)).toBeFalsy()
    return JSON.parse(textOf(result)) as T
  }

  describe('every tool answers as it will once the graph-writer has applied them', () => {
    const id = {
      start: eid(9300),
      fix: eid(9301),
      deletedFix: eid(9302),
      deletedPhoto: eid(9303),
      note: eid(9304),
      nextFix: eid(9305),
      deletedNote: eid(9306),
      deletedQuestion: eid(9307),
      replyToDeleted: eid(9308),
      photo: eid(9309),
      question: eid(9310),
      deletedReply: eid(9311),
      summary: eid(9312),
      deletedSummary: eid(9313),
      stay: eid(9314),
      stayAroundDeleted: eid(9315),
      deletedLoneFix: eid(9316),
      loneNote: eid(9317),
      deletedNextDay: eid(9318),
      stray: eid(9319),
      deletedStray: eid(9320),
      deletedMovedPhoto: eid(9321),
      stayAroundMoved: eid(9322),
    } as const
    /** Texts of the deleted events and of the reply that goes with one of them. */
    const DELETED_TEXTS = [
      'the pier before it was fenced off',
      'the door code is on this note',
      '@bot where did I park?',
      'You parked by the ferry',
      'You asked for rain, it stayed dry',
      'the summary that names the street',
      'the only thing noted the next day',
      'a stray photo of the parcel label',
      'the house on the corner',
    ]

    /**
     * Places along a line. Each has coordinates of its own, because
     * query_graph drops a row that carries one coordinate of a deleted event.
     */
    const place = (n: number) => ({ lat: 47.6 + n / 1000, lon: -122.3 - n / 1000 })

    let trip: string
    let ports: Ports
    let deletes: Envelope[]

    /** The trip in the graph, and its deletes recorded as the API records them. */
    const setUp = async (): Promise<void> => {
      trip = newTrip()
      ports = harness.makePorts()
      const event = eventsOf(trip)
      const stray = eventsOf(null)
      const session = randomUUID()
      const photo = (eventId: string, text: string, n: number): Partial<Envelope> => ({
        type: 'photo',
        text,
        meta: { ...place(n), s3Key: `assets/${eventId}/photo.jpg`, mime: 'image/jpeg' },
      })
      const fix = (n: number): Partial<Envelope> => ({
        type: 'location_stream',
        streamSessionId: session,
        meta: place(n),
      })
      await write(
        [
          event(id.start, 0, { type: 'trip_start', text: 'Harbor weekend' }),
          event(id.fix, 60, fix(1)),
          event(id.deletedFix, 120, fix(12)),
          event(id.deletedPhoto, 300, photo(id.deletedPhoto, DELETED_TEXTS[0]!, 23)),
          event(id.note, 390, { text: 'coffee by the ferry' }),
          event(id.nextFix, 400, fix(34)),
          event(id.deletedNote, 410, { text: DELETED_TEXTS[1]! }),
          event(id.deletedQuestion, 420, { text: DELETED_TEXTS[2]! }),
          event(id.replyToDeleted, 430, {
            type: 'bot_reply',
            text: DELETED_TEXTS[3]!,
            meta: { replyTo: id.deletedQuestion },
          }),
          event(id.photo, 500, photo(id.photo, 'sea lions', 45)),
          event(id.question, 540, { text: '@bot did it rain?' }),
          event(id.deletedReply, 550, {
            type: 'bot_reply',
            text: DELETED_TEXTS[4]!,
            meta: { replyTo: id.question },
          }),
          event(id.summary, 600, { type: 'trip_summary', text: 'A weekend at the harbor' }),
          event(id.deletedSummary, 610, { type: 'trip_summary', text: DELETED_TEXTS[5]! }),
          event(id.stay, 380, {
            type: 'stay',
            meta: { ...place(40), durationMin: 2, end: at(520) },
          }),
          event(id.stayAroundDeleted, 100, {
            type: 'stay',
            meta: { ...place(15), durationMin: 4, end: at(310) },
          }),
          // an edit gives this photo another place, so its node no longer has the one it was taken at
          event(id.deletedMovedPhoto, 1200, photo(id.deletedMovedPhoto, DELETED_TEXTS[8]!, 78)),
          event(id.stayAroundMoved, 1100, {
            type: 'stay',
            meta: { ...place(80), durationMin: 3, end: at(1300) },
          }),
          editOf(id.deletedMovedPhoto, trip, { place: place(89) }),
          // the only fix within 15 minutes of the note that borrows its place
          event(id.deletedLoneFix, 7200, fix(56)),
          event(id.loneNote, 7210, { text: 'nobody around' }),
          event(id.deletedNextDay, DAY + 3600, { text: DELETED_TEXTS[6]! }),
          stray(id.stray, 700, { text: 'kept outside a trip' }),
          stray(id.deletedStray, 705, photo(id.deletedStray, DELETED_TEXTS[7]!, 67)),
        ],
        ports,
      )
      deletes = [
        ...[
          id.deletedFix,
          id.deletedPhoto,
          id.deletedMovedPhoto,
          id.deletedNote,
          id.deletedQuestion,
          id.deletedReply,
          id.deletedSummary,
          id.deletedLoneFix,
          id.deletedNextDay,
          id.start, // a trip_start cannot be deleted, so its delete has no effect
        ].map((eventId) => deleteOf(eventId, trip)),
        deleteOf(id.deletedStray, null),
      ]
      for (const deleted of deletes) await ports.revisions.record(deleted)
    }

    const applyDeletes = () => write(deletes, ports)

    const CALLS: [string, Row][] = [
      ['list_trips', {}],
      ['get_trip', {}],
      ['get_route', {}],
      ['get_timeline', { limit: 200 }],
      ['get_timeline', { types: ['note', 'photo'], limit: 200 }],
      ['get_stays', {}],
      ...Object.values(id).map((eventId): [string, Row] => ['get_event', { eventId }]),
      ...[60, 120, 300, 415, 550, 610, 705, 7200, DAY + 3600].map((sec): [string, Row] => [
        'where_at',
        { iso_time: at(sec) },
      ]),
    ]

    /** query_graph answers the owner token only. */
    const QUERIES = [
      'MATCH (e:Event) RETURN e.eventId AS id ORDER BY e.t, e.seq',
      'MATCH (e:Event) WHERE e.text IS NOT NULL RETURN e.text AS said ORDER BY e.t, e.seq',
      'MATCH (g:Geo) RETURN g.lat AS x, g.lon AS y ORDER BY g.t, g.seq',
      'MATCH (g:Geo) WHERE g.streamSessionId IS NOT NULL RETURN g.streamSessionId AS session, g.t AS t ORDER BY g.t',
      'MATCH (r:Reply)-[:REPLIES_TO]->(q:Event) RETURN r.text AS answer, q.text AS question',
      'MATCH (e:Event) RETURN e ORDER BY e.t, e.seq',
    ].map((cypher): [string, Row] => ['query_graph', { cypher }])

    /** Every answer. Equal label counts come in no fixed order, and a sum of distances varies in its last digits. */
    const answersOf = (role: WosRole, deleted: DeletedEvent[]) =>
      asTier(role, ledgerOf([[trip, null]], deleted), async (call) => {
        const answers: { tool: string; args: Row; answer: unknown }[] = []
        for (const [tool, args] of role === 'owner' ? [...CALLS, ...QUERIES] : CALLS) {
          const result = await call(tool, 'cypher' in args ? args : { ...args, tripId: trip })
          const text = textOf(result)
          answers.push({
            tool,
            args,
            answer: result.isError
              ? { error: text }
              : JSON.parse(text, (key, value: unknown) => {
                  if (key === 'km') return Number((value as number).toFixed(9))
                  if (key !== 'labelCounts') return value
                  return Object.fromEntries((value as Row[]).map((row) => [row.label, row.count]))
                }),
          })
        }
        return answers
      })

    it.each(['owner', 'friend', 'public'] as const)('%s tier', async (role) => {
      await setUp()
      const deleted = await deletedIn(ports, trip, null)
      const pending = await answersOf(role, deleted)
      const requested = presigned
      presigned = []

      await applyDeletes()
      const applied = await answersOf(role, [])
      expect(pending).toEqual(applied)
      expect(requested).toEqual(presigned)
      expect(requested).not.toContain(`assets/${id.deletedPhoto}/photo.jpg`)
      expect(requested).toContain(`assets/${id.photo}/photo.jpg`)
      for (const text of DELETED_TEXTS) expect(JSON.stringify(pending)).not.toContain(text)
    })

    it('without the ledger’s deletes the same tools show every one of them', async () => {
      await setUp()
      const shown = JSON.stringify(await answersOf('public', []))
      for (const text of DELETED_TEXTS) expect(shown).toContain(text)
      expect(presigned).toContain(`assets/${id.deletedPhoto}/photo.jpg`)
    })

    it('list_trips and get_trip count, measure and summarize what remains', async () => {
      await setUp()
      const deleted = await deletedIn(ports, trip, null)
      // from fix to nextFix to photo, straight past the deleted fix and photo
      const metersBetween = (from: number, to: number) =>
        haversineMeters(place(from).lat, place(from).lon, place(to).lat, place(to).lon)
      const km = expect.closeTo((metersBetween(1, 34) + metersBetween(34, 45)) / 1000, 9) as number
      await asTier('friend', ledgerOf([[trip, null]], deleted), async (call) => {
        const { trips: listed } = payloadOf<{ trips: Row[] }>(await call('list_trips'))
        expect(listed).toHaveLength(1)
        expect(listed[0]).toMatchObject({ tripId: trip, name: 'Harbor weekend', eventCount: 9, km })
        const detail = payloadOf<Row>(await call('get_trip', { tripId: trip }))
        expect(detail).toMatchObject({ summary: 'A weekend at the harbor', km })
        // the next day held the deleted note alone
        expect(detail.days).toEqual([{ date: '2026-08-20', events: 9 }])
      })
    })

    it('get_timeline fills its pages, and following the cursor reaches every remaining event once', async () => {
      await setUp()
      const deleted = await deletedIn(ports, trip, null)
      await asTier('friend', ledgerOf([[trip, null]], deleted), async (call) => {
        type Page = { events: { eventId: string }[]; nextCursor: string | null }
        const pages: string[][] = []
        let cursor: string | null = null
        do {
          const args: Row = { tripId: trip, limit: 3, ...(cursor === null ? {} : { cursor }) }
          const page: Page = payloadOf<Page>(await call('get_timeline', args))
          pages.push(page.events.map((event) => event.eventId))
          cursor = page.nextCursor
        } while (cursor !== null)
        expect(pages).toEqual([
          [id.start, id.fix, id.stay],
          [id.note, id.nextFix, id.photo],
          [id.question, id.summary, id.loneNote],
          [],
        ])
      })
    })
  })

  describe('an event that borrows its place from a deleted fix', () => {
    it('has no place until the graph-writer gives it the next fix', async () => {
      const trip = newTrip()
      const ports = harness.makePorts()
      const event = eventsOf(trip)
      const [start, before, deletedFix, note] = [eid(9330), eid(9331), eid(9332), eid(9333)]
      await write(
        [
          event(start, 0, { type: 'trip_start', text: 'Borrowed' }),
          event(before, 60, { type: 'location', meta: { lat: 45.501, lon: -122.671 } }),
          event(deletedFix, 120, { type: 'location', meta: { lat: 45.512, lon: -122.682 } }),
          event(note, 125, { text: 'by the river' }),
        ],
        ports,
      )
      const deletion = deleteOf(deletedFix, trip)
      await ports.revisions.record(deletion)

      const placesOf = (deleted: DeletedEvent[]) =>
        asTier('friend', ledgerOf([[trip, null]], deleted), async (call) => {
          type Placed = { eventId: string; lat: unknown; lon: unknown }
          const placeIn = (rows: Placed[]) => {
            const found = rows.find((row) => row.eventId === note)
            return [found?.lat, found?.lon]
          }
          const timeline = payloadOf<{ events: Placed[] }>(await call('get_timeline', { tripId: trip }))
          const near = payloadOf<{ nearbyEvents: Placed[] }>(await call('where_at', { iso_time: at(125) }))
          const detail = payloadOf<Row>(await call('get_event', { eventId: note }))
          return {
            timeline: placeIn(timeline.events),
            whereAt: placeIn(near.nearbyEvents),
            event: detail.at,
          }
        })

      expect(await placesOf(await deletedIn(ports, trip))).toEqual({
        timeline: [null, null],
        whereAt: [null, null],
        event: undefined,
      })
      await write([deletion], ports)
      expect(await placesOf([])).toEqual({
        timeline: [45.501, -122.671],
        whereAt: [45.501, -122.671],
        event: { lat: 45.501, lon: -122.671 },
      })
    })
  })

  describe('the summary of a trip whose newest one is deleted', () => {
    it.each<[string, (string | null)[], string | null]>([
      ['none when it was the only one', ['the only day'], null],
      ['the newest that remains', ['the first day', 'the second day', 'the third day'], 'the second day'],
      ['an empty one when the newest that remains has no text', [null, 'the second day'], ''],
    ])('%s', async (_, texts, expected) => {
      const trip = newTrip()
      const ports = harness.makePorts()
      const event = eventsOf(trip)
      const ids = texts.map((_text, i) => eid(9391 + i))
      await write(
        [
          event(eid(9390), 0, { type: 'trip_start', text: 'Summaries' }),
          ...texts.map((text, i) => event(ids[i]!, 10 + i, { type: 'trip_summary', text })),
        ],
        ports,
      )
      const summaryWithout = (deleted: DeletedEvent[]) =>
        asTier('public', ledgerOf([[trip, null]], deleted), async (call) =>
          payloadOf<Row>(await call('get_trip', { tripId: trip })).summary,
        )
      const deletion = deleteOf(ids.at(-1)!, trip)
      await ports.revisions.record(deletion)
      expect(await summaryWithout(await deletedIn(ports, trip))).toBe(expected)
      await write([deletion], ports)
      expect(await summaryWithout([])).toBe(expected)
    })
  })

  describe('which nodes go with a delete', () => {
    const foundBy = async (...deleted: DeletedEvent[]): Promise<string[]> => {
      const nodes = await createDeletedEventSource(harness.graph, ledgerOf([], deleted)).load()
      return nodes.map((node) => node.eventId).sort()
    }
    const deletedEvent = (eventId: string, tripId: string | null, fixT?: number): DeletedEvent => ({
      eventId,
      tripId,
      ...(fixT === undefined ? {} : { fixT }),
    })
    const setProperties = (statement: string, eventId: string) =>
      harness.graph.transaction((run) =>
        run(`MATCH (e:Event {eventId:$eventId}) ${statement}`, { eventId }),
      )

    it('a reply to a deleted question, by each of the three links it can have', async () => {
      const trip = newTrip()
      const ports = harness.makePorts()
      const event = eventsOf(trip)
      const stray = eventsOf(null)
      const reply = (question: string): Partial<Envelope> => ({
        type: 'bot_reply',
        text: 'an answer',
        meta: { replyTo: question },
      })
      const byEdge = { question: eid(9340), reply: eid(9341) }
      const byName = { question: eid(9342), reply: eid(9343) } // the question is not in the graph
      const byId = { question: eid(9344), reply: botReplyIdFor(eid(9344)) }
      await write(
        [
          event(byEdge.question, 10, { text: '@bot one' }),
          event(byEdge.reply, 11, reply(byEdge.question)),
          stray(byName.reply, 12, reply(byName.question)),
          stray(byId.reply, 13, reply(byId.question)),
          event(eid(9345), 14, { text: '@bot kept' }),
          event(eid(9346), 15, reply(eid(9345))),
        ],
        ports,
      )
      // nodes written before replies stored `replyTo`
      await setProperties('REMOVE e.replyTo', byEdge.reply)
      await setProperties('REMOVE e.replyTo', byId.reply)
      expect(await foundBy(deletedEvent(byEdge.question, trip))).toEqual([byEdge.question, byEdge.reply])
      expect(await foundBy(deletedEvent(byName.question, null))).toEqual([byName.reply])
      expect(await foundBy(deletedEvent(byId.question, null))).toEqual([byId.reply])
      // a delete of the reply leaves its question
      expect(await foundBy(deletedEvent(eid(9346), trip))).toEqual([eid(9346)])
    })

    it('an event of a type that cannot be deleted stays, and a reply to it goes', async () => {
      const trip = newTrip()
      const event = eventsOf(trip)
      const [start, end, stay, reply] = [eid(9350), eid(9351), eid(9352), eid(9353)]
      await write(
        [
          event(start, 0, { type: 'trip_start', text: '@bot name this trip' }),
          event(reply, 1, { type: 'bot_reply', text: 'Harbor', meta: { replyTo: start } }),
          event(stay, 10, { type: 'stay', meta: { lat: 45.5, lon: -122.6, durationMin: 5 } }),
          event(end, 900, { type: 'trip_end' }),
        ],
        harness.makePorts(),
      )
      expect(
        await foundBy(deletedEvent(start, trip), deletedEvent(end, trip), deletedEvent(stay, trip)),
      ).toEqual([reply])
    })

    it('an event whose client spelled its id in capitals', async () => {
      const trip = newTrip()
      const event = eventsOf(trip)
      const capitals = eid(9355).toUpperCase()
      await write([event(capitals, 10, { text: 'shouted' })], harness.makePorts())
      expect(await foundBy(deletedEvent(capitals.toLowerCase(), trip))).toEqual([capitals])
    })

    describe('the stays around a deleted fix', () => {
      const located: Partial<Envelope> = { type: 'location', meta: { lat: 45.5, lon: -122.6 } }
      const stayFor = (sec: number, meta: Envelope['meta'] = {}): Partial<Envelope> => ({
        type: 'stay',
        meta: { lat: 45.5, lon: -122.6, end: at(sec), ...meta },
      })

      it('by the capture time in the ledger, once the fix itself has left the graph', async () => {
        const trip = newTrip()
        const other = newTrip()
        const [stay, rounded, later, elsewhere, untripped] = [
          eid(9360), eid(9361), eid(9362), eid(9363), eid(9364),
        ]
        await write(
          [
            eventsOf(trip)(stay, 100, stayFor(200)),
            // stored without its exact end: it lasts two minutes from its start
            eventsOf(trip)(rounded, 80, { type: 'stay', meta: { lat: 45.5, lon: -122.6, durationMin: 2 } }),
            eventsOf(trip)(later, 201, stayFor(400)),
            eventsOf(other)(elsewhere, 100, stayFor(200)),
            eventsOf(null)(untripped, 100, stayFor(200)),
          ],
          harness.makePorts(),
        )
        const fixAt = (sec: number, tripId: string | null = trip) =>
          deletedEvent(eid(9365), tripId, T0 + sec * 1000)
        expect(await foundBy(fixAt(150))).toEqual([stay, rounded])
        expect(await foundBy(fixAt(100))).toEqual([stay, rounded]) // the first moment counts
        expect(await foundBy(fixAt(200))).toEqual([stay, rounded]) // and so does the last
        expect(await foundBy(fixAt(99))).toEqual([rounded])
        expect(await foundBy(fixAt(500))).toEqual([])
        expect(await foundBy(fixAt(150, null))).toEqual([untripped])
      })

      it('by the time on the node while the ledger has no capture time yet', async () => {
        const trip = newTrip()
        const event = eventsOf(trip)
        const [fix, note, stay] = [eid(9370), eid(9371), eid(9372)]
        await write(
          [event(stay, 100, stayFor(200)), event(fix, 150, located), event(note, 160, { text: 'no place' })],
          harness.makePorts(),
        )
        expect(await foundBy(deletedEvent(fix, trip))).toEqual([fix, stay])
        // an event without coordinates was never part of a stay
        expect(await foundBy(deletedEvent(note, trip))).toEqual([note])
      })

      it.each<[string, Envelope['meta']]>([
        ['gave the event another place', { place: { lat: 45.9, lon: -122.9 } }],
        ['removed its place', { place: null }],
      ])('by the time on the node when an edit %s', async (_, meta) => {
        const trip = newTrip()
        const event = eventsOf(trip)
        const ports = harness.makePorts()
        const [photo, stay] = [eid(9378), eid(9379)]
        await write(
          [
            event(stay, 100, stayFor(200)),
            event(photo, 150, { ...located, type: 'photo' }),
            editOf(photo, trip, meta),
          ],
          ports,
        )
        const deletion = deleteOf(photo, trip)
        await ports.revisions.record(deletion)
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([photo, stay])
        // the graph-writer takes the same two away
        await write([deletion], ports)
        const left = await harness.graph.read(
          'MATCH (:Trip {tripId: $trip})-[:INCLUDES]->(e) RETURN e.eventId AS id',
          { trip },
        )
        expect(left).toEqual([])
      })

      it('by the time of an event whose only place came from an edit, while its delete is pending', async () => {
        const trip = newTrip()
        const event = eventsOf(trip)
        const ports = harness.makePorts()
        const [note, stay] = [eid(9382), eid(9383)]
        await write(
          [
            event(stay, 100, stayFor(200)),
            event(note, 150, { text: 'no place' }),
            editOf(note, trip, { place: { lat: 45.5, lon: -122.6 } }),
          ],
          ports,
        )
        const deletion = deleteOf(note, trip)
        await ports.revisions.record(deletion)
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([note, stay])
        // the graph-writer knows from the note's ledger row that no stay was computed with it
        await write([deletion], ports)
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([])
      })

      it('by the time on the node while the graph has not applied an edit of the time', async () => {
        const trip = newTrip()
        const event = eventsOf(trip)
        const ports = harness.makePorts()
        const [fix, captured] = [eid(9380), eid(9381)]
        await write([event(captured, 100, stayFor(200)), event(fix, 150, located)], ports)
        await ports.revisions.record(editOf(fix, trip, { newCreatedAt: at(1100) }))
        await ports.revisions.record(deleteOf(fix, trip))
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([fix, captured])
      })

      it('never by the time an edit gave the event', async () => {
        const trip = newTrip()
        const event = eventsOf(trip)
        const ports = harness.makePorts()
        const [fix, captured, edited] = [eid(9375), eid(9376), eid(9377)]
        await write(
          [
            event(captured, 100, stayFor(200)),
            event(edited, 1000, stayFor(1200)),
            event(fix, 150, located),
            editOf(fix, trip, { newCreatedAt: at(1100) }),
          ],
          ports,
        )
        await ports.revisions.record(deleteOf(fix, trip))
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([fix])
        // the graph-writer records the time of capture when it applies the delete
        await ports.revisions.recordDeletedFix(trip, fix, T0 + 150_000)
        expect(await foundBy(...(await deletedIn(ports, trip)))).toEqual([fix, captured])
      })
    })
  })
})
