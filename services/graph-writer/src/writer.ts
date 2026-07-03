import {
  haversineMeters,
  isBotEvent,
  localDayOf,
  type Envelope,
  type GraphClient,
  type RunFn,
} from '@wos/shared'
import { geoOf } from '@wos/shared'
import { labelsFor, nodePropsFor } from './labels.js'

/** Chain pointers + trip window kept in the ledger (PRD §5.7) so the live-capture fast path needs no graph reads. */
export interface TripState {
  tripId: string
  name?: string
  startedAt?: string
  endedAt?: string
  summary?: string
  tz?: number | null
  status?: 'live' | 'archived'
  lastEventId?: string
  lastEventT?: number
  lastEventSeq?: string
  lastGeoEventId?: string
  lastGeoEventT?: number
  lastGeoEventSeq?: string
  lastGeoLat?: number
  lastGeoLon?: number
  firstEventId?: string
  firstEventT?: number
  firstEventSeq?: string
}

export interface WriterLedger {
  /** graphedAt marker — a field of our own so the archiver can't clobber it. */
  hasGraphed(eventId: string): Promise<boolean>
  markGraphed(eventId: string): Promise<void>
  getTripState(tripId: string): Promise<TripState | undefined>
  /** SET of pointer/meta fields — never counts (those are atomic ADDs). */
  updateTripState(state: TripState): Promise<void>
  /**
   * Atomic per-label counter. Stays arrive on the derived topic concurrently
   * with the events topic; an atomic ADD keeps them from racing the
   * read-modify-write of the pointer fields.
   */
  incrementTripCount(tripId: string, label: string): Promise<void>
}

export interface WriterPorts {
  graph: GraphClient
  ledger: WriterLedger
  produceBotJob: (envelope: Envelope) => Promise<void>
}

export type WriteOutcome = 'graphed' | 'duplicate' | 'ignored'

interface Neighbor {
  eventId: string
  t: number
  seq: string
  lat?: number
  lon?: number
}

const seqOf = (env: Envelope): string => env.seq ?? ''

/**
 * Write one envelope into the graph (PRD §6.2): append fast path when the
 * event is at (or past) the head of the trip's temporal spine, splice
 * otherwise. Everything runs in one transaction (aura) / one sequential unit
 * (neptune); per-trip ordering is guaranteed by the partition key.
 */
