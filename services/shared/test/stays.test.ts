import { describe, expect, it } from 'vitest'
import {
  deletedFixTime,
  deletedFixTimes,
  deletedFixTimesIn,
  envelopeSchema,
  holdsDeletedFix,
  stayEndOf,
  stayWindowOf,
  type Envelope,
  type EventRevision,
} from '../src/index.js'

const START = '2026-07-11T16:50:12.000Z'
const END = '2026-07-11T17:34:48.000Z'
const startT = Date.parse(START)
const endT = Date.parse(END)

let n = 0x200
const event = (over: Partial<Envelope> = {}): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: `0197d2a6-aaaa-4bbb-8ccc-dddd0000${(n++).toString(16).padStart(4, '0')}`,
    type: 'location_stream',
    createdAt: START,
    tripId: 'trip-1',
    meta: { lat: 42.363, lon: -71.0545 },
    ...over,
  })

const stay = (meta: Envelope['meta']): Envelope =>
  event({ type: 'stay', createdAt: START, meta: { lat: 42.363, lon: -71.0545, ...meta } })

const del = (target: Envelope): Envelope =>
  event({
    type: 'event_delete',
    createdAt: '2026-07-12T09:00:00.000Z',
    tripId: target.tripId,
    meta: { targetEventId: target.eventId },
  })

describe('the window of a stay', () => {
  it('ends at the exact end Flink gives it', () => {
    const env = stay({ start: START, end: END, durationMin: 45 })
    expect(stayEndOf(env)).toBe(endT)
    expect(stayWindowOf(env)).toEqual({ startT, endT })
  })

  it('reads an end written with an offset', () => {
    expect(stayEndOf(stay({ end: '2026-07-11T13:34:48.000-04:00' }))).toBe(endT)
  })

  it('falls back to the rounded duration without a readable end', () => {
    const metas: Envelope['meta'][] = [
      { durationMin: 45 },
      { end: 'soon', durationMin: 45 },
      { end: 7, durationMin: 45 },
    ]
    for (const meta of metas) {
      expect(stayEndOf(stay(meta))).toBeUndefined()
      expect(stayWindowOf(stay(meta))).toEqual({ startT, endT: startT + 45 * 60_000 })
    }
  })

  it('is a single instant without an end or a duration', () => {
    expect(stayWindowOf(stay({}))).toEqual({ startT, endT: startT })
    expect(stayWindowOf(stay({ durationMin: 'long' }))).toEqual({ startT, endT: startT })
  })
})

describe('deleted fixes in the ledger', () => {
  it('lists the capture time of each deleted event that had coordinates', () => {
    const revisions = new Map<string, EventRevision>([
      ['a', { deleted: true, fixT: startT + 1 }],
      ['b', { deleted: true }], // not known yet
      ['c', { deleted: false, text: 'edited' }],
      ['d', { deleted: true, fixT: startT + 2 }],
      ['e', { deleted: false, fixT: startT + 3 }], // a time without a delete counts for nothing
      ['f', { deleted: true, fixT: null }], // captured without coordinates
      ['g', { deleted: true, captureT: startT + 4 }], // not known whether with coordinates
    ])
    expect(deletedFixTimes(revisions)).toEqual([startT + 1, startT + 2])
    expect(deletedFixTimes(new Map())).toEqual([])
  })

  it('gives the capture time of a deleted event that a reader still finds among the fixes', () => {
    const fix = { t: startT + 9 } // where an edit of the time may have put it
    expect(deletedFixTime({ fixT: startT }, fix)).toBe(startT)
    expect(deletedFixTime({ fixT: null }, fix)).toBeUndefined() // its place came from an edit
    expect(deletedFixTime({ captureT: startT }, fix)).toBe(startT)
    expect(deletedFixTime({ captureT: startT, fixT: null }, fix)).toBeUndefined()
    expect(deletedFixTime({}, fix)).toBe(startT + 9) // the ledger has no row for the event
  })
})

describe('deleted fixes in a set of archived envelopes', () => {
  it('finds the deleted events that had coordinates, in either spelling', () => {
    const fix = event({ createdAt: '2026-07-11T17:00:00.000Z' })
    const photo = event({
      type: 'photo',
      createdAt: '2026-07-11T17:05:00.000Z',
      meta: { latitude: 42.36, longitude: -71.05 },
    })
    const note = event({ type: 'note', text: 'no place', createdAt: '2026-07-11T17:10:00.000Z', meta: {} })
    const kept = event({ createdAt: '2026-07-11T17:15:00.000Z' })
    const all = [del(photo), fix, photo, note, kept, del(fix), del(note)]
    expect(deletedFixTimesIn(all).sort()).toEqual([
      Date.parse('2026-07-11T17:00:00.000Z'),
      Date.parse('2026-07-11T17:05:00.000Z'),
    ])
  })

  it('leaves out an event whose type cannot be deleted', () => {
    const start = event({ type: 'trip_start', text: 'Boston' })
    expect(deletedFixTimesIn([start, del(start)])).toEqual([])
  })

  it('is empty without deletes', () => {
    expect(deletedFixTimesIn([event(), event()])).toEqual([])
  })
})

describe('a stay behind a deleted fix', () => {
  const window = { startT, endT }

  it('holds a fix at its start, inside it and at its exact end', () => {
    for (const t of [startT, startT + 60_000, endT]) {
      expect(holdsDeletedFix(window, [startT - 5, t])).toBe(true)
    }
  })

  it('does not hold a fix before its start or after its end', () => {
    expect(holdsDeletedFix(window, [startT - 1, endT + 1])).toBe(false)
    expect(holdsDeletedFix(window, [])).toBe(false)
  })
})
