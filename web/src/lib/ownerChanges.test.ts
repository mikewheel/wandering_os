import { revisionFor } from '@wos/shared'
import { describe, expect, it } from 'vitest'
import type { Ev, EvType, TripData } from '../types'
import {
  OVERLAY_TTL_MS,
  REFETCH_DELAYS_MS,
  ROUTE_PLACE_STATUS,
  acceptedStatus,
  applyChanges,
  catchUpStatus,
  changeTarget,
  recordChange,
  replaces,
  repliesTo,
  settle,
  unshownStatus,
  type OwnerChange,
  type Settlement,
} from './ownerChanges'
import { OWNER_EVENT_TYPES } from './ownerRules'

const at = (minute: number): string => new Date(Date.UTC(2026, 5, 26, 16, minute)).toISOString()

const ev = (id: string, type: EvType, minute: number, text: string | null): Ev => ({
  id,
  type,
  t: at(minute),
  text,
  coords: type === 'photo' ? [-122.401, 37.784] : null,
  asset: null,
  replyTo: null,
})

const START = ev('start', 'trip_start', 0, null)
const PHOTO = ev('photo', 'photo', 10, 'Badge pickup at Moscone')
const NOTE = ev('note', 'note', 20, 'Ferry Building: paid $9 for a coffee')
const SUMMARY = ev('summary', 'trip_summary', 30, 'One long day on foot')
const END = ev('end', 'trip_end', 40, null)
/** The bot's answer to the photo, whose caption asks it something. */
const REPLY: Ev = { ...ev('reply', 'bot_reply', 12, 'The west entrance is open until six'), replyTo: 'photo' }

const DATA: TripData = {
  trip: {
    id: 'trip-1',
    name: 'SF · Jun 2026',
    startedAt: at(0),
    endedAt: at(40),
    summary: 'One long day on foot',
    status: 'archived',
    stats: { km: 5.4, days: 1, events: 215 },
  },
  route: { type: 'LineString', coordinates: [[-122.401, 37.784], [-122.393, 37.795]] },
  stays: [],
  events: [START, PHOTO, NOTE, SUMMARY, END],
}

const ACCEPTED = 1_000_000
/** What DATA shows as the event's text: the trip's name for its trip_start. */
const textIn = (eventId: string): string =>
  eventId === 'start' ? DATA.trip.name : (DATA.events.find((e) => e.id === eventId)?.text ?? '')
const text = (eventId: string, value: string, acceptedAt = ACCEPTED, from = textIn(eventId)): OwnerChange => ({
  kind: 'text',
  eventId,
  text: value,
  from,
  acceptedAt,
})
const remove = (eventId: string, acceptedAt = ACCEPTED): OwnerChange => ({ kind: 'delete', eventId, acceptedAt })
const INSERTED = ev('inserted', 'note', 15, 'The missing quarter hour')
const insert = (event: Ev = INSERTED, acceptedAt = ACCEPTED): OwnerChange => ({ kind: 'insert', event, acceptedAt })
const move = (eventId: string, t: string, acceptedAt = ACCEPTED): OwnerChange => ({
  kind: 'time',
  eventId,
  t,
  from: DATA.events.find((e) => e.id === eventId)?.t ?? at(0),
  acceptedAt,
})
const PICK: [number, number] = [-122.4058, 37.8024]
const place = (
  eventId: string,
  coords: [number, number] | null,
  from: [number, number] | null = [-122.401, 37.784],
  acceptedAt = ACCEPTED,
): OwnerChange => ({ kind: 'place', eventId, coords, from, acceptedAt })

/** The note at a place the route lends it, as data.json marks it. */
const LENT: [number, number] = [-122.393, 37.795]
const LENT_NOTE: Ev = { ...NOTE, coords: LENT, coordsFrom: 'route' }
/** A pick for the note while the route lends it a place. */
const placeLent = (coords: [number, number]): OwnerChange => ({
  kind: 'place',
  eventId: 'note',
  coords,
  from: LENT,
  lent: true,
  acceptedAt: ACCEPTED,
})

const ids = (data: TripData): string[] => data.events.map((e) => e.id)
const result = (parts: Partial<Settlement>): Settlement => ({
  pending: [],
  settled: [],
  expired: [],
  elsewhere: [],
  unmoved: [],
  ...parts,
})
const withEvents = (events: Ev[], trip: Partial<TripData['trip']> = {}): TripData => ({
  ...DATA,
  trip: { ...DATA.trip, ...trip },
  events,
})