export async function writeEnvelope(env: Envelope, ports: WriterPorts): Promise<WriteOutcome> {
  if (await ports.ledger.hasGraphed(env.eventId)) {
    return 'duplicate'
  }

  const labels = labelsFor(env)
  const props = nodePropsFor(env)
  const t = props.t as number
  const geo = geoOf(env)

  if (!env.tripId) {
    // Untripped events exist as standalone nodes — no spines to maintain.
    await ports.graph.transaction(async (run) => {
      await mergeEventNode(run, labels, props)
    })
    await finish(env, ports)
    return 'graphed'
  }

  const tripId = env.tripId
  const state: TripState = (await ports.ledger.getTripState(tripId)) ?? { tripId }
  const day = localDayOf(env.createdAt, env.tzOffsetMin, state.tz)
  const isStay = env.type === 'stay'
  const fastPath =
    state.lastEventT === undefined ||
    t > state.lastEventT ||
    (t === state.lastEventT && seqOf(env) >= (state.lastEventSeq ?? ''))

  await ports.graph.transaction(async (run) => {
    // Splice needs its temporal neighbors BEFORE the new node exists (§6.2).
    let pred: Neighbor | undefined
    let succ: Neighbor | undefined
    let geoPred: Neighbor | undefined
    let geoSucc: Neighbor | undefined
    if (!isStay && !fastPath) {
      ;[pred, succ] = await Promise.all([
        neighborQuery(run, tripId, t, seqOf(env), 'pred'),
        neighborQuery(run, tripId, t, seqOf(env), 'succ'),
      ])
      if (geo) {
        ;[geoPred, geoSucc] = await Promise.all([
          neighborQuery(run, tripId, t, seqOf(env), 'pred', true),
          neighborQuery(run, tripId, t, seqOf(env), 'succ', true),
        ])
      }
    }

    await ensureTrip(run, env, state)
    await mergeEventNode(run, labels, props)
    await run(
      `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
       MERGE (t)-[:INCLUDES]->(e)`,
      { tripId, eventId: env.eventId },
    )
    await wireDay(run, tripId, env.eventId, day, env.tzOffsetMin ?? state.tz ?? null)

    if (isStay) {
      // Stays span the track — INCLUDES/ON only (§6.2). No chains, no pointers.
      return
    }

    if (fastPath) {
      // lastEventId === env.eventId means WE are already the head: a crash
      // landed between the pointer write and markGraphed. Re-running the
      // chain writes would create a NEXT self-loop — skip them (the earlier
      // graph tx committed atomically).
      if (state.lastEventId !== undefined && state.lastEventId !== env.eventId) {
        await run(
          `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
           MERGE (p)-[r:NEXT]->(n) SET r.dtSec = $dtSec`,
          { predId: state.lastEventId, newId: env.eventId, dtSec: (t - state.lastEventT!) / 1000 },
        )
      } else if (state.lastEventId === undefined) {
        await run(
          `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
           MERGE (t)-[:FIRST]->(e)`,
          { tripId, eventId: env.eventId },
        )
      }
      if (geo && state.lastGeoEventId !== undefined && state.lastGeoEventId !== env.eventId) {
        await run(
          `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
           MERGE (p)-[r:TRACK]->(n) SET r.dtSec = $dtSec, r.meters = $meters`,
          {
            predId: state.lastGeoEventId,
            newId: env.eventId,
            dtSec: (t - state.lastGeoEventT!) / 1000,
            meters: haversineMeters(state.lastGeoLat!, state.lastGeoLon!, geo.lat, geo.lon),
          },
        )
      }
    } else {
      await spliceChain(run, 'NEXT', env.eventId, t, pred, succ, false)
      if (geo) {
        await spliceChain(run, 'TRACK', env.eventId, t, geoPred, geoSucc, true, geo)
      }
      // New-earliest event takes over FIRST (§6.2).
      if (state.firstEventT === undefined || isBefore(t, seqOf(env), state.firstEventT, state.firstEventSeq ?? '')) {
        await run(`MATCH (t:Trip {tripId:$tripId})-[f:FIRST]->(:Event) DELETE f`, { tripId })
        await run(
          `MATCH (t:Trip {tripId:$tripId}), (e:Event {eventId:$eventId})
           MERGE (t)-[:FIRST]->(e)`,
          { tripId, eventId: env.eventId },
        )
      }
    }

    // AT anchoring (§6.1): non-Geo events anchor to the nearest-in-time Geo
    // within 15 min; a new Geo steals anchors it is strictly closer for
    // (deterministic tie-break keeps insertion order irrelevant).
    if (!geo) {
      await run(
        `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo)
         WHERE NOT g:Stay AND abs(g.t - $t) <= 900000
         WITH g ORDER BY abs(g.t - $t) ASC, g.t ASC, g.eventId ASC LIMIT 1
         MATCH (e:Event {eventId:$eventId})
         MERGE (e)-[at:AT]->(g) SET at.dtSec = abs($t - g.t) / 1000.0`,
        { tripId, eventId: env.eventId, t },
      )
    } else {
      await run(
        `MATCH (gNew:Event {eventId:$geoId})
         MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
         WHERE NOT e:Geo AND e.eventId <> $geoId AND abs(e.t - $t) <= 900000
         OPTIONAL MATCH (e)-[old:AT]->(g:Geo)
         WITH gNew, e, old, g, abs(e.t - $t) / 1000.0 AS newDt
         WHERE old IS NULL
            OR newDt < old.dtSec
            OR (newDt = old.dtSec AND ($t < g.t OR ($t = g.t AND gNew.eventId < g.eventId)))
         DELETE old
         CREATE (e)-[:AT {dtSec: newDt}]->(gNew)`,
        { tripId, geoId: env.eventId, t },
      )
    }

    if (env.type === 'bot_reply' && typeof env.meta.replyTo === 'string') {
      await run(
        `MATCH (r:Event {eventId:$replyId}), (q:Event {eventId:$questionId})
         MERGE (r)-[:REPLIES_TO]->(q)`,
        { replyId: env.eventId, questionId: env.meta.replyTo },
      )
    }
  })

  if (!isStay) {
    // Pointer/meta writes stay on the events-topic path only, which is
    // single-writer per trip (partition ordering); stays ride the derived
    // topic concurrently and must not read-modify-write this state.
    updateStatePointers(state, env, t, geo)
    applyTripSpecialsToState(state, env)
    await ports.ledger.updateTripState(state)
  }
  await ports.ledger.incrementTripCount(tripId, labels[1]!)
  await finish(env, ports)
  return 'graphed'
}

