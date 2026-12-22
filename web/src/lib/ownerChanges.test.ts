import { describe, expect, it } from 'vitest'
import type { Ev, EvType, TripData } from '../types'
import {
  OVERLAY_TTL_MS,
  REFETCH_DELAYS_MS,
  acceptedStatus,
  applyChanges,
  catchUpStatus,
  changeTarget,
  recordChange,
  settle,
  type OwnerChange,
} from './ownerChanges'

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
const text = (eventId: string, value: string, acceptedAt = ACCEPTED): OwnerChange => ({
  kind: 'text',
  eventId,
  text: value,
  acceptedAt,
})
const remove = (eventId: string, acceptedAt = ACCEPTED): OwnerChange => ({ kind: 'delete', eventId, acceptedAt })
const INSERTED = ev('inserted', 'note', 15, 'The missing quarter hour')
const insert = (event: Ev = INSERTED, acceptedAt = ACCEPTED): OwnerChange => ({ kind: 'insert', event, acceptedAt })

const ids = (data: TripData): string[] => data.events.map((e) => e.id)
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
    expect(recordChange([older, other], newer)).toEqual([other, newer])
  })

  it('lets a delete replace every change for its event', () => {
    const changes = [insert(), text('inserted', 'The missing half hour'), text('photo', 'Corrected caption')]
    expect(recordChange(changes, remove('inserted'))).toEqual([text('photo', 'Corrected caption'), remove('inserted')])
  })

  it('leaves the list it was given unchanged', () => {
    const changes = [text('photo', 'Corrected caption')]
    recordChange(changes, remove('photo'))
    expect(changes).toEqual([text('photo', 'Corrected caption')])
  })
})

describe('changeTarget', () => {
  it('names the event a change is about', () => {
    expect(changeTarget(text('photo', 'x'))).toBe('photo')
    expect(changeTarget(remove('note'))).toBe('note')
    expect(changeTarget(insert())).toBe('inserted')
  })
})

describe('settle', () => {
  const now = ACCEPTED + 10_000

  it('settles a text change when the fetched text is equal, and keeps it pending otherwise', () => {
    const change = text('photo', 'Corrected caption')
    expect(settle([change], DATA, now)).toEqual({ pending: [change], settled: [], expired: [] })
    const published = withEvents([START, { ...PHOTO, text: 'Corrected caption' }, NOTE, SUMMARY, END])
    expect(settle([change], published, now)).toEqual({ pending: [], settled: [change], expired: [] })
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
    expect(settle(changes, DATA, now)).toEqual({ pending: changes, settled: [], expired: [] })
  })

  it('expires a change the page has not shown once it is OVERLAY_TTL_MS old', () => {
    const change = text('photo', 'Corrected caption')
    expect(settle([change], DATA, ACCEPTED + OVERLAY_TTL_MS - 1).pending).toEqual([change])
    expect(settle([change], DATA, ACCEPTED + OVERLAY_TTL_MS)).toEqual({ pending: [], settled: [], expired: [change] })
  })

  it('settles rather than expires a change the page shows at the TTL', () => {
    const change = remove('photo')
    const published = withEvents([START, NOTE, SUMMARY, END])
    expect(settle([change], published, ACCEPTED + OVERLAY_TTL_MS).settled).toEqual([change])
  })

  it('only expires changes when the fetch failed', () => {
    const fresh = text('photo', 'Corrected caption', ACCEPTED + 60_000)
    const old = remove('note', ACCEPTED)
    expect(settle([fresh, old], null, ACCEPTED + OVERLAY_TTL_MS)).toEqual({
      pending: [fresh],
      settled: [],
      expired: [old],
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
  })

  it('says the public page is up to date once every change has settled', () => {
    const change = remove('photo')
    expect(catchUpStatus({ pending: [], settled: [change], expired: [] }, true)).toBe('The public page is up to date.')
  })

  it('says nothing while a change is pending, or when nothing settled', () => {
    expect(catchUpStatus({ pending: [remove('note')], settled: [remove('photo')], expired: [] }, true)).toBeNull()
    expect(catchUpStatus({ pending: [remove('note')], settled: [], expired: [] }, true)).toBeNull()
    expect(catchUpStatus({ pending: [], settled: [], expired: [] }, true)).toBeNull()
  })

  it('names the changes the public page does not show when they expire', () => {
    expect(catchUpStatus({ pending: [], settled: [], expired: [remove('photo')] }, true)).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
    expect(
      catchUpStatus({ pending: [], settled: [remove('note')], expired: [remove('photo'), text('summary', 'x')] }, true),
    ).toBe('The public page does not show 2 changes yet. Reload to check, or Re-publish from the gear menu.')
  })

  it('says the page could not be checked when the changes expire after a failed fetch', () => {
    expect(catchUpStatus({ pending: [], settled: [], expired: [remove('photo')] }, false)).toBe(
      'The public page could not be checked for 1 change. Reload to check, or Re-publish from the gear menu.',
    )
  })
})