describe('applyChanges', () => {
  it('returns the data itself when there are no changes', () => {
    expect(applyChanges(DATA, [])).toBe(DATA)
  })

  it('replaces the text of the changed event and leaves the rest alone', () => {
    const view = applyChanges(DATA, [text('photo', 'Corrected caption')])
    expect(view.events[1]).toEqual({ ...PHOTO, text: 'Corrected caption' })
    expect(view.events.filter((e) => e.id !== 'photo')).toEqual(DATA.events.filter((e) => e.id !== 'photo'))
    expect(view.trip).toBe(DATA.trip)
    expect(DATA.events[1]?.text).toBe('Badge pickup at Moscone')
  })

  it('shows an empty text as no text, as the publisher does', () => {
    expect(applyChanges(DATA, [text('note', '')]).events[2]?.text).toBeNull()
  })

  it('renames the trip for a text change on trip_start', () => {
    const view = applyChanges(DATA, [text('start', 'San Francisco, one day')])
    expect(view.trip.name).toBe('San Francisco, one day')
    expect(view.events[0]?.text).toBe('San Francisco, one day')
    expect(DATA.trip.name).toBe('SF · Jun 2026')
  })

  it('changes the trip summary with its trip_summary event, and clears it with an empty text', () => {
    expect(applyChanges(DATA, [text('summary', 'Two piers and a lawn')]).trip.summary).toBe('Two piers and a lawn')
    expect(applyChanges(DATA, [text('summary', '')]).trip.summary).toBeNull()
  })

  it('removes a deleted event and counts one event fewer', () => {
    const view = applyChanges(DATA, [remove('photo')])
    expect(ids(view)).toEqual(['start', 'note', 'summary', 'end'])
    expect(view.trip.stats.events).toBe(214)
    expect(DATA.trip.stats.events).toBe(215)
  })

  it('clears the trip summary when its trip_summary event is deleted', () => {
    expect(applyChanges(DATA, [remove('summary')]).trip.summary).toBeNull()
  })

  describe('a deleted question', () => {
    const answered = withEvents([START, PHOTO, REPLY, NOTE, SUMMARY, END])

    it("takes the bot's reply off the page with it, and counts both", () => {
      const view = applyChanges(answered, [remove('photo')])
      expect(ids(view)).toEqual(['start', 'note', 'summary', 'end'])
      expect(view.trip.stats.events).toBe(213)
      expect(view.trip.summary).toBe('One long day on foot')
      expect(ids(answered)).toContain('reply')
    })

    it('leaves the question when the owner deletes the reply, and counts each once when both are deleted', () => {
      const view = applyChanges(answered, [remove('reply')])
      expect(ids(view)).toEqual(['start', 'photo', 'note', 'summary', 'end'])
      expect(view.trip.stats.events).toBe(214)
      const both = applyChanges(answered, [remove('reply'), remove('photo')])
      expect(ids(both)).toEqual(['start', 'note', 'summary', 'end'])
      expect(both.trip.stats.events).toBe(213)
    })

    it('hides a reply that the page shows without its question', () => {
      const view = applyChanges(withEvents([START, REPLY, NOTE, SUMMARY, END]), [remove('photo')])
      expect(ids(view)).toEqual(['start', 'note', 'summary', 'end'])
      expect(view.trip.stats.events).toBe(214)
    })

    it('takes the reply along when only the question has its id in capitals', () => {
      const asked = withEvents([START, { ...PHOTO, id: 'PHOTO' }, REPLY, NOTE, END])
      expect(ids(applyChanges(asked, [remove('PHOTO')]))).toEqual(['start', 'note', 'end'])
    })

    it.each(OWNER_EVENT_TYPES)('hides a %s that names it when the publisher does, in any case of the id', (type) => {
      const answer: Ev = { ...REPLY, type, replyTo: 'PHOTO' }
      const view = applyChanges(withEvents([START, PHOTO, answer, NOTE, END]), [remove('photo')])
      const published = revisionFor(new Map([['photo', { deleted: true }]]), {
        eventId: answer.id,
        type,
        replyTo: answer.replyTo,
      })
      expect(ids(view).includes('reply')).toBe(published?.deleted !== true)
    })
  })

  it('puts an inserted note in time order and counts it', () => {
    const view = applyChanges(DATA, [insert()])
    expect(ids(view)).toEqual(['start', 'photo', 'inserted', 'note', 'summary', 'end'])
    expect(view.trip.stats.events).toBe(216)
  })

  it('puts an inserted note after the events that share its time', () => {
    const tied = { ...INSERTED, t: NOTE.t }
    expect(ids(applyChanges(DATA, [insert(tied)]))).toEqual(['start', 'photo', 'note', 'inserted', 'summary', 'end'])
  })

  it('does not add an inserted note the fetched data already has', () => {
    const published = withEvents([START, PHOTO, INSERTED, NOTE, SUMMARY, END], { stats: { km: 5.4, days: 1, events: 216 } })
    const view = applyChanges(published, [insert()])
    expect(ids(view)).toEqual(ids(published))
    expect(view.trip.stats.events).toBe(216)
  })

  it('applies a text change to a note inserted before it', () => {
    const view = applyChanges(DATA, [insert(), text('inserted', 'The missing half hour')])
    expect(view.events.find((e) => e.id === 'inserted')?.text).toBe('The missing half hour')
  })

  it('skips changes for an event that is not there', () => {
    const view = applyChanges(DATA, [text('gone', 'New text'), remove('also-gone')])
    expect(view).toEqual(DATA)
  })

  it('moves an event to its new time and keeps its other fields', () => {
    const view = applyChanges(DATA, [move('note', at(5))])
    expect(ids(view)).toEqual(['start', 'note', 'photo', 'summary', 'end'])
    expect(view.events[1]).toEqual({ ...NOTE, t: at(5) })
    expect(view.trip).toBe(DATA.trip)
    expect(DATA.events[2]?.t).toBe(at(20))
  })

  it('keeps events that share the new time in the order they had', () => {
    expect(ids(applyChanges(DATA, [move('note', at(10))]))).toEqual(['start', 'photo', 'note', 'summary', 'end'])
    expect(ids(applyChanges(DATA, [move('photo', at(20))]))).toEqual(['start', 'photo', 'note', 'summary', 'end'])
    expect(ids(applyChanges(DATA, [move('photo', at(25))]))).toEqual(['start', 'note', 'photo', 'summary', 'end'])
  })

  it('gives an event its new place, and takes it away with null', () => {
    const moved = applyChanges(DATA, [place('photo', PICK)])
    expect(moved.events[1]).toEqual({ ...PHOTO, coords: PICK })
    expect(moved.trip).toBe(DATA.trip)
    expect(applyChanges(DATA, [place('photo', null)]).events[1]?.coords).toBeNull()
    expect(DATA.events[1]?.coords).toEqual([-122.401, 37.784])
  })

  it("makes a place the owner gives the event's own, and leaves no mark on a removed one", () => {
    const lent = withEvents([START, PHOTO, LENT_NOTE, SUMMARY, END])
    const noteAfter = (change: OwnerChange) => applyChanges(lent, [change]).events.find((e) => e.id === 'note')!
    expect(noteAfter(place('note', PICK, LENT)).coords).toEqual(PICK)
    expect(noteAfter(place('note', PICK, LENT)).coordsFrom).toBeUndefined()
    expect(noteAfter(place('note', null, LENT)).coords).toBeNull()
    expect(noteAfter(place('note', null, LENT)).coordsFrom).toBeUndefined()
    // A new text or time leaves the event where the route put it.
    expect(noteAfter(text('note', 'Coffee at the pier'))).toMatchObject({ coords: LENT, coordsFrom: 'route' })
    expect(noteAfter(move('note', at(5)))).toMatchObject({ coords: LENT, coordsFrom: 'route' })
  })

  it('applies a new text, time and place saved together', () => {
    const view = applyChanges(DATA, [text('note', 'Coffee at the pier'), move('note', at(5)), place('note', PICK, null)])
    expect(view.events[1]).toEqual({ ...NOTE, text: 'Coffee at the pier', t: at(5), coords: PICK })
  })
})

