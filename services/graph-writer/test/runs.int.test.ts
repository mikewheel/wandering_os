import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newSeq, type Envelope } from '@wos/shared'
import { removeTrip } from '../src/revise.js'
import { ensureGraphRules } from '../src/schema.js'
import type { TripState } from '../src/writer.js'
import {
  deliverInBatches,
  dockerUp,
  eid,
  forgetPositions,
  makeEnvelope,
  readGraph,
  resetForReplay,
  seededRandom,
  shuffled,
  startHarness,
  type Harness,
} from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined

/**
 * A run of location fixes is stored in one transaction. The reference in every
 * test is the same delivery with one event per batch, where no run can form:
 * the whole graph and the ledger have to be the same.
 */
describe.skipIf(!dockerUp && !external)('runs of location fixes', () => {
  type Ports = ReturnType<Harness['makePorts']>
  const TRIP = 'test-runs'
  const PDT = -420
  const PST = -480
  const MDT = -360

  let h: Harness
  beforeAll(async () => {
    h = await startHarness()
    await ensureGraphRules(h.graph, 'aura')
  })
  afterAll(async () => {
    await h?.stop()
  })

  const at = (minute: number) => new Date(Date.UTC(2026, 5, 7, 17) + minute * 60_000).toISOString()
  const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
    makeEnvelope({ eventId: eid(730_000 + n), type, tripId: TRIP, createdAt: at(minute), tzOffsetMin: PDT, ...over })
  const fix = (n: number, minute: number, over: Partial<Envelope> = {}) =>
    event(n, n % 4 === 0 ? 'location' : 'location_stream', minute, {
      meta: { lat: 37.7 + n * 0.011, lon: -122.4 + (n % 5) * 0.007, hAcc: 5 },
      ...over,
    })

  /** Each event gets its receipt id in the order of delivery, as the API gives it. */
  const received = (events: Envelope[]): Envelope[] =>
    events.map((env, index) => ({ ...env, seq: newSeq(1_790_000_000_000 + index * 1000) }))

  const readAll = async (ports: Ports) => ({
    graph: await readGraph(h.graph, TRIP),
    state: await ports.ledger.getTripState(TRIP),
    counts: Object.fromEntries([...ports.ledger.counts].sort()),
    graphed: [...ports.ledger.graphed].sort(),
  })

  /** The sizes of the runs that the records were stored in; 1 for a record stored alone. */
  const runsOf = (processed: Record<string, unknown>[]): number[] => {
    const runs: number[] = []
    for (let i = 0; i < processed.length; i += runs.at(-1)!) runs.push((processed[i]!.runSize as number) ?? 1)
    return runs
  }

  const emptyTrip = async (): Promise<Ports> => {
    await removeTrip(h.graph, TRIP)
    return h.makePorts()
  }

  /** The trip after the events arrived one per batch, with these edits and deletes known beforehand. */
  const oneByOne = async (events: Envelope[], known: Envelope[] = []) => {
    const ports = await emptyTrip()
    for (const revision of known) await ports.revisions.record(revision)
    await deliverInBatches(ports, events, 1)
    return readAll(ports)
  }

  describe('duplicates', () => {
    const start = event(0, 'trip_start', 0, { text: 'Drive' })
    const [a, b, c, d] = [fix(1, 1), fix(2, 2), fix(3, 3), fix(4, 4)] as const

    it.each([
      ['twice in a row', [start, a, b, b, c, d]],
      ['again after a later one', [start, a, b, c, a, d]],
      ['the last one twice', [start, a, b, c, d, d]],
      ['the trip begins with one', [a, a, b, c]],
    ])('an event sent twice in one batch: %s', async (_, sent) => {
      const once = received([...new Set(sent)])
      const want = await oneByOne(once)
      const batch = sent.map((env) => once.find((other) => other.eventId === env.eventId)!)
      const ports = await emptyTrip()
      const { processed, forwarded } = await deliverInBatches(ports, batch, batch.length)
      expect(await readAll(ports)).toEqual(want)
      expect(processed.filter((line) => line.outcome === 'duplicate')).toHaveLength(sent.length - once.length)
      expect(forwarded).toEqual(batch.map((env) => env.eventId))
    })

    it('a batch delivered twice changes nothing the second time', async () => {
      const batch = received([start, a, b, c, d])
      const ports = await emptyTrip()
      await deliverInBatches(ports, batch, batch.length)
      const want = await readAll(ports)
      const { processed, forwarded } = await deliverInBatches(ports, batch, batch.length)
      expect(await readAll(ports)).toEqual(want)
      expect(processed.map((line) => line.outcome)).toEqual(batch.map(() => 'duplicate'))
      expect(forwarded).toEqual(batch.map((env) => env.eventId))
    })

    it.each([1, 2, 5])(
      'a batch delivered again before its graphed marks can be read, now %i at a time',
      async (size) => {
        const batch = received([start, a, b, c, d])
        const ports = await emptyTrip()
        await deliverInBatches(ports, batch, batch.length)
        const want = await readAll(ports)
        ports.ledger.graphed.clear()
        await deliverInBatches(ports, batch, size)
        // each delivery counts, which only a graphed mark prevents
        expect({ ...(await readAll(ports)), counts: want.counts }).toEqual(want)
      },
    )
  })

  describe('the order of arrival', () => {
    const MIDNIGHT = 14 * 60
    const DAY_FOUR = 3 * 24 * 60
    /**
     * Four local days, the third with a single note. Two fixes share a time, a
     * note shares one with a fix, another lies halfway between two fixes. After
     * the second day the offset changes, and some events carry none.
     */
    const trip = [
      event(0, 'trip_start', 0, { text: 'Coast to the Rockies' }),
      fix(1, 5),
      fix(2, 10),
      fix(3, 10),
      event(20, 'note', 15, { text: 'halfway between two fixes' }),
      fix(4, 20),
      fix(5, 21),
      event(21, 'photo', 21, { text: 'at the time of a fix' }),
      fix(6, 22),
      fix(7, MIDNIGHT - 20),
      fix(8, MIDNIGHT - 1, { tzOffsetMin: null }),
      fix(9, MIDNIGHT, { tzOffsetMin: null }),
      event(22, 'note', MIDNIGHT + 5, { text: 'after midnight' }),
      fix(10, MIDNIGHT + 9),
      fix(11, MIDNIGHT + 30, { tzOffsetMin: MDT }),
      fix(12, MIDNIGHT + 31, { tzOffsetMin: null }),
      fix(13, MIDNIGHT + 32, { tzOffsetMin: MDT }),
      event(23, 'note', 2 * 24 * 60, { text: 'a day without a fix' }),
      fix(14, DAY_FOUR, { tzOffsetMin: MDT }),
      fix(15, DAY_FOUR + 1, { tzOffsetMin: MDT }),
      event(24, 'audio', DAY_FOUR + 2, { text: 'geotagged', meta: { lat: 39.1, lon: -108.5 } }),
      fix(16, DAY_FOUR + 3, { tzOffsetMin: MDT }),
      fix(17, DAY_FOUR + 4, { tzOffsetMin: MDT }),
      event(25, 'trip_end', DAY_FOUR + 5),
    ]
    /** Stretches of four events, as uploads arrive, in a new order. */
    const inBlocks = (seed: number) => {
      const blocks = Array.from({ length: Math.ceil(trip.length / 4) }, (_, i) => trip.slice(i * 4, i * 4 + 4))
      return shuffled(blocks, seededRandom(seed)).flat()
    }

    it.each([
      ['in order', trip],
      ['the first half after the second', [...trip.slice(12), ...trip.slice(0, 12)]],
      ['the start of the trip last', [...trip.slice(1), trip[0]!]],
      ['uploads out of order, seed 5', inBlocks(5)],
      ['uploads out of order, seed 8', inBlocks(8)],
      ['shuffled, seed 3', shuffled(trip, seededRandom(3))],
      ['shuffled, seed 11', shuffled(trip, seededRandom(11))],
      ['reversed', [...trip].reverse()],
    ])('%s: every batch size gives the trip of one event per batch', async (name, order) => {
      const events = received(order)
      const want = await oneByOne(events)
      for (const size of [2, 3, 7, 25]) {
        const ports = await emptyTrip()
        const { processed, forwarded } = await deliverInBatches(ports, events, size)
        expect([size, await readAll(ports)]).toEqual([size, want])
        expect(forwarded).toEqual(events.map((env) => env.eventId))
        if (name === 'in order') expect(processed.some((line) => (line.runSize as number) > 1)).toBe(true)
      }
    })

    // The v0.1.0 app sends no offset. On an evening in California the date in UTC is already the next one.
    it.each([
      ['one at a time', 1, undefined],
      ['in a run', 25, 4],
    ])('fixes without an offset, %s, are filed under the local day of their trip', async (_, size, runSize) => {
      const minutes = [MIDNIGHT - 2, MIDNIGHT - 1, MIDNIGHT, MIDNIGHT + 1]
      const events = received([
        event(0, 'trip_start', 0, { text: 'Drive' }),
        ...minutes.map((minute, i) => fix(1 + i, minute, { tzOffsetMin: null })),
      ])
      const ports = await emptyTrip()
      const { processed } = await deliverInBatches(ports, events, size)
      expect(processed.slice(1).map((line) => line.runSize)).toEqual(minutes.map(() => runSize))
      const { nodes, edges } = await readGraph(h.graph, TRIP)
      const [before, after] = ['2026-06-07', '2026-06-08'].map((date) => ({ key: `${TRIP}#${date}`, date, tz: PDT }))
      expect(nodes.filter((node) => node.labels.includes('Day')).map((node) => node.props)).toEqual([before, after])
      expect(edges.filter((edge) => edge.type === 'ON').map((edge) => edge.to)).toEqual(
        [before, before, before, after, after].map((day) => day!.key),
      )
    })
  })

  describe('fixes that arrive late', () => {
    const MIDNIGHT = 14 * 60
    const start = event(0, 'trip_start', 0, { text: 'Drive' })
    const note = (n: number, minute: number) => event(n, 'note', minute, { text: `note ${n}` })
    const fixesAt = (first: number, minutes: number[]) => minutes.map((minute, i) => fix(first + i, minute))
    const change = (n: number, target: number, type: 'event_edit' | 'event_delete', meta: object = {}) =>
      event(n, type, 600, { meta: { targetEventId: eid(730_000 + target), ...meta } })
    /** The fixes before midnight carry two offsets, and their day keeps that of the first to arrive. */
    const overMidnight = Array.from({ length: 12 }, (_, i) =>
      fix(1 + i, MIDNIGHT - 7 + i, { tzOffsetMin: i < 4 ? PST : PDT }),
    )

    it.each<[string, Envelope[], Envelope[], number[]]>([
      [
        'a backlog before a note from the website',
        [start, fix(1, 1), note(50, 14)],
        fixesAt(2, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
        [12],
      ],
      [
        'a backlog on both sides of a note, and past the last one',
        [start, fix(1, 1), note(50, 6), note(51, 20)],
        fixesAt(2, [2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 21, 22, 23]),
        [4, 6, 3],
      ],
      [
        'a backlog before the first event, over midnight, the last fix first',
        [note(50, MIDNIGHT + 9), note(51, MIDNIGHT + 12)],
        [...overMidnight].reverse(),
        [12],
      ],
      [
        'a backlog before the first event, over midnight, shuffled',
        [note(50, MIDNIGHT + 9), fix(40, MIDNIGHT + 12)],
        shuffled(overMidnight, seededRandom(3)),
        [12],
      ],
      ['a backlog on two days before the first event', [note(50, MIDNIGHT + 25 * 60)], overMidnight, [12]],
      [
        'the points of a watch between the fixes of the phone',
        [start, fix(1, 1), fix(2, 10), event(50, 'photo', 15), fix(3, 20), fix(4, 21)],
        fixesAt(5, [3, 5, 7, 12, 13, 16, 18, 20.5]),
        [3, 2, 2, 1],
      ],
      [
        'fixes with the time of the fix before them, and with the same time',
        [start, fix(1, 10), fix(2, 12), note(50, 20)],
        fixesAt(3, [12, 13, 12, 13, 12]),
        [5],
      ],
    ])('%s: every batch size gives the trip of one event per batch', async (_, stored, late, runs) => {
      const events = received([...stored, ...late])
      const want = await oneByOne(events)
      for (const size of [2, 3, 7, 25]) {
        const ports = await emptyTrip()
        await deliverInBatches(ports, events.slice(0, stored.length), 1)
        const { processed } = await deliverInBatches(ports, events.slice(stored.length), size)
        expect([size, await readAll(ports)]).toEqual([size, want])
        if (size === 25) expect(runsOf(processed)).toEqual(runs)
      }
    })

    it('fixes that the API received before the stored event of their time', async () => {
      const [first, a, b, stored] = received([start, fix(1, 5), fix(2, 5), note(50, 5)])
      const events = [first!, stored!, b!, a!]
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      const { processed } = await deliverInBatches(ports, events, events.length)
      expect(await readAll(ports)).toEqual(want)
      expect(runsOf(processed)).toEqual([1, 1, 2])
    })

    it.each([
      ['before', [5, 6]],
      ['after', [14, 15]],
    ])('new fixes %s a fix that a replay into the kept graph has yet to send', async (_, minutes) => {
      const events = received([start, fix(1, 1), note(50, 20), fix(2, 10), ...fixesAt(3, minutes)])
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, events.slice(0, 4), 1)
      await resetForReplay(ports, TRIP)
      // The replay links the fix of minute 1 to the note, around the fix of minute 10.
      await deliverInBatches(ports, events.slice(0, 3), 3)
      const { processed } = await deliverInBatches(ports, events.slice(4), 2)
      expect(runsOf(processed)).toEqual([2])
      expect(await readGraph(h.graph, TRIP)).toEqual(want.graph)
      await deliverInBatches(ports, [events[3]!], 1)
      expect(await readAll(ports)).toEqual(want)
    })

    it('a fix that a replay into the kept graph sends again, in a run with new ones on both sides', async () => {
      const events = received([start, fix(1, 1), fix(2, 20), fix(3, 10), fix(4, 14), fix(5, 12), fix(6, 8)])
      const [first, before, after, again, since, ...added] = events
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, [first!, before!, after!, again!], 1)
      await resetForReplay(ports, TRIP)
      // The fix of minute 14 is new. It takes the place after the fix of minute 10, which still has its edge to minute 20.
      await deliverInBatches(ports, [first!, before!, since!, after!], 1)
      const { processed } = await deliverInBatches(ports, [again!, ...added], 3)
      expect(runsOf(processed)).toEqual([3])
      expect(await readAll(ports)).toEqual(want)
    })

    it('a fix that arrives while the replay reads the archive, and is not sent again', async () => {
      const events = received([start, fix(1, 1), fix(2, 10), fix(3, 20), fix(4, 30)])
      const [kept, arrived, next] = [events.slice(0, 3), events[3]!, events[4]!]
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, kept, 1)
      await forgetPositions(ports, TRIP)
      await deliverInBatches(ports, [arrived], 1)
      for (const { eventId } of kept) ports.ledger.graphed.delete(eventId)
      await deliverInBatches(ports, [...kept, next], 1)
      expect(await readGraph(h.graph, TRIP)).toEqual(want.graph)
      expect(await ports.ledger.getTripState(TRIP)).toEqual(want.state)
    })

    it.each([
      ['before it sends anything', 0],
      ['after it sent the first event', 1],
    ])('a replay that ends %s, a new fix, and a complete replay', async (_, sent) => {
      const events = received([fix(1, 1), fix(2, 10), fix(3, 20), fix(4, 30)])
      const [kept, arrived] = [events.slice(0, 3), events[3]!]
      const want = await oneByOne(events)
      for (const size of [1, 4]) {
        const ports = await emptyTrip()
        await deliverInBatches(ports, kept, 1)
        await resetForReplay(ports, TRIP)
        await deliverInBatches(ports, [...kept.slice(0, sent), arrived], 1)
        await resetForReplay(ports, TRIP)
        const { processed } = await deliverInBatches(ports, events, size)
        expect(runsOf(processed)).toEqual(size === 1 ? [1, 1, 1, 1] : [4])
        expect([size, await readAll(ports)]).toEqual([size, want])
      }
    })

    /** The writer has read the positions when the replay clears them, and then writes the ones that the event moves. */
    const deliverWhileCleared = async (ports: Ports, env: Envelope) => {
      const updateTripState = async (changes: TripState) => {
        await forgetPositions(ports, TRIP)
        await ports.ledger.updateTripState(changes)
      }
      await deliverInBatches({ ...ports, ledger: { ...ports.ledger, updateTripState } }, [env], 1)
    }

    it('a replay clears the positions while a new first event is written, and sends the trip again', async () => {
      const events = received([fix(1, 1), fix(2, 10), start, fix(3, 20)])
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, events.slice(0, 2), 1)
      await deliverWhileCleared(ports, events[2]!)
      await deliverInBatches(ports, [events[3]!], 1)
      ports.ledger.graphed.clear()
      await deliverInBatches(ports, events, 1)
      expect(await readGraph(h.graph, TRIP)).toEqual(want.graph)
      expect(await ports.ledger.getTripState(TRIP)).toEqual(want.state)
    })

    it.each([1, 3])('a replay clears the positions while a late fix is written, and the event after it is deleted: %i at a time', async (size) => {
      const events = received([fix(1, 1), note(50, 30), fix(2, 10), change(60, 50, 'event_delete')])
      const [kept, late, deletion] = [events.slice(0, 2), events[2]!, events[3]!]
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, kept, 1)
      await deliverWhileCleared(ports, late)
      ports.ledger.graphed.clear()
      // The API has stored the delete, and the writer gets it after the replay.
      await ports.revisions.record(deletion)
      await deliverInBatches(ports, [...kept, late], size)
      await deliverInBatches(ports, [deletion], 1)
      expect(await readGraph(h.graph, TRIP)).toEqual(want.graph)
      expect(await ports.ledger.getTripState(TRIP)).toEqual(want.state)
    })

    it.each<[string, Envelope, Envelope]>([
      ['a note was deleted, and a fix is the last event', change(60, 51, 'event_delete'), fix(20, 60)],
      ['a note was deleted, and another is the last event', change(60, 51, 'event_delete'), note(52, 60)],
      ['a note was moved, and a fix is the last event', change(60, 51, 'event_edit', { newCreatedAt: at(11) }), fix(20, 60)],
    ])('a backlog that arrives during a replay into the kept graph: %s', async (_, revision, last) => {
      const events = received([start, fix(1, 10), note(51, 12), revision, last, ...fixesAt(2, [20, 21, 22, 23]), fix(21, 61)])
      const [kept, backlog, next] = [events.slice(0, 5), events.slice(5, 9), events[9]!]
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, kept, 1)
      await resetForReplay(ports, TRIP)
      await deliverInBatches(ports, [kept[0]!, ...backlog], 5)
      // The delete or the edit, sent again, takes the pointers from the graph. They name the last event before it is sent again.
      await deliverInBatches(ports, [...kept.slice(1), next], 5)
      expect(await readGraph(h.graph, TRIP)).toEqual(want.graph)
      expect(await ports.ledger.getTripState(TRIP)).toEqual(want.state)
    })

    it('the last fix, sent again without its graphed mark, ahead of late ones that belong right before it', async () => {
      const events = received([start, fix(1, 1), fix(2, 20), fix(3, 12), fix(4, 11)])
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      await deliverInBatches(ports, events.slice(0, 3), 3)
      ports.ledger.graphed.delete(events[2]!.eventId)
      const { processed } = await deliverInBatches(ports, events.slice(2), 3)
      expect(runsOf(processed)).toEqual([3])
      // each delivery counts, which only a graphed mark prevents
      expect({ ...(await readAll(ports)), counts: want.counts }).toEqual(want)
    })

    it('an edited fix, a deleted one and one sent before, in the middle of a backlog', async () => {
      const events = received([
        start,
        fix(1, 1),
        note(50, 30),
        ...fixesAt(2, [2, 3, 4, 5, 6, 7, 8, 9, 10]), // the fix of minute 4 moves, the one of minute 6 is deleted
        change(60, 4, 'event_edit', { newCreatedAt: at(8.5) }),
        change(61, 6, 'event_delete'),
      ])
      const known = events.slice(-2)
      const want = await oneByOne(events, known)
      const again = [...events.slice(0, 10), events[4]!, ...events.slice(10)]
      for (const size of [2, 3, 7, 25]) {
        const ports = await emptyTrip()
        for (const revision of known) await ports.revisions.record(revision)
        const { processed } = await deliverInBatches(ports, again, size)
        expect([size, await readAll(ports)]).toEqual([size, want])
        if (size === 25) expect(runsOf(processed)).toEqual([1, 1, 1, 2, 1, 1, 1, 2, 1, 2, 1, 1])
      }
    })

    it('a run whose transaction the server asks to repeat is stored once', async () => {
      const events = received([start, note(50, 9), note(51, 20), ...fixesAt(1, [6, 3, 4, 12, 11, 10])])
      const want = await oneByOne(events)
      const ports = await emptyTrip()
      /** Each transaction is rolled back once before it commits, as after a deadlock. */
      const repeating: Ports['graph'] = {
        ...h.graph,
        transaction: async (work) => {
          const undone = h.graph.transaction(async (run) => {
            await work(run)
            throw new Error('deadlock')
          })
          await expect(undone).rejects.toThrow('deadlock')
          return h.graph.transaction(work)
        },
      }
      const { processed } = await deliverInBatches({ ...ports, graph: repeating }, events, events.length)
      expect(await readAll(ports)).toEqual(want)
      expect(runsOf(processed)).toEqual([1, 1, 1, 3, 3])
    })
  })

  describe.each([
    ['at the end of the trip', [event(0, 'trip_start', 0, { text: 'Drive' }), ...[1, 2, 3, 4, 5, 6].map((n) => fix(n, n))]],
    ['before the first event', [event(21, 'note', 6.5, { text: 'first' }), ...[4, 5, 6, 1, 2, 3].map((n) => fix(n, n))]],
  ])('a crash part way through a run %s, and the batch delivered again', (_, batch) => {
    const later = [fix(7, 7), event(20, 'note', 8, { text: 'after the crash' }), fix(8, 9), fix(9, 10)]
    const SIZES = [1, 2, 3, batch.length, batch.length + 2, 25]

    it('is a run of six fixes', async () => {
      const { processed } = await deliverInBatches(await emptyTrip(), received(batch), batch.length)
      expect(runsOf(processed)).toEqual([1, 6])
    })

    /** The ledger as it is when the Lambda dies at the `call`th use of `method`. */
    const dyingAt = (ports: Ports, method: 'updateTripState' | 'incrementTripCount' | 'markGraphed', call: number) => {
      let calls = 0
      const dying = async (...args: unknown[]) => {
        calls += 1
        if (calls >= call) throw new Error('died')
        await (ports.ledger[method] as (...args: unknown[]) => Promise<void>)(...args)
      }
      return { ...ports, ledger: { ...ports.ledger, [method]: dying } }
    }

    // The first use of each is for the event before the run, the second for the run.
    it.each([
      ['after the commit, before the pointers', 'updateTripState', 2],
      ['after the pointers, before the count', 'incrementTripCount', 2],
      ['before the first graphed mark', 'markGraphed', 2],
      ['after two graphed marks', 'markGraphed', 4],
      ['before the last graphed mark', 'markGraphed', 7],
    ] as const)('%s', async (_, method, call) => {
      const events = received([...batch, ...later])
      const want = await oneByOne(events)
      for (const size of SIZES) {
        const ports = await emptyTrip()
        await expect(
          deliverInBatches(dyingAt(ports, method, call), events.slice(0, batch.length), batch.length),
        ).rejects.toThrow('died')
        await deliverInBatches(ports, events, size)
        const got = await readAll(ports)
        // a fix counted before the crash is counted again
        if (method === 'markGraphed') got.counts = want.counts
        expect([size, got]).toEqual([size, want])
      }
    })

    // The marks go out together, so any of them can be the ones that arrive.
    it.each([
      ['the first two', [0, 1, 2]],
      ['the last two', [0, 5, 6]],
      ['every other one', [0, 2, 4, 6]],
    ])('with the graphed marks of %s in the ledger', async (_, marked) => {
      const events = received([...batch, ...later])
      const want = await oneByOne(events)
      for (const size of SIZES) {
        const ports = await emptyTrip()
        await deliverInBatches(ports, events.slice(0, batch.length), batch.length)
        for (const [i, env] of events.entries()) {
          if (!marked.includes(i)) ports.ledger.graphed.delete(env.eventId)
        }
        await deliverInBatches(ports, events, size)
        expect([size, { ...(await readAll(ports)), counts: want.counts }]).toEqual([size, want])
      }
    })
  })

  describe('edits, deletes and stays around a run', () => {
    const change = (n: number, target: number, type: 'event_edit' | 'event_delete', over: Partial<Envelope>) =>
      event(n, type, 600 + n, { ...over, meta: { targetEventId: eid(730_000 + target), ...over.meta } })
    const del = (n: number, target: number) => change(n, target, 'event_delete', {})
    const move = (n: number, target: number, minute: number) =>
      change(n, target, 'event_edit', { meta: { newCreatedAt: at(minute) } })
    const stay = (n: number, from: number, to: number) =>
      event(n, 'stay', from, {
        tzOffsetMin: null,
        meta: { lat: 37.7, lon: -122.4, start: at(from), end: at(to), durationMin: to - from },
      })
    const drive = [
      event(0, 'trip_start', 0, { text: 'Drive' }),
      fix(1, 1),
      fix(2, 2),
      stay(60, 1.5, 2.5),
      fix(3, 3),
      del(40, 2), // after its fix was written
      fix(4, 4),
      event(20, 'note', 4.5, { text: 'by the fourth fix' }),
      fix(5, 5),
      move(41, 4, 2.7), // after its fix was written, between two others
      fix(6, 6),
      fix(7, 7),
      stay(61, 8.5, 9.5),
      del(42, 9), // before its fix arrives
      move(43, 12, 30), // before its fix arrives, to the end of the trip
      fix(8, 8),
      fix(9, 9),
      fix(10, 10),
      fix(11, 11),
      fix(12, 12),
      fix(13, 13),
      change(44, 20, 'event_edit', { text: 'by the fourth fix, edited' }),
      fix(14, 14),
      fix(15, 15),
      del(45, 14),
      fix(16, 16),
      fix(17, 17),
    ]

    it.each([
      ['recorded as they are received, as the API does with each', true],
      ['known only once their records arrive', false],
    ])('%s: every batch size gives the trip of one event per batch', async (_, recorded) => {
      const events = received(drive)
      const known = recorded ? events.filter((env) => env.type === 'event_edit' || env.type === 'event_delete') : []
      const want = await oneByOne(events, known)
      const ids = want.graph.nodes.map((node) => node.id)
      expect(ids).toEqual(expect.arrayContaining([1, 4, 12, 13, 17].map((n) => eid(730_000 + n))))
      for (const gone of [2, 9, 14, 60, 61]) expect(ids).not.toContain(eid(730_000 + gone))
      for (const size of [2, 3, 7, 25, drive.length]) {
        const ports = await emptyTrip()
        for (const revision of known) await ports.revisions.record(revision)
        const { processed } = await deliverInBatches(ports, events, size)
        expect([size, await readAll(ports)]).toEqual([size, want])
        expect(processed.some((line) => (line.runSize as number) > 1)).toBe(true)
      }
    })

    it.each([
      ['fixes at the end of the trip', 0],
      ['late fixes', 20 * 60],
    ])('a stay stored through the other trigger at the same moment as %s', async (_, minute) => {
      const MIDNIGHT = 14 * 60
      const events = received([
        event(20, 'note', minute, { text: 'before or after the fixes' }),
        ...Array.from({ length: 12 }, (_, i) => fix(1 + i, MIDNIGHT - 6 + i)),
      ])
      const afterMidnight = { ...stay(62, MIDNIGHT + 1, MIDNIGHT + 4), tzOffsetMin: PDT }
      const want = await oneByOne([...events, afterMidnight])
      for (let round = 1; round <= 5; round += 1) {
        const ports = await emptyTrip()
        await Promise.all([deliverInBatches(ports, events, 25), deliverInBatches(ports, [afterMidnight], 1)])
        expect([round, await readAll(ports)]).toEqual([round, want])
      }
    })
  })

  it.each([
    ['before', [2, 0, 1]],
    ['after', [0, 1, 2]],
    ['between', [0, 2, 1]],
  ])('a trip_delete in the batch %s the fixes leaves nothing of the trip', async (_, order) => {
    const parts = [
      [event(0, 'trip_start', 0, { text: 'Drive' }), fix(1, 1), fix(2, 2), fix(3, 3)],
      [fix(4, 4), fix(5, 5), fix(6, 6)],
      [event(50, 'trip_delete', 100)],
    ]
    const events = received(order.flatMap((i) => parts[i]!))
    for (const size of [events.length, 2]) {
      const ports = await emptyTrip()
      const { processed, forwarded } = await deliverInBatches(ports, events, size)
      const [left] = await h.graph.read(
        `MATCH (n) WHERE n.eventId IN $ids OR n.tripId = $trip OR n.key STARTS WITH $trip RETURN count(n) AS n`,
        { ids: events.map((env) => env.eventId), trip: TRIP },
      )
      expect([size, left]).toEqual([size, { n: 0 }])
      const state = await ports.ledger.getTripState(TRIP)
      expect(state?.deletedAt).toBeDefined()
      expect(state?.lastEventId).toBeUndefined()
      expect(ports.ledger.graphed.size).toBe(events.length)
      expect([...forwarded].sort()).toEqual(events.map((env) => env.eventId).sort())
      if (size === events.length) {
        // the tombstone is stored before the batch is written, so none of its fixes is
        expect(forwarded[0]).toBe(eid(730_050))
        expect(processed.map((line) => line.outcome).filter((outcome) => outcome === 'ignored')).toHaveLength(7)
      }
    }
  })
})
