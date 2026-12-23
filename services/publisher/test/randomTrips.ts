import {
  CANONICAL_TYPES,
  canDelete,
  createMemoryRevisionStore,
  geoOf,
  type CanonicalType,
  type Capture,
  type Envelope,
  type EventRevision,
} from '@wos/shared'
import type { TripSnapshot } from '../src/source.js'
import { at, eid, makeEnvelope } from './helpers.js'

/** A small trip, or a set of strays, with edits and deletes of its events. The same seed gives the same one. */
export interface RandomTrip {
  /** null for strays */
  tripId: string | null
  /** as captured, stays included, in no particular order */
  events: Envelope[]
  /** in the order in which the API accepted them */
  revisions: Envelope[]
}

/** Types an event is drawn from. A trip gets its start, its end and its stays apart. */
const DRAWN = CANONICAL_TYPES.filter(
  (type) =>
    !['trip_start', 'trip_end', 'stay', 'event_edit', 'event_delete', 'trip_delete'].includes(type),
)

/** Numbers from 0 to 1 that depend on the seed alone (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

interface Options {
  tripId: string | null
  /** The first eventId's number; the trip uses fewer than 100. */
  idBase: number
  /** Include what older archive objects hold: ids in capitals, and an event without `seq`. */
  archived?: boolean
}

export function randomTrip(seed: number, { tripId, idBase, archived = false }: Options): RandomTrip {
  const random = randomFrom(seed)
  const below = (n: number) => Math.floor(random() * n)
  const pick = <T>(items: readonly T[]): T => items[below(items.length)]!
  // Steps of five minutes: events share a moment, two fixes are equally near,
  // and the nearest fix is at times exactly 15 minutes away, or further.
  const moment = () => at(300 * below(20))
  const place = () => ({ lat: 44 + below(900) / 1000, lon: -68 - below(900) / 1000 })

  // The ids are in another order than `seq`: of two equally near fixes the lower id wins.
  let used = 0
  const nextId = () => {
    used += 1
    const id = eid(idBase + 1 + ((used * 37) % 97))
    return archived && random() < 0.2 ? id.toUpperCase() : id
  }
  const events: Envelope[] = []
  const add = (type: CanonicalType, over: Partial<Envelope> = {}) => {
    events.push(makeEnvelope({ eventId: nextId(), type, tripId, createdAt: moment(), ...over }))
  }
  const missing = eid(idBase + 99)
  const anyId = () => pick([...events.map((env) => env.eventId), missing])

  if (tripId !== null) {
    add('trip_start', { text: 'A trip', meta: random() < 0.3 ? place() : {} })
    if (random() < 0.5) add('trip_end')
  }
  for (let n = 3 + below(12); n > 0; n -= 1) {
    const type = random() < 0.4 ? 'location_stream' : pick(DRAWN)
    // The responder gives a reply no place. A reply with one that left with its question
    // would have no single right result: the ledger does not know that it had a place.
    const placed = type === 'location_stream' || (type !== 'bot_reply' && random() < 0.4)
    add(type, {
      text: pick([null, '', 'first', 'second', 'third']),
      meta: {
        ...(placed ? place() : {}),
        ...(type === 'bot_reply' ? { replyTo: anyId() } : {}),
      },
    })
  }
  if (tripId !== null) {
    for (let start = below(20); start < 80; start += 15 + below(40)) {
      const minutes = 5 + below(15)
      const end = at(60 * (start + minutes))
      add('stay', {
        createdAt: at(60 * start),
        meta: { ...place(), start: at(60 * start), end, durationMin: minutes },
      })
    }
  }

  // One at most: nothing orders two events of one moment that both lack `seq`.
  if (archived && random() < 0.5) pick(events).seq = undefined

  const revisions: Envelope[] = []
  for (let n = 1 + below(8); n > 0; n -= 1) {
    const targetEventId = anyId().toLowerCase()
    const target = events.find((env) => env.eventId.toLowerCase() === targetEventId)?.type
    // some are made in the same second, where the order of receipt decides
    const over = { eventId: nextId(), tripId, createdAt: at(10_000 + below(4)) }
    if (random() < 0.3) {
      revisions.push(makeEnvelope({ ...over, type: 'event_delete', meta: { targetEventId } }))
      continue
    }
    // No edit takes the place of a `location` or the name of a trip: the API refuses
    // both, and after an earlier edit a source and the ledger would differ on them.
    const change = {
      ...(random() < 0.5 ? { newCreatedAt: moment() } : {}),
      ...(random() < 0.5 ? { place: target !== 'location' && random() < 0.3 ? null : place() } : {}),
    }
    const texts = ['edited', 'edited again', ...(target === 'trip_start' ? [] : [''])]
    const text = Object.keys(change).length === 0 || random() < 0.4 ? pick(texts) : null
    revisions.push(makeEnvelope({ ...over, type: 'event_edit', text, meta: { targetEventId, ...change } }))
  }
  return { tripId, events, revisions }
}

/**
 * The ledger once the API has accepted every revision: merged by event, each
 * delete with the capture of its target. Every other target has an `EV#` row
 * from before the API recorded `located`, which the graph-writer completes
 * before it applies an edit of the place.
 */
export async function ledgerOf({ tripId, events, revisions }: RandomTrip): Promise<Map<string, EventRevision>> {
  const store = createMemoryRevisionStore()
  const captureOf = (targetEventId: unknown): Capture => {
    const target = events.find((env) => env.eventId.toLowerCase() === targetEventId)
    // The API refuses to delete an event it knows to be of such a type, so the delete came first.
    if (!target || !canDelete(target.type)) return {}
    const placed = revisions.some(
      ({ meta }) => meta.targetEventId === targetEventId && meta.place !== undefined,
    )
    const older = events.indexOf(target) % 2 === 0 && !placed
    return {
      t: Date.parse(target.createdAt),
      ...(older ? {} : { located: geoOf(target) !== null }),
    }
  }
  for (const env of revisions) await store.record(env, captureOf(env.meta.targetEventId))
  return new Map(await store.list(tripId))
}

/** A snapshot without `trackMeters`, a sum of fractions, and `deletedFixTimes`, which only the archive source has. */
export const comparable = ({ trackMeters: _, deletedFixTimes: __, ...rest }: TripSnapshot) => rest