describe('recordChange', () => {
  it('appends a change', () => {
    const first = text('photo', 'Corrected caption')
    const second = remove('note')
    expect(recordChange(recordChange([], first), second)).toEqual([first, second])
  })

  it('replaces an older change of the same kind for the same event', () => {
    const older = text('photo', 'Corrected caption', ACCEPTED)
    const other = text('note', 'Ferry Building', ACCEPTED)
    const newer = text('photo', 'Corrected caption, again', ACCEPTED + 5_000)
    expect(recordChange([older, other], newer)).toMatchObject([other, newer])
  })

  it('gives a second text or time change what the page showed before the first, and the value it replaced', () => {
    const caption = text('photo', 'Second', ACCEPTED + 5_000, 'First')
    expect(recordChange([text('photo', 'First')], caption)).toEqual([
      { ...caption, from: 'Badge pickup at Moscone', superseded: ['First'] },
    ])
    const later: OwnerChange = { kind: 'time', eventId: 'note', t: at(6), from: at(5), acceptedAt: ACCEPTED + 5_000 }
    expect(recordChange([move('note', at(5))], later)).toEqual([{ ...later, from: NOTE.t, superseded: [at(5)] }])
  })

  it('takes over from a change that has left the page unshown', () => {
    const left = [text('photo', 'First'), text('note', 'Coffee at the pier')]
    const caption = text('photo', 'Second', ACCEPTED + 500_000)
    expect(recordChange([], caption, left)).toEqual([{ ...caption, superseded: ['First'] }])
    expect(recordChange([], text('photo', 'First'), [remove('photo')])).toEqual([text('photo', 'First')])
  })

  it('lets a delete replace every change for its event', () => {
    const changes = [insert(), text('inserted', 'The missing half hour'), text('photo', 'Corrected caption')]
    expect(recordChange(changes, remove('inserted'))).toEqual([text('photo', 'Corrected caption'), remove('inserted')])
  })

  it('keeps a text, a time and a place change for one event side by side', () => {
    const changes = [text('note', 'Coffee at the pier'), move('note', at(5))]
    expect(recordChange(changes, place('note', PICK, null))).toEqual([...changes, place('note', PICK, null)])
  })

  it('gives a second place change the place the page showed before the first, and the pick it replaced', () => {
    const first = place('photo', PICK, [-122.401, 37.784])
    const second = place('photo', [-122.39, 37.8], PICK, ACCEPTED + 5_000)
    expect(recordChange([first], second)).toEqual([
      { ...place('photo', [-122.39, 37.8], [-122.401, 37.784], ACCEPTED + 5_000), superseded: [PICK] },
    ])
  })

  it('lists every pick a place change replaced, a removal included', () => {
    const second = recordChange([place('photo', PICK)], place('photo', null, PICK, ACCEPTED + 5_000))
    const third = recordChange(second, place('photo', [-122.39, 37.8], null, ACCEPTED + 9_000))
    expect(third).toEqual([
      { ...place('photo', [-122.39, 37.8], [-122.401, 37.784], ACCEPTED + 9_000), superseded: [PICK, null] },
    ])
  })

  it('keeps that the route lent the event its place when a second pick replaces the first', () => {
    const second = place('note', [-122.39, 37.8], PICK, ACCEPTED + 5_000)
    expect(recordChange([placeLent(PICK)], second)).toEqual([
      { ...second, from: LENT, lent: true, superseded: [PICK] },
    ])
  })

  it('leaves the list it was given unchanged', () => {
    const changes = [text('photo', 'Corrected caption')]
    recordChange(changes, remove('photo'))
    expect(changes).toEqual([text('photo', 'Corrected caption')])
  })
})