const isBefore = (t1: number, seq1: string, t2: number, seq2: string): boolean =>
  t1 < t2 || (t1 === t2 && seq1 < seq2)

async function finish(env: Envelope, ports: WriterPorts): Promise<void> {
  // Bot job BEFORE the graphed marker: a crash in between redelivers the
  // record and re-produces the job (the responder's deterministic reply
  // eventId dedupes), whereas the reverse order would lose the @bot ask
  // forever behind the duplicate short-circuit.
  if (isBotEvent(env)) {
    await ports.produceBotJob(env)
  }
  await ports.ledger.markGraphed(env.eventId)
}

async function mergeEventNode(
  run: RunFn,
  labels: string[],
  props: Record<string, string | number>,
): Promise<void> {
  // Labels can't be parameterized — they come from the §3.3 whitelist only.
  await run(`MERGE (e:Event {eventId:$eventId}) SET e:${labels.join(':')} SET e += $props`, {
    eventId: props.eventId,
    props,
  })
}

async function ensureTrip(run: RunFn, env: Envelope, state: TripState): Promise<void> {
  await run(`MERGE (t:Trip {tripId:$tripId})`, { tripId: env.tripId })
  if (env.type === 'trip_start') {
    await run(
      `MATCH (t:Trip {tripId:$tripId})
       SET t.name = $name, t.startedAt = $startedAt, t.tz = $tz, t.status = $status`,
      {
        tripId: env.tripId,
        name: env.text ?? env.tripId,
        startedAt: env.createdAt,
        tz: env.tzOffsetMin,
        // an out-of-order trip_start must not resurrect an ended trip
        status: state.endedAt === undefined ? 'live' : 'archived',
      },
    )
  } else if (env.type === 'trip_end') {
    await run(
      `MATCH (t:Trip {tripId:$tripId}) SET t.endedAt = $endedAt, t.status = 'archived'`,
      { tripId: env.tripId, endedAt: env.createdAt },
    )
  } else if (env.type === 'trip_summary') {
    await run(`MATCH (t:Trip {tripId:$tripId}) SET t.summary = $summary`, {
      tripId: env.tripId,
      summary: env.text ?? '',
    })
  }
}

async function wireDay(
  run: RunFn,
  tripId: string,
  eventId: string,
  day: string,
  tz: number | null,
): Promise<void> {
  const dayKey = `${tripId}#${day}`
  const existing = await run(`MATCH (d:Day {key:$dayKey}) RETURN d.key AS key LIMIT 1`, { dayKey })
  await run(
    `MERGE (d:Day {key:$dayKey})
     ON CREATE SET d.date = $day, d.tz = $tz
     WITH d
     MATCH (t:Trip {tripId:$tripId})
     MERGE (t)-[:COVERS]->(d)
     WITH d
     MATCH (e:Event {eventId:$eventId})
     MERGE (e)-[:ON]->(d)`,
    { dayKey, day, tz, tripId, eventId },
  )
  if (existing.length > 0) return

  // New Day: splice it into the per-trip Day NEXT chain (same shape as events).
  const [pred] = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day)
     WHERE d.date < $day RETURN d.key AS key ORDER BY d.date DESC LIMIT 1`,
    { tripId, day },
  )
  const [succ] = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:COVERS]->(d:Day)
     WHERE d.date > $day RETURN d.key AS key ORDER BY d.date ASC LIMIT 1`,
    { tripId, day },
  )
  if (pred && succ) {
    await run(
      `MATCH (p:Day {key:$predKey})-[r:NEXT]->(s:Day {key:$succKey}) DELETE r`,
      { predKey: pred.key, succKey: succ.key },
    )
  }
  if (pred) {
    await run(`MATCH (p:Day {key:$predKey}), (n:Day {key:$dayKey}) MERGE (p)-[:NEXT]->(n)`, {
      predKey: pred.key,
      dayKey,
    })
  }
  if (succ) {
    await run(`MATCH (n:Day {key:$dayKey}), (s:Day {key:$succKey}) MERGE (n)-[:NEXT]->(s)`, {
      dayKey,
      succKey: succ.key,
    })
  }
}

