import { describe, expect, it } from 'vitest'
import {
  applyRevisions,
  canDelete,
  canEditText,
  envelopeSchema,
  isBotEvent,
  isRevision,
  revisionOf,
  type Envelope,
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

  it('rejects an edit without text but accepts an empty one, which clears the text', () => {
    expect(() => event({ type: 'event_edit', text: null, meta: { targetEventId: TARGET } })).toThrow(
      /text/,
    )
    expect(edit('').text).toBe('')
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