describe('replaces', () => {
  it('is true for a change of the same kind to the same event, and for a delete of it', () => {
    const older = text('photo', 'Corrected caption')
    expect(replaces(text('photo', 'Again'), older)).toBe(true)
    expect(replaces(remove('photo'), older)).toBe(true)
    expect(replaces(move('photo', at(5)), older)).toBe(false)
    expect(replaces(text('note', 'Again'), older)).toBe(false)
    expect(replaces(remove('note'), older)).toBe(false)
  })
})

describe('repliesTo', () => {
  it("is true for the bot's reply to the event, in any case of the id, and for nothing else", () => {
    expect(repliesTo(REPLY, 'photo')).toBe(true)
    expect(repliesTo(REPLY, 'PHOTO')).toBe(true)
    expect(repliesTo(REPLY, 'note')).toBe(false)
    expect(repliesTo({ ...REPLY, replyTo: null }, 'photo')).toBe(false)
    expect(repliesTo({ ...REPLY, type: 'note' }, 'photo')).toBe(false)
  })
})

describe('changeTarget', () => {
  it('names the event a change is about', () => {
    expect(changeTarget(text('photo', 'x'))).toBe('photo')
    expect(changeTarget(remove('note'))).toBe('note')
    expect(changeTarget(insert())).toBe('inserted')
    expect(changeTarget(move('note', at(5)))).toBe('note')
    expect(changeTarget(place('photo', PICK))).toBe('photo')
  })
})