async function neighborQuery(
  run: RunFn,
  tripId: string,
  t: number,
  seq: string,
  direction: 'pred' | 'succ',
  geoOnly = false,
): Promise<Neighbor | undefined> {
  const cmp = direction === 'pred' ? '<' : '>'
  const order = direction === 'pred' ? 'DESC' : 'ASC'
  const geoFilter = geoOnly ? 'AND a:Geo' : ''
  const rows = await run(
    `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(a:Event)
     WHERE NOT a:Stay ${geoFilter} AND ((a.t ${cmp} $t) OR (a.t = $t AND a.seq ${cmp} $seq))
     RETURN a.eventId AS eventId, a.t AS t, a.seq AS seq, a.lat AS lat, a.lon AS lon
     ORDER BY a.t ${order}, a.seq ${order} LIMIT 1`,
    { tripId, t, seq },
  )
  return rows[0] as Neighbor | undefined
}

/**
 * The splice (§6.2): if (pred)-[:CHAIN]->(succ) exists, delete it; wire
 * pred→new→succ with recomputed weights.
 */
async function spliceChain(
  run: RunFn,
  edge: 'NEXT' | 'TRACK',
  newId: string,
  t: number,
  pred: Neighbor | undefined,
  succ: Neighbor | undefined,
  withMeters: boolean,
  geo?: { lat: number; lon: number },
): Promise<void> {
  if (pred && succ) {
    await run(
      `MATCH (p:Event {eventId:$predId})-[r:${edge}]->(s:Event {eventId:$succId}) DELETE r`,
      { predId: pred.eventId, succId: succ.eventId },
    )
  }
  if (pred) {
    await run(
      `MATCH (p:Event {eventId:$predId}), (n:Event {eventId:$newId})
       MERGE (p)-[r:${edge}]->(n) SET r.dtSec = $dtSec${withMeters ? ', r.meters = $meters' : ''}`,
      {
        predId: pred.eventId,
        newId,
        dtSec: (t - pred.t) / 1000,
        ...(withMeters
          ? { meters: haversineMeters(pred.lat!, pred.lon!, geo!.lat, geo!.lon) }
          : {}),
      },
    )
  }
  if (succ) {
    await run(
      `MATCH (n:Event {eventId:$newId}), (s:Event {eventId:$succId})
       MERGE (n)-[r:${edge}]->(s) SET r.dtSec = $dtSec${withMeters ? ', r.meters = $meters' : ''}`,
      {
        newId,
        succId: succ.eventId,
        dtSec: (succ.t - t) / 1000,
        ...(withMeters
          ? { meters: haversineMeters(geo!.lat, geo!.lon, succ.lat!, succ.lon!) }
          : {}),
      },
    )
  }
}

function updateStatePointers(
  state: TripState,
  env: Envelope,
  t: number,
  geo: { lat: number; lon: number } | null,
): void {
  const seq = seqOf(env)
  if (
    state.lastEventT === undefined ||
    t > state.lastEventT ||
    (t === state.lastEventT && seq >= (state.lastEventSeq ?? ''))
  ) {
    state.lastEventId = env.eventId
    state.lastEventT = t
    state.lastEventSeq = seq
  }
  if (
    geo &&
    (state.lastGeoEventT === undefined ||
      t > state.lastGeoEventT ||
      (t === state.lastGeoEventT && seq >= (state.lastGeoEventSeq ?? '')))
  ) {
    state.lastGeoEventId = env.eventId
    state.lastGeoEventT = t
    state.lastGeoEventSeq = seq
    state.lastGeoLat = geo.lat
    state.lastGeoLon = geo.lon
  }
  if (state.firstEventT === undefined || isBefore(t, seq, state.firstEventT, state.firstEventSeq ?? '')) {
    state.firstEventId = env.eventId
    state.firstEventT = t
    state.firstEventSeq = seq
  }
}

function applyTripSpecialsToState(state: TripState, env: Envelope): void {
  if (env.type === 'trip_start') {
    state.name = env.text ?? state.tripId
    state.startedAt = env.createdAt
    state.tz = env.tzOffsetMin
    if (state.endedAt === undefined) state.status = 'live'
  } else if (env.type === 'trip_end') {
    state.endedAt = env.createdAt
    state.status = 'archived'
  } else if (env.type === 'trip_summary') {
    state.summary = env.text ?? ''
  }
}
