import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { botReplyIdFor, newSeq, type Envelope, type Logger } from '@wos/shared'
import { removeEvent } from '../src/revise.js'
import { writeEnvelope, type WriterPorts } from '../src/writer.js'
import {
  dockerUp,
  eid,
  makeEnvelope,
  resetForReplay,
  seededRandom,
  shuffled,
  startHarness,
  type Harness,
} from './harness.js'

const external = process.env.WOS_GRAPH_URI !== undefined
const BASE = Date.UTC(2026, 7, 21, 14, 0, 0)
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString()

/** Trips of this file share the prefix, so a run against an external database can remove them. */
const PREFIX = 'test-reply-'

/** Everything the writer maintains for a trip, in a form two trips can be compared by. */
async function readTrip(h: Harness, tripId: string) {
  const q = (cypher: string) => h.graph.read(cypher, { tripId })
  const trip = `MATCH (t:Trip {tripId:$tripId})`
  return {
    events: await q(
      `${trip}-[:INCLUDES]->(e:Event) WITH e ORDER BY e.t, e.eventId
       RETURN e.eventId AS id, e.type AS type, e.text AS text, e.t AS t, e:Geo AS geo`,
    ),
    next: await q(
      `${trip}-[:INCLUDES]->(a:Event)-[r:NEXT]->(b:Event) WITH a, b, r ORDER BY a.t, b.t
       RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec`,
    ),
    track: await q(
      `${trip}-[:INCLUDES]->(a:Event)-[r:TRACK]->(b:Event) WITH a, b, r ORDER BY a.t, b.t
       RETURN a.eventId AS a, b.eventId AS b, r.dtSec AS dtSec, r.meters AS meters`,
    ),
    anchors: await q(
      `${trip}-[:INCLUDES]->(e:Event)-[r:AT]->(g:Event) WITH e, g, r ORDER BY e.eventId
       RETURN e.eventId AS e, g.eventId AS g, r.dtSec AS dtSec`,
    ),
    replies: await q(
      `${trip}-[:INCLUDES]->(r:Event)-[:REPLIES_TO]->(e:Event) WITH r, e ORDER BY r.eventId
       RETURN r.eventId AS r, e.eventId AS e`,
    ),
    first: await q(`${trip}-[:FIRST]->(e) RETURN e.eventId AS id`),
    trip: await q(`${trip} RETURN t.name AS name, t.status AS status`),
    days: await q(`${trip}-[:COVERS]->(d:Day) WITH d ORDER BY d.date RETURN d.date AS date`),
    on: await q(
      `${trip}-[:INCLUDES]->(e:Event)-[:ON]->(d:Day) WITH e, d ORDER BY e.t, e.eventId
       RETURN e.eventId AS e, d.date AS date`,
    ),
  }
}

/** Rename ids so a trip can be compared with a reference trip written elsewhere. */
const relative = (snapshot: unknown, idBase: number): unknown =>
  JSON.parse(
    JSON.stringify(snapshot).replace(/0197d2a6-0000-4000-8000-(\d{12})/g, (_, n: string) =>
      String(Number(n) - idBase),
    ),
  )