describe('settle', () => {
  const now = ACCEPTED + 10_000

  it('settles a text change when the fetched text is equal, and keeps it pending otherwise', () => {
    const change = text('photo', 'Corrected caption')
    expect(settle([change], DATA, now)).toEqual(result({ pending: [change] }))
    const published = withEvents([START, { ...PHOTO, text: 'Corrected caption' }, NOTE, SUMMARY, END])
    expect(settle([change], published, now)).toEqual(result({ settled: [change] }))
  })

  it('counts an empty text and no text as equal', () => {
    const change = text('note', '')
    const published = withEvents([START, PHOTO, { ...NOTE, text: null }, SUMMARY, END])
    expect(settle([change], published, now).settled).toEqual([change])
  })

  it('settles a rename on the trip name', () => {
    const change = text('start', 'San Francisco, one day')
    expect(settle([change], DATA, now).pending).toEqual([change])
    expect(settle([change], withEvents(DATA.events, { name: 'San Francisco, one day' }), now).settled).toEqual([change])
  })

  it('settles a delete when the event is gone, and keeps it pending while it is there', () => {
    const change = remove('photo')
    expect(settle([change], DATA, now).pending).toEqual([change])
    expect(settle([change], withEvents([START, NOTE, SUMMARY, END]), now).settled).toEqual([change])
  })

  describe('a deleted question', () => {
    const change = remove('photo')
    const answered = withEvents([START, PHOTO, REPLY, NOTE, SUMMARY, END])

    it('settles once the page shows neither the question nor its reply', () => {
      expect(settle([change], answered, now)).toEqual(result({ pending: [change] }))
      expect(settle([change], withEvents([START, REPLY, NOTE, SUMMARY, END]), now)).toEqual(
        result({ pending: [change] }),
      )
      expect(settle([change], withEvents([START, NOTE, SUMMARY, END]), now)).toEqual(result({ settled: [change] }))
    })

    it('brings both back when it expires', () => {
      const settlement = settle([change], answered, ACCEPTED + OVERLAY_TTL_MS)
      expect(settlement).toEqual(result({ expired: [change] }))
      expect(applyChanges(answered, settlement.pending)).toBe(answered)
    })

    it('leaves a deleted reply to settle by itself', () => {
      const reply = remove('reply')
      expect(settle([reply], withEvents([START, PHOTO, NOTE, SUMMARY, END]), now)).toEqual(result({ settled: [reply] }))
    })
  })

  it('settles an insert when the note is there, and keeps it pending while it is not', () => {
    const change = insert()
    expect(settle([change], DATA, now).pending).toEqual([change])
    const published = withEvents([START, PHOTO, INSERTED, NOTE, SUMMARY, END])
    expect(settle([change], published, now).settled).toEqual([change])
  })

  it('settles a text change whose event has gone from the page', () => {
    const change = text('photo', 'Corrected caption')
    expect(settle([change], withEvents([START, NOTE, SUMMARY, END]), now).settled).toEqual([change])
  })

  it('keeps a text change pending while the note it edits waits to be inserted', () => {
    const changes = [insert(), text('inserted', 'The missing half hour')]
    expect(settle(changes, DATA, now)).toEqual(result({ pending: changes }))
  })

  it('expires a change the page has not shown once it is OVERLAY_TTL_MS old', () => {
    const change = text('photo', 'Corrected caption')
    expect(settle([change], DATA, ACCEPTED + OVERLAY_TTL_MS - 1).pending).toEqual([change])
    expect(settle([change], DATA, ACCEPTED + OVERLAY_TTL_MS)).toEqual(result({ expired: [change] }))
  })

  it('settles rather than expires a change the page shows at the TTL', () => {
    const change = remove('photo')
    const published = withEvents([START, NOTE, SUMMARY, END])
    expect(settle([change], published, ACCEPTED + OVERLAY_TTL_MS).settled).toEqual([change])
  })

  it('only expires changes when the fetch failed', () => {
    const fresh = text('photo', 'Corrected caption', ACCEPTED + 60_000)
    const old = remove('note', ACCEPTED)
    expect(settle([fresh, old], null, ACCEPTED + OVERLAY_TTL_MS)).toEqual(result({ pending: [fresh], expired: [old] }))
  })

  it('settles a time change on the same instant, however the file writes it', () => {
    const change = move('note', '2026-06-26T16:05:00.000Z')
    expect(settle([change], DATA, now).pending).toEqual([change])
    const published = withEvents([START, { ...NOTE, t: '2026-06-26T16:05:00+00:00' }, PHOTO, SUMMARY, END])
    expect(settle([change], published, now)).toEqual(result({ settled: [change] }))
  })

  it('settles a time or place change whose event has gone from the page', () => {
    const changes = [move('photo', at(5)), place('photo', PICK)]
    expect(settle(changes, withEvents([START, NOTE, SUMMARY, END]), now)).toEqual(result({ settled: changes }))
  })

  describe('a change that a newer edit made elsewhere replaced', () => {
    const ttl = ACCEPTED + OVERLAY_TTL_MS
    const showing = (id: string, shown: Partial<Ev>) =>
      withEvents(DATA.events.map((e) => (e.id === id ? { ...e, ...shown } : e)))

    it.each<[string, OwnerChange, TripData]>([
      ['a caption', text('photo', 'From the website'), showing('photo', { text: 'From the phone' })],
      ['a caption the phone cleared', text('photo', 'From the website'), showing('photo', { text: null })],
      ['a cleared caption the phone wrote again', text('photo', ''), showing('photo', { text: 'From the phone' })],
      ["the trip's name", text('start', 'From the website'), withEvents(DATA.events, { name: 'From the phone' })],
      ['a time', move('note', at(5)), showing('note', { t: at(7) })],
      [
        "a place, which the phone removed and the route now lends",
        place('photo', PICK),
        showing('photo', { coords: LENT, coordsFrom: 'route' }),
      ],
    ])('stays on the page for as long as any other, and is then done: %s', (_what, change, file) => {
      // The file may show an older edit first, so a third value ends nothing early.
      expect(settle([change], file, ttl - 1)).toEqual(result({ pending: [change] }))
      expect(settle([change], file, ttl)).toEqual(result({ settled: [change] }))
    })

    it('is not done while the page shows what it had, or an earlier value the owner gave it', () => {
      const second = recordChange([text('photo', 'First')], text('photo', 'Second', ACCEPTED, 'First'))[0]!
      const moved = recordChange([move('note', at(5))], move('note', at(6)))[0]!
      const cases: [OwnerChange, TripData][] = [
        [second, DATA],
        [second, showing('photo', { text: 'First' })],
        [moved, DATA],
        [moved, showing('note', { t: at(5) })],
      ]
      for (const [change, file] of cases) expect(settle([change], file, ttl)).toEqual(result({ expired: [change] }))
      expect(settle([second], showing('photo', { text: 'From the phone' }), ttl).settled).toEqual([second])
    })

    it("is not done while the page shows a place as the route's that had the mark, or takes it from a removal", () => {
      const file = showing('note', { coords: LENT, coordsFrom: 'route' })
      const afterRemoval = recordChange([place('note', null, PICK)], place('note', [-122.39, 37.8], null))[0]!
      for (const change of [placeLent(PICK), place('note', PICK, null), afterRemoval]) {
        expect(settle([change], file, ttl)).toEqual(result({ expired: [change] }))
      }
    })
  })

  it('keeps a place change pending while the page shows the place it had', () => {
    const change = place('photo', PICK)
    expect(settle([change], DATA, now)).toEqual(result({ pending: [change] }))
  })

  it('settles a place change within 0.00001 degrees of the pick', () => {
    const change = place('photo', PICK)
    const published = withEvents([START, { ...PHOTO, coords: [-122.405801, 37.802409] }, NOTE, SUMMARY, END])
    expect(settle([change], published, now)).toEqual(result({ settled: [change] }))
  })

  it('settles a removed place when the page shows none, or a place the route lends it', () => {
    const change = place('photo', null)
    expect(settle([change], withEvents([START, { ...PHOTO, coords: null }, NOTE, SUMMARY, END]), now)).toEqual(
      result({ settled: [change] }),
    )
    const lent = withEvents([START, { ...PHOTO, coords: [-122.393, 37.795] }, NOTE, SUMMARY, END])
    expect(settle([change], lent, now)).toEqual(result({ settled: [change] }))
  })

  it('settles a place the page shows somewhere else as elsewhere: a privacy zone moved or dropped it', () => {
    const change = place('photo', PICK)
    const decoy = withEvents([START, { ...PHOTO, coords: [-122.42, 37.79] }, NOTE, SUMMARY, END])
    expect(settle([change], decoy, now)).toEqual(result({ settled: [change], elsewhere: [change] }))
    const dropped = withEvents([START, { ...PHOTO, coords: null }, NOTE, SUMMARY, END])
    expect(settle([change], dropped, now)).toEqual(result({ settled: [change], elsewhere: [change] }))
  })

  describe('a place the page does not show', () => {
    const ttl = ACCEPTED + OVERLAY_TTL_MS
    const DECOY: [number, number] = [-122.42, 37.79]
    const showing = (coords: [number, number] | null, base: Ev = PHOTO) =>
      withEvents(DATA.events.map((e) => (e.id === base.id ? { ...base, coords } : e)))

    it('leaves a removed place when the overlay ends and the page still shows it, without a mark', () => {
      // The page is from before the mark, or the removal has not reached it.
      const change = place('note', null, LENT)
      const file = showing(LENT, NOTE)
      expect(settle([change], file, now)).toEqual(result({ pending: [change] }))
      expect(settle([change], file, ttl)).toEqual(result({ unmoved: [change] }))
    })

    it('leaves a pick inside a drop zone, for an event the page shows with no place, when the overlay ends', () => {
      const change = place('note', PICK, null)
      const file = showing(null, NOTE)
      expect(settle([change], file, now)).toEqual(result({ pending: [change] }))
      expect(settle([change], file, ttl)).toEqual(result({ unmoved: [change] }))
    })

    it('leaves a pick inside the mask zone the event is in when the overlay ends', () => {
      const change = place('photo', PICK, DECOY)
      const file = showing(DECOY)
      expect(settle([change], file, now)).toEqual(result({ pending: [change] }))
      expect(settle([change], file, ttl)).toEqual(result({ unmoved: [change] }))
    })

    it("expires a removal while the page shows a pick it replaced, which is the event's own place", () => {
      // The first pick reached the page and the removal did not.
      const removal = recordChange([place('photo', PICK)], place('photo', null, PICK, ACCEPTED + 5_000))[0]!
      const file = showing(PICK)
      expect(settle([removal], file, now)).toEqual(result({ pending: [removal] }))
      expect(settle([removal], file, ACCEPTED + 5_000 + OVERLAY_TTL_MS)).toEqual(result({ expired: [removal] }))
    })

    it('expires a place change with the others when the page could not be loaded', () => {
      const change = place('photo', PICK)
      expect(settle([change], null, ttl)).toEqual(result({ expired: [change] }))
    })
  })

  describe("a page that marks a place as the route's", () => {
    const ttl = ACCEPTED + OVERLAY_TTL_MS
    const ELSEWHERE: [number, number] = [-122.41, 37.78]
    /** The page with the note at a place from the route. */
    const lentAt = (coords: [number, number]) =>
      withEvents([START, PHOTO, { ...LENT_NOTE, coords }, SUMMARY, END])

    it('shows a removed place, also when the route lends the spot the event had', () => {
      const removal = place('note', null, LENT)
      expect(settle([removal], lentAt(LENT), now)).toEqual(result({ settled: [removal] }))
      expect(settle([removal], lentAt(ELSEWHERE), now)).toEqual(result({ settled: [removal] }))
      // The removal replaced a pick the page never showed.
      const undone = recordChange([place('note', PICK, LENT)], place('note', null, PICK, ACCEPTED + 5_000))[0]!
      expect(settle([undone], lentAt(LENT), now)).toEqual(result({ settled: [undone] }))
      expect(settle([undone], lentAt(PICK), now)).toEqual(result({ settled: [undone] }))
    })

    it('does not show a new place, wherever the route puts the event', () => {
      const pick = placeLent(PICK)
      const corrected = recordChange([pick], place('note', ELSEWHERE, PICK, ACCEPTED))[0]!
      for (const change of [pick, corrected]) {
        for (const coords of [LENT, ELSEWHERE, PICK]) {
          expect(settle([change], lentAt(coords), now)).toEqual(result({ pending: [change] }))
          // Not a privacy zone's work: a zone leaves no mark on the event's own place.
          expect(settle([change], lentAt(coords), ttl)).toEqual(result({ expired: [change] }))
        }
      }
    })

    it('shows the new place once the mark is gone', () => {
      const pick = place('note', PICK, LENT)
      const own = withEvents([START, PHOTO, { ...NOTE, coords: PICK }, SUMMARY, END])
      expect(settle([pick], own, now)).toEqual(result({ settled: [pick] }))
    })
  })

  describe('a place corrected before the page shows the first pick', () => {
    const CORRECTED: [number, number] = [-122.39, 37.8]
    const DECOY: [number, number] = [-122.42, 37.79]
    const corrected = recordChange([place('photo', PICK)], place('photo', CORRECTED, PICK, ACCEPTED + 5_000))[0]!
    const showing = (coords: [number, number] | null) =>
      withEvents([START, { ...PHOTO, coords }, NOTE, SUMMARY, END])

    it('stays pending while the page shows the place before the first pick, or the first pick', () => {
      expect(settle([corrected], DATA, now)).toEqual(result({ pending: [corrected] }))
      expect(settle([corrected], showing(PICK), now)).toEqual(result({ pending: [corrected] }))
    })

    it('settles when the page shows the corrected pick', () => {
      expect(settle([corrected], showing(CORRECTED), now)).toEqual(result({ settled: [corrected] }))
    })

    it('takes another place for a privacy zone at work only when the overlay ends', () => {
      // A decoy can stand for the first pick as well as the corrected one.
      expect(settle([corrected], showing(DECOY), now)).toEqual(result({ pending: [corrected] }))
      const ttl = ACCEPTED + 5_000 + OVERLAY_TTL_MS
      expect(settle([corrected], showing(DECOY), ttl)).toEqual(
        result({ settled: [corrected], elsewhere: [corrected] }),
      )
    })

    it('leaves the page at the end of the overlay when the page still shows the first pick', () => {
      const ttl = ACCEPTED + 5_000 + OVERLAY_TTL_MS
      expect(settle([corrected], showing(PICK), ttl)).toEqual(result({ unmoved: [corrected] }))
    })
  })
})

