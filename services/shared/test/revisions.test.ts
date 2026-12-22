import { describe, expect, it } from 'vitest'
import {
  CANONICAL_TYPES,
  applyRevisions,
  canClearPlace,
  canDelete,
  canEditText,
  canMove,
  collectRevisions,
  envelopeSchema,
  isBotEvent,
  isRevision,
  revisionOf,
  type Envelope,
  type JsonValue,
} from '../src/index.js'

const TARGET = '0197d2a6-aaaa-4bbb-8ccc-ddddeeee0001'
const OTHER = '0197d2a6-aaaa-4bbb-8ccc-ddddeeee0002'

let n = 0x100
const event = (over: Partial<Envelope> = {}): Envelope =>
  envelopeSchema.parse({
    schema: 1,
    eventId: `0197d2a6-aaaa-4bbb-8ccc-dddd0000${(n++).toString(16).padStart(4, '0')}`,
    type: 'note',
    createdAt: '2026-07-02T12:00:00.000Z',
    tripId: 'trip-1',
    text: 'hello',
    ...over,
  })

const edit = (text: string, over: Partial<Envelope> = {}): Envelope =>
  event({
    type: 'event_edit',
    text,
    createdAt: '2026-07-03T09:00:00.000Z',
    meta: { targetEventId: TARGET },
    ...over,
  })

/** An edit that leaves the text and carries a new time, a new place, or both. */
const move = (meta: Record<string, JsonValue>, over: Partial<Envelope> = {}): Envelope =>
  event({
    type: 'event_edit',
    text: null,
    createdAt: '2026-07-03T09:00:00.000Z',
    meta: { targetEventId: TARGET, ...meta },
    ...over,
  })

const del = (over: Partial<Envelope> = {}): Envelope =>
  event({
    type: 'event_delete',
    text: null,
    createdAt: '2026-07-03T09:00:00.000Z',
    meta: { targetEventId: TARGET },
    ...over,
  })

describe('event_edit and event_delete in the envelope schema', () => {
  it('accepts both with a target', () => {
    expect(edit('fixed').type).toBe('event_edit')
    expect(del().type).toBe('event_delete')
  })

  it('rejects a missing or malformed target', () => {
    expect(() => edit('x', { meta: {} })).toThrow(/targetEventId/)
    expect(() => del({ meta: { targetEventId: 'nope' } })).toThrow(/targetEventId/)
  })

  it('rejects an edit that changes nothing but accepts an empty text, which clears the text', () => {
    expect(() => event({ type: 'event_edit', text: null, meta: { targetEventId: TARGET } })).toThrow(
      /needs text, meta.newCreatedAt or meta.place/,
    )
    expect(edit('').text).toBe('')
  })

  it('accepts an edit with only a new time, only a place, or a cleared place', () => {
    expect(move({ newCreatedAt: '2026-07-02T11:30:00-07:00' }).text).toBeNull()
    expect(move({ place: { lat: 37.799724, lon: -122.397651 } }).meta.place).toEqual({
      lat: 37.799724,
      lon: -122.397651,
    })
    expect(move({ place: null }).meta.place).toBeNull()
    expect(edit('both', { meta: { targetEventId: TARGET, place: { lat: -90, lon: 180 } } }).text).toBe(
      'both',
    )
  })

  it.each([
    ['a time that is not an instant', { newCreatedAt: 'yesterday' }, /meta.newCreatedAt/],
    ['a time without an offset', { newCreatedAt: '2026-07-02T11:30:00' }, /meta.newCreatedAt/],
    ['a time of null', { newCreatedAt: null }, /meta.newCreatedAt/],
    ['a latitude out of range', { place: { lat: 90.5, lon: 0 } }, /meta.place/],
    ['a longitude out of range', { place: { lat: 0, lon: -180.5 } }, /meta.place/],
    ['a place without a longitude', { place: { lat: 1 } }, /meta.place/],
    ['a place with other members', { place: { lat: 1, lon: 2, alt: 3 } }, /meta.place/],
    ['a place given as a pair', { place: [2, 1] }, /meta.place/],
  ])('rejects an edit with %s', (_label, meta, message) => {
    expect(() => move(meta as Record<string, JsonValue>)).toThrow(message)
  })

  it('leaves other types free to omit meta.targetEventId', () => {
    expect(event().meta).toEqual({})
  })
})