describe.skipIf(!dockerUp && !external)('a bot reply goes with its question', () => {
  let h: Harness
  const untrippedIds: string[] = []
  beforeAll(async () => {
    h = await startHarness()
  })
  afterAll(async () => {
    if (h && external) {
      await h.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip) WHERE t.tripId STARTS WITH $prefix
           OPTIONAL MATCH (t)-[:INCLUDES|COVERS]->(n) DETACH DELETE n, t`,
          { prefix: PREFIX },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, { prefix: PREFIX })
        await run(`MATCH (e:Event) WHERE e.eventId IN $ids DETACH DELETE e`, { ids: untrippedIds })
      })
    }
    await h?.stop()
  })

  type Ports = ReturnType<Harness['makePorts']>

  let receipt = 0
  const stamp = (env: Envelope): Envelope => ({
    ...env,
    seq: newSeq(1_795_000_000_000 + (receipt += 1) * 1000),
  })

  /**
   * A trip with a located photo that asks `@bot`, between two fixes, so that
   * its delete changes NEXT, TRACK and the AT anchors. The reply comes a
   * minute later and borrows its place from the photo.
   */
  const scenario = (idBase: number, tripId: string) => {
    const id = (n: number) => eid(idBase + n)
    const event = (n: number, type: Envelope['type'], minute: number, over: Partial<Envelope> = {}) =>
      makeEnvelope({ eventId: id(n), type, tripId, createdAt: at(minute), text: null, ...over })
    const fix = (n: number, minute: number) =>
      event(n, 'location_stream', minute, { meta: { lat: 44.3 + n * 0.001, lon: -68.2 - n * 0.0007 } })
    const question = event(4, 'photo', 8, {
      text: '@bot what bird is this?',
      meta: { lat: 44.3035, lon: -68.2025 },
    })
    const reply = event(5, 'bot_reply', 9, { text: 'A great blue heron.', meta: { replyTo: question.eventId } })
    const deletion = makeEnvelope({
      eventId: id(9),
      type: 'event_delete',
      tripId,
      createdAt: at(30),
      meta: { targetEventId: question.eventId },
    })
    const others = [
      event(0, 'trip_start', 0, { text: 'Maine' }),
      fix(1, 2),
      event(2, 'note', 4, { text: 'a heron on the flats' }),
      fix(3, 6),
      event(6, 'note', 12, { text: 'tide coming in' }),
      fix(7, 14),
    ]
    /** The trip as captured, in time order. */
    const captured = [...others.slice(0, 4), question, reply, ...others.slice(4)]
    return { tripId, idBase, others, question, reply, deletion, captured }
  }
  type Scenario = ReturnType<typeof scenario>

  /**
   * Compare with a trip in which the question was never asked, written under
   * ids 50 higher. The next live event must attach to the surviving head in
   * both.
   */
  const expectSameAsReference = async (s: Scenario, ports: Ports) => {
    const ref = scenario(s.idBase + 50, `${s.tripId}-ref`)
    const refPorts = h.makePorts()
    for (const env of ref.others) await writeEnvelope(stamp(env), refPorts)
    const later = (trip: Scenario) =>
      makeEnvelope({
        eventId: eid(trip.idBase + 10),
        type: 'location',
        tripId: trip.tripId,
        createdAt: at(40),
        meta: { lat: 44.4, lon: -68.3 },
      })
    await writeEnvelope(stamp(later(ref)), refPorts)
    await writeEnvelope(stamp(later(s)), ports)
    expect(relative(await readTrip(h, s.tripId), s.idBase)).toEqual(
      relative(await readTrip(h, ref.tripId), ref.idBase),
    )
  }

  /** The trip's counts of photos and replies, which the question and its reply raised. */
  const countsOf = (s: Scenario, ports: Ports) =>
    ['Photo', 'Reply'].map((label) => ports.ledger.counts.get(`${s.tripId}/${label}`) ?? 0)

  const stored = (ids: string[]) =>
    h.graph.read(`MATCH (e:Event) WHERE e.eventId IN $ids RETURN e.eventId AS id ORDER BY id`, { ids })

  const orders: [string, (s: Scenario) => Envelope[]][] = [
    ['the reply before the delete', (s) => [...s.captured, s.deletion]],
    ['the reply after the delete', (s) => [...s.captured.filter((e) => e !== s.reply), s.deletion, s.reply]],
    ['the delete before both, as on a replay after the ledger was prepared', (s) => [s.deletion, ...s.captured]],
    ...[7, 42, 1337].map((seed): [string, (s: Scenario) => Envelope[]] => [
      `late uploads, seed ${seed}`,
      (s) => {
        // the reply always follows its question, which the responder answers once it is stored
        const random = seededRandom(seed)
        const order = shuffled([...s.others, s.question], random)
        const insertAfterQuestion = (env: Envelope) => {
          const from = order.indexOf(s.question) + 1
          order.splice(from + Math.floor(random() * (order.length - from + 1)), 0, env)
        }
        insertAfterQuestion(s.reply)
        insertAfterQuestion(s.deletion)
        return order
      },
    ]),
  ]

  it.each(orders)('%s: the trip equals one where the question was never asked', async (name, order) => {
    const index = orders.findIndex(([n]) => n === name)
    const s = scenario(900_000 + index * 100, `${PREFIX}order-${index}`)
    const ports = h.makePorts()
    for (const env of order(s)) await writeEnvelope(stamp(env), ports)
    expect(await stored([s.question.eventId, s.reply.eventId])).toEqual([])
    expect(countsOf(s, ports)).toEqual([0, 0])
    await expectSameAsReference(s, ports)
  })

  it('the reply is written with its edge, then removed by the delete of its question', async () => {
    const s = scenario(901_000, `${PREFIX}edge`)
    const ports = h.makePorts()
    for (const env of s.captured) expect(await writeEnvelope(stamp(env), ports)).toBe('graphed')
    expect((await readTrip(h, s.tripId)).replies).toEqual([{ r: s.reply.eventId, e: s.question.eventId }])
    expect(countsOf(s, ports)).toEqual([1, 1])
    expect(await writeEnvelope(stamp(s.deletion), ports)).toBe('graphed')
    expect(countsOf(s, ports)).toEqual([0, 0])
    await expectSameAsReference(s, ports)
  })

  it('a reply that arrives after the delete is ignored and never counted', async () => {
    const s = scenario(902_000, `${PREFIX}late`)
    const ports = h.makePorts()
    for (const env of [...s.others, s.question, s.deletion]) await writeEnvelope(stamp(env), ports)
    expect(await writeEnvelope(stamp(s.reply), ports)).toBe('ignored')
    expect(ports.ledger.counts.has(`${s.tripId}/Reply`)).toBe(false)
    await expectSameAsReference(s, ports)
  })

  it('an edit of the question leaves its reply', async () => {
    const s = scenario(903_000, `${PREFIX}edit`)
    const ports = h.makePorts()
    const edit = makeEnvelope({
      eventId: eid(903_011),
      type: 'event_edit',
      tripId: s.tripId,
      createdAt: at(30),
      text: '@bot which heron is this?',
      meta: { targetEventId: s.question.eventId },
    })
    for (const env of [...s.captured, edit]) await writeEnvelope(stamp(env), ports)
    expect((await readTrip(h, s.tripId)).replies).toEqual([{ r: s.reply.eventId, e: s.question.eventId }])
  })

  it('duplicate delivery of the delete and the reply changes nothing', async () => {
    const s = scenario(904_000, `${PREFIX}dup`)
    const ports = h.makePorts()
    const all = [...s.captured, s.deletion].map(stamp)
    for (const env of all) await writeEnvelope(env, ports)
    const before = await readTrip(h, s.tripId)
    const counts = new Map(ports.ledger.counts)
    for (const env of all) expect(await writeEnvelope(env, ports)).toBe('duplicate')
    // and after a crash that lost the graphed markers of the reply and the delete
    for (const env of [s.reply, s.deletion]) ports.ledger.graphed.delete(env.eventId)
    expect(await writeEnvelope(all.find((env) => env.eventId === s.deletion.eventId)!, ports)).toBe('graphed')
    expect(await writeEnvelope(all.find((env) => env.eventId === s.reply.eventId)!, ports)).toBe('ignored')
    expect(await readTrip(h, s.tripId)).toEqual(before)
    expect(ports.ledger.counts).toEqual(counts)
    await expectSameAsReference(s, ports)
  })

  it('a crash after the reply was removed and before the question was is repaired on redelivery', async () => {
    const s = scenario(905_000, `${PREFIX}crash`)
    const ports = h.makePorts()
    for (const env of s.captured) await writeEnvelope(stamp(env), ports)
    let transactions = 0
    const dying: WriterPorts = {
      ...ports,
      graph: {
        ...ports.graph,
        transaction: async (work) => {
          transactions += 1
          // the first removes the reply, the second would remove the question
          if (transactions === 2) throw new Error('crash')
          return ports.graph.transaction(work)
        },
      },
    }
    const deletion = stamp(s.deletion)
    await expect(writeEnvelope(deletion, dying)).rejects.toThrow('crash')
    expect(await stored([s.question.eventId, s.reply.eventId])).toEqual([{ id: s.question.eventId }])
    expect(await writeEnvelope(deletion, ports)).toBe('graphed')
    await expectSameAsReference(s, ports)
  })

  it('a reply whose question’s delete lands in the revisions while it is written removes itself', async () => {
    // The API records a delete before it sends it, so the revision store can
    // hold the question's delete while the reply ahead of it on the trip's
    // partition is written.
    const s = scenario(913_000, `${PREFIX}race`)
    const ports = h.makePorts()
    for (const env of [...s.others, s.question]) await writeEnvelope(stamp(env), ports)
    const deletion = stamp(s.deletion)
    let reads = 0
    const racing: WriterPorts = {
      ...ports,
      revisions: {
        ...ports.revisions,
        get: async (tripId, eventId) => {
          const revision = await ports.revisions.get(tripId, eventId)
          if (eventId === s.question.eventId && (reads += 1) === 1) await ports.revisions.record(deletion)
          return revision
        },
      },
    }
    expect(await writeEnvelope(stamp(s.reply), racing)).toBe('ignored')
    expect(await stored([s.reply.eventId])).toEqual([])
    expect(countsOf(s, ports)).toEqual([1, 0])
    expect(await writeEnvelope(deletion, ports)).toBe('graphed')
    expect(countsOf(s, ports)).toEqual([0, 0])
    await expectSameAsReference(s, ports)
  })

  it('logs the replies a delete removes, with the question', async () => {
    const s = scenario(906_000, `${PREFIX}log`)
    const lines: unknown[] = []
    const log: Logger = {
      debug: () => {},
      info: (msg, fields) => {
        if (msg === 'replies removed') lines.push(fields)
      },
      warn: () => {},
      error: () => {},
    }
    const ports = h.makePorts()
    for (const env of s.captured) await writeEnvelope(stamp(env), { ...ports, log })
    expect(lines).toEqual([])
    await writeEnvelope(stamp(s.deletion), { ...ports, log })
    expect(lines).toEqual([{ tripId: s.tripId, eventId: s.question.eventId, replyIds: [s.reply.eventId] }])
  })

  it('a new delete of the question removes a reply that an older version kept', async () => {
    // Older versions removed a deleted question with its REPLIES_TO edge and
    // kept the reply, which had no `replyTo`. The responder derived the reply's
    // id from the question's.
    const s = scenario(914_000, `${PREFIX}orphan`)
    const reply = { ...s.reply, eventId: botReplyIdFor(s.question.eventId) }
    const ports = h.makePorts()
    for (const env of [...s.others, s.question, reply]) await writeEnvelope(stamp(env), ports)
    await h.graph.transaction((run) =>
      run(`MATCH (r:Reply {eventId:$id}) REMOVE r.replyTo`, { id: reply.eventId }),
    )
    await ports.revisions.record(stamp(s.deletion))
    await removeEvent(s.tripId, s.question.eventId, ports)
    expect(await stored([s.question.eventId, reply.eventId])).toEqual([{ id: reply.eventId }])

    const again = stamp({ ...s.deletion, eventId: eid(914_008) })
    expect(await writeEnvelope(again, ports)).toBe('graphed')
    expect(await stored([reply.eventId])).toEqual([])
    expect(countsOf(s, ports)).toEqual([0, 0])
    await expectSameAsReference(s, ports)
  })

  describe('just replay --reset', () => {
    it('removes a reply that a version without this rule stored after its question was deleted', async () => {
      const s = scenario(907_000, `${PREFIX}replay`)
      const ports = h.makePorts()
      const sent = [...s.captured.filter((e) => e !== s.reply), s.deletion, s.reply].map(stamp)
      // a writer that could not see the question's delete stores the reply, without an edge
      const blind: WriterPorts = {
        ...ports,
        revisions: {
          ...ports.revisions,
          get: async (tripId, eventId) =>
            eventId === s.question.eventId ? undefined : ports.revisions.get(tripId, eventId),
        },
      }
      for (const env of sent) {
        expect(await writeEnvelope(env, env.eventId === s.reply.eventId ? blind : ports)).not.toBe('duplicate')
      }
      expect(await stored([s.reply.eventId])).toEqual([{ id: s.reply.eventId }])

      await resetForReplay(ports, s.tripId)
      for (const env of sent) await writeEnvelope(env, ports)
      expect(await stored([s.question.eventId, s.reply.eventId])).toEqual([])
      await expectSameAsReference(s, ports)
    })
  })

  describe('untripped', () => {
    const untripped = (base: number) => {
      const question = makeEnvelope({
        eventId: eid(base),
        type: 'note',
        createdAt: at(600),
        text: '@bot where am I?',
      })
      const reply = (n: number) =>
        makeEnvelope({
          eventId: eid(base + n),
          type: 'bot_reply',
          createdAt: at(600 + n),
          text: `Answer ${n}.`,
          meta: { replyTo: question.eventId },
        })
      const deletion = makeEnvelope({
        eventId: eid(base + 9),
        type: 'event_delete',
        createdAt: at(620),
        meta: { targetEventId: question.eventId },
      })
      untrippedIds.push(question.eventId, eid(base + 1), eid(base + 2))
      return { question, replies: [reply(1), reply(2)], deletion }
    }
    const edges = (ids: string[]) =>
      h.graph.read(
        `MATCH (r:Event)-[:REPLIES_TO]->(q:Event) WHERE r.eventId IN $ids
         RETURN r.eventId AS r, q.eventId AS q ORDER BY r`,
        { ids },
      )

    it('a reply gets its REPLIES_TO edge, and every reply goes with the question', async () => {
      const u = untripped(908_000)
      const ports = h.makePorts()
      for (const env of [u.question, ...u.replies]) await writeEnvelope(stamp(env), ports)
      const ids = [u.question, ...u.replies].map((env) => env.eventId)
      expect(await edges(ids)).toEqual(u.replies.map((r) => ({ r: r.eventId, q: u.question.eventId })))
      expect(await writeEnvelope(stamp(u.deletion), ports)).toBe('graphed')
      expect(await stored(ids)).toEqual([])
    })

    it('a reply that arrives after the delete is ignored', async () => {
      const u = untripped(909_000)
      const ports = h.makePorts()
      for (const env of [u.question, u.deletion]) await writeEnvelope(stamp(env), ports)
      for (const reply of u.replies) expect(await writeEnvelope(stamp(reply), ports)).toBe('ignored')
      expect(await stored([u.question, ...u.replies].map((env) => env.eventId))).toEqual([])
    })

    it('a reply stored while the delete runs on another partition removes itself', async () => {
      // An untripped reply is keyed by its own id and the question by the
      // device, so the delete can look for replies before this one is stored.
      const u = untripped(910_000)
      const ports = h.makePorts()
      await writeEnvelope(stamp(u.question), ports)
      const [reply] = u.replies
      let reads = 0
      const racing: WriterPorts = {
        ...ports,
        revisions: {
          ...ports.revisions,
          get: async (tripId, eventId) => {
            const revision = await ports.revisions.get(tripId, eventId)
            if (eventId === u.question.eventId && (reads += 1) === 1) {
              expect(await writeEnvelope(stamp(u.deletion), ports)).toBe('graphed')
            }
            return revision
          },
        },
      }
      expect(await writeEnvelope(stamp(reply!), racing)).toBe('ignored')
      expect(await stored([u.question.eventId, reply!.eventId])).toEqual([])
    })

    it('a reply written before its question, as a replay can, goes with the question', async () => {
      // A replay sends both, and the reply's partition can run ahead of the
      // question's, so the reply is stored without an edge.
      const u = untripped(911_000)
      const ports = h.makePorts()
      for (const env of [...u.replies, u.question]) expect(await writeEnvelope(stamp(env), ports)).toBe('graphed')
      const ids = [u.question, ...u.replies].map((env) => env.eventId)
      expect(await edges(ids)).toEqual([])
      const deletion = stamp(u.deletion)
      expect(await writeEnvelope(deletion, ports)).toBe('graphed')
      expect(await stored(ids)).toEqual([])
      expect(await writeEnvelope(deletion, ports)).toBe('duplicate')
    })

    it('a reply stored without replyTo or an edge, as older versions stored one, goes with the question', async () => {
      const u = untripped(912_000)
      // the responder derives the reply's id from the question's
      const reply = { ...u.replies[0]!, eventId: botReplyIdFor(u.question.eventId) }
      untrippedIds.push(reply.eventId)
      const ports = h.makePorts()
      for (const env of [u.question, reply]) await writeEnvelope(stamp(env), ports)
      await h.graph.transaction(async (run) => {
        await run(`MATCH (r:Reply {eventId:$id}) REMOVE r.replyTo`, { id: reply.eventId })
        await run(`MATCH (r:Reply {eventId:$id})-[e:REPLIES_TO]->() DELETE e`, { id: reply.eventId })
      })
      const deletion = stamp(u.deletion)
      expect(await writeEnvelope(deletion, ports)).toBe('graphed')
      expect(await stored([u.question.eventId, reply.eventId])).toEqual([])
      // delivered again after a crash that lost its graphed marker
      ports.ledger.graphed.delete(deletion.eventId)
      expect(await writeEnvelope(deletion, ports)).toBe('graphed')
      expect(await stored([u.question.eventId, reply.eventId])).toEqual([])
    })
  })
})