describe('REFETCH_DELAYS_MS', () => {
  it('rises, and ends when the overlay expires so the last fetch settles or expires every change', () => {
    expect([...REFETCH_DELAYS_MS].sort((a, b) => a - b)).toEqual([...REFETCH_DELAYS_MS])
    expect(new Set(REFETCH_DELAYS_MS).size).toBe(REFETCH_DELAYS_MS.length)
    expect(REFETCH_DELAYS_MS.at(-1)).toBe(OVERLAY_TTL_MS)
  })
})

describe('status lines', () => {
  it('says what happens after the API accepts each kind of change', () => {
    expect(acceptedStatus(text('photo', 'x'))).toBe('Saved. The public page updates within a minute.')
    expect(acceptedStatus(remove('photo'))).toBe('Deleted. The public page updates within a minute.')
    expect(acceptedStatus(insert())).toBe('Inserted. The public page updates within a few minutes.')
    expect(acceptedStatus(move('note', at(5)))).toBe('Saved. The public page updates within a minute.')
    expect(acceptedStatus(place('photo', PICK))).toBe('Saved. The public page updates within a minute.')
  })

  it('says the public page is up to date once every change has settled', () => {
    expect(catchUpStatus(result({ settled: [remove('photo')] }))).toBe('The public page is up to date.')
  })

  it('says nothing while a change is pending, or when nothing settled', () => {
    expect(catchUpStatus(result({ pending: [remove('note')], settled: [remove('photo')] }))).toBeNull()
    expect(catchUpStatus(result({ pending: [remove('note')] }))).toBeNull()
    expect(catchUpStatus(result({}))).toBeNull()
  })

  it('leaves the line to the changes the page does not show once the others have settled', () => {
    expect(catchUpStatus(result({ settled: [remove('photo')], expired: [remove('note')] }))).toBe('')
    expect(catchUpStatus(result({ settled: [remove('photo')], unmoved: [place('note', null)] }))).toBe('')
    expect(catchUpStatus(result({ expired: [remove('note')] }))).toBeNull()
  })

  it('says that the page shows a new place somewhere else, while other changes wait', () => {
    const moved = place('photo', PICK)
    const line =
      'The public page shows a different place. A privacy zone may cover the one you picked, or a newer edit replaced it.'
    expect(catchUpStatus(result({ settled: [moved], elsewhere: [moved] }))).toBe(line)
    expect(catchUpStatus(result({ pending: [remove('note')], settled: [moved], elsewhere: [moved] }))).toBe(line)
  })

  /** What the line says of changes that left the page, by default after a load that worked. */
  const unshown = (parts: Partial<Settlement>, checked = true) =>
    unshownStatus({ expired: [], unmoved: [], checked, ...parts })

  it('counts the changes the public page does not show once they have left the page', () => {
    expect(unshown({})).toBeNull()
    expect(unshown({ expired: [remove('photo')] })).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
    expect(unshown({ expired: [remove('photo'), text('summary', 'x')] })).toBe(
      'The public page does not show 2 changes yet. Reload to check, or Re-publish from the gear menu.',
    )
  })

  it('says the page could not be checked when the changes left after a failed load', () => {
    expect(unshown({ expired: [remove('photo')] }, false)).toBe(
      'The public page could not be checked for 1 change. Reload to check, or Re-publish from the gear menu.',
    )
  })

  it('says why the page can keep an earlier place: a privacy zone over the pick, or the route', () => {
    expect(unshown({ unmoved: [place('photo', PICK)] })).toBe(
      'The public page does not show the new place. A privacy zone may cover it; if not, Re-publish from the gear menu.',
    )
    expect(unshown({ unmoved: [place('note', null)] })).toBe(ROUTE_PLACE_STATUS)
    expect(ROUTE_PLACE_STATUS).toBe(
      'The public page still shows a place for the event. An event without a place of its own sits on the route ' +
        'at the point nearest its time; if this one had its own place, Re-publish from the gear menu.',
    )
  })

  it('points to Re-publish for every change that leaves the page before the page shows it', () => {
    // The page cannot tell a change that never reached it from one that left the place as it was.
    const left = [
      { expired: [remove('photo')] },
      { unmoved: [place('photo', PICK)] },
      { unmoved: [place('photo', null)] },
    ]
    for (const changes of left) expect(unshown(changes)).toContain('Re-publish from the gear menu.')
  })

  it('puts the count ahead of an earlier place the page keeps', () => {
    expect(unshown({ unmoved: [place('note', null)], expired: [remove('summary')] })).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
  })
})