describe('isRevision / revisionOf', () => {
  it('reads the target, lowercased, and a normalized time', () => {
    const env = edit('fixed', {
      createdAt: '2026-07-03T02:00:00-07:00',
      meta: { targetEventId: TARGET.toUpperCase() },
    })
    expect(isRevision(env)).toBe(true)
    expect(revisionOf(env)).toEqual({
      kind: 'edit',
      targetEventId: TARGET,
      text: 'fixed',
      at: '2026-07-03T09:00:00.000Z',
    })
    expect(revisionOf(del())).toEqual({
      kind: 'delete',
      targetEventId: TARGET,
      at: '2026-07-03T09:00:00.000Z',
    })
    expect(isRevision(event())).toBe(false)
    expect(revisionOf(event())).toBeNull()
  })

  it('reads a new time, normalized, and a place, and leaves out a text of null', () => {
    const revision = revisionOf(
      move({ newCreatedAt: '2026-07-02T11:30:00-07:00', place: { lat: 37.8, lon: -122.4 } }),
    )
    expect(revision).toEqual({
      kind: 'edit',
      targetEventId: TARGET,
      at: '2026-07-03T09:00:00.000Z',
      createdAt: '2026-07-02T18:30:00.000Z',
      place: { lat: 37.8, lon: -122.4 },
    })
    expect(revision).not.toHaveProperty('text')
    expect(revisionOf(move({ place: null }))).toEqual({
      kind: 'edit',
      targetEventId: TARGET,
      at: '2026-07-03T09:00:00.000Z',
      place: null,
    })
  })

  it('never triggers the bot, even when the new text starts with @bot', () => {
    expect(isBotEvent(edit('@bot what is this?'))).toBe(false)
  })
})

describe('which types can change', () => {
  it('protects the trip window and derived or system records from deletion', () => {
    for (const type of ['trip_start', 'trip_end', 'stay', 'event_edit', 'event_delete', 'trip_delete'] as const) {
      expect(canDelete(type)).toBe(false)
    }
    for (const type of ['note', 'photo', 'location_stream', 'bot_reply', 'trip_pause'] as const) {
      expect(canDelete(type)).toBe(true)
    }
  })

  it('allows text edits on what the owner wrote, including the trip name', () => {
    for (const type of ['note', 'photo', 'audio', 'trip_start', 'trip_summary'] as const) {
      expect(canEditText(type)).toBe(true)
    }
    for (const type of ['bot_reply', 'stay', 'trip_end', 'location_stream', 'event_edit', 'trip_delete'] as const) {
      expect(canEditText(type)).toBe(false)
    }
  })

  it('treats trip_delete as its own event, not as a change to another', () => {
    const tripDelete = event({ type: 'trip_delete', text: null })
    expect(isRevision(tripDelete)).toBe(false)
    expect(revisionOf(tripDelete)).toBeNull()
  })
})

describe('which types can move', () => {
  it('moves content events and single positions; markers, stream fixes and derived records stay', () => {
    expect(CANONICAL_TYPES.filter(canMove)).toEqual([
      'note',
      'location',
      'photo',
      'video',
      'audio',
      'workout',
    ])
  })

  it('lets every movable type lose its place except a location, which is a place', () => {
    expect(CANONICAL_TYPES.filter(canClearPlace)).toEqual(['note', 'photo', 'video', 'audio', 'workout'])
  })
})

describe('applyRevisions (rebuilding from the archive)', () => {
  const target = event({ eventId: TARGET, text: 'tpyo' })
  const other = event({ eventId: OTHER })

  it('drops deleted events and the revision records themselves', () => {
    expect(applyRevisions([target, other, del()]).map((e) => e.eventId)).toEqual([OTHER])
  })

  it('applies the newest edit regardless of arrival order', () => {
    const newer = edit('second', { createdAt: '2026-07-03T10:00:00.000Z' })
    const older = edit('first')
    expect(applyRevisions([newer, target, older])[0]!.text).toBe('second')
    expect(applyRevisions([older, newer, target])[0]!.text).toBe('second')
  })

  it('lets a delete win over a later edit', () => {
    const late = edit('back?', { createdAt: '2026-07-04T10:00:00.000Z' })
    expect(applyRevisions([target, del(), late])).toEqual([])
  })

  it('ignores revisions the type does not allow', () => {
    const start = event({ eventId: TARGET, type: 'trip_start', text: 'Maine' })
    expect(applyRevisions([start, del()])).toEqual([start])
    const reply = event({ eventId: TARGET, type: 'bot_reply', text: 'hi' })
    expect(applyRevisions([reply, edit('edited')])).toEqual([reply])
  })

  it('keeps a trip name that an edit would blank', () => {
    const start = event({ eventId: TARGET, type: 'trip_start', text: 'Maine' })
    expect(applyRevisions([start, edit('  ')])).toEqual([start])
  })

  it('does not mutate its input and tolerates duplicates', () => {
    const e = edit('fixed')
    expect(applyRevisions([target, e, e])[0]!.text).toBe('fixed')
    expect(target.text).toBe('tpyo')
  })

  describe('a deleted trip', () => {
    const tripDelete = (tripId: string) => event({ type: 'trip_delete', tripId, text: null })
    const trip1 = [
      event({ type: 'trip_start', text: 'Maine' }),
      target,
      event({ type: 'location', meta: { lat: 44.3, lon: -68.2 } }),
      event({ type: 'trip_end', text: null }),
    ]
    const elsewhere = [event({ tripId: 'trip-2' }), event({ tripId: null, text: 'stray' })]

    it('leaves no event of the trip and drops the trip_delete itself', () => {
      const kept = applyRevisions([...trip1, tripDelete('trip-1'), ...elsewhere])
      expect(kept).toEqual(elsewhere)
    })

    it('drops the trip whatever the order, including events that arrived after the delete', () => {
      const late = event({ type: 'note', text: 'still capturing' })
      expect(applyRevisions([tripDelete('trip-1'), ...trip1, late, ...elsewhere])).toEqual(elsewhere)
    })

    it('drops the edits and deletes of the trip and a repeated trip_delete', () => {
      expect(
        applyRevisions([...trip1, edit('fixed'), del(), tripDelete('trip-1'), tripDelete('trip-1')]),
      ).toEqual([])
    })
  })
})

describe('applyRevisions with a new time or place', () => {
  const photo = event({
    eventId: TARGET,
    type: 'photo',
    text: 'pier',
    meta: { lat: 37.8, lon: -122.4, alt: 12, hAcc: 5, s3Key: 'assets/x/photo.jpg' },
  })

  it('moves an event in time and keeps its coordinates', () => {
    const [moved] = applyRevisions([photo, move({ newCreatedAt: '2026-07-02T10:00:00.000Z' })])
    expect(moved).toEqual({ ...photo, createdAt: '2026-07-02T10:00:00.000Z' })
  })

  it('sets a place in place of the captured coordinates, altitude and accuracy', () => {
    const [moved] = applyRevisions([photo, move({ place: { lat: 37.81, lon: -122.41 } })])
    expect(moved).toEqual({
      ...photo,
      meta: { s3Key: 'assets/x/photo.jpg', lat: 37.81, lon: -122.41 },
    })
  })

  it('removes a place under both spellings, the v0.1.0 names included', () => {
    const legacy = event({
      eventId: TARGET,
      meta: { latitude: 1, longitude: 2, altitude: 3, horizontalAccuracy: 4, battery: 0.5 },
    })
    expect(applyRevisions([legacy, move({ place: null })])[0]!.meta).toEqual({ battery: 0.5 })
    expect(applyRevisions([photo, move({ place: null })])[0]!.meta).toEqual({
      s3Key: 'assets/x/photo.jpg',
    })
  })

  it('takes text, time and place each from the newest edit that carries it', () => {
    const oldTimeAndPlace = move({
      newCreatedAt: '2026-07-02T09:00:00.000Z',
      place: { lat: 3, lon: 4 },
    })
    const place = move({ place: { lat: 1, lon: 2 } }, { createdAt: '2026-07-03T10:00:00.000Z' })
    const text = edit('caption', { createdAt: '2026-07-03T11:00:00.000Z' })
    const time = move(
      { newCreatedAt: '2026-07-02T08:00:00.000Z' },
      { createdAt: '2026-07-03T12:00:00.000Z' },
    )
    for (const order of [
      [photo, oldTimeAndPlace, place, text, time],
      [time, text, place, oldTimeAndPlace, photo],
      [place, photo, time, oldTimeAndPlace, text],
    ]) {
      expect(applyRevisions(order)).toEqual([
        {
          ...photo,
          text: 'caption',
          createdAt: '2026-07-02T08:00:00.000Z',
          meta: { s3Key: 'assets/x/photo.jpg', lat: 1, lon: 2 },
        },
      ])
    }
  })

  it('breaks a tie between two edits made at the same moment by seq', () => {
    const at = '2026-07-03T10:00:00.000Z'
    const first = move(
      { newCreatedAt: '2026-07-02T08:00:00.000Z' },
      { createdAt: at, seq: '01J0000000000000000000000A' },
    )
    const second = move(
      { newCreatedAt: '2026-07-02T07:00:00.000Z' },
      { createdAt: at, seq: '01J0000000000000000000000B' },
    )
    expect(collectRevisions([second, first]).get(TARGET)).toEqual({
      deleted: false,
      createdAt: '2026-07-02T07:00:00.000Z',
    })
  })

  it('keeps the place of a location and still moves it in time', () => {
    const fix = event({ eventId: TARGET, type: 'location', text: null, meta: { lat: 1, lon: 2 } })
    const clear = move({ place: null, newCreatedAt: '2026-07-02T11:00:00.000Z' })
    const [moved] = applyRevisions([fix, clear])
    expect(moved).toEqual({ ...fix, createdAt: '2026-07-02T11:00:00.000Z' })
    const [placed] = applyRevisions([fix, move({ place: { lat: 5, lon: 6 } })])
    expect(placed!.meta).toEqual({ lat: 5, lon: 6 })
  })

  it('leaves types that cannot move where they were', () => {
    const change = move({ newCreatedAt: '2026-07-02T11:00:00.000Z', place: { lat: 5, lon: 6 } })
    // edits, deletes and trip_delete never reach a reader as events
    const fixed = CANONICAL_TYPES.filter(
      (type) => !canMove(type) && !type.startsWith('event_') && type !== 'trip_delete',
    )
    expect(fixed).toContain('trip_end')
    for (const type of fixed) {
      const target = event({ eventId: TARGET, type, meta: { lat: 1, lon: 2 } })
      expect(applyRevisions([target, change])).toEqual([target])
    }
  })

  it('lets a delete win over a later move', () => {
    const late = move(
      { newCreatedAt: '2026-07-02T11:00:00.000Z' },
      { createdAt: '2026-07-04T10:00:00.000Z' },
    )
    expect(applyRevisions([photo, del(), late])).toEqual([])
  })
})
