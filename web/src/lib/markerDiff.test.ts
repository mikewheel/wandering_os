import { describe, expect, it } from 'vitest'
import type { Ev, EvType } from '../types'
import { markerDiff, markerLabel, type ShownMarker } from './markerDiff'

const ev = (id: string, type: EvType, text: string | null, coords: [number, number] | null): Ev => ({
  id,
  type,
  t: '2026-06-26T16:30:00.000Z',
  text,
  coords,
  asset: null,
  replyTo: null,
})

const PHOTO = ev('photo', 'photo', 'Badge pickup at Moscone', [-122.401, 37.784])
const NOTE = ev('note', 'note', 'Ferry Building', [-122.393, 37.795])
const START = ev('start', 'trip_start', null, null)

/** The markers MapView would show for these events. */
const shownFor = (events: Ev[]): Map<string, ShownMarker> =>
  new Map(
    events.flatMap((e) => (e.coords ? [[e.id, { coords: e.coords, label: markerLabel(e) }] as const] : [])),
  )

describe('markerLabel', () => {
  it('names the type and the start of the text', () => {
    expect(markerLabel(PHOTO)).toBe('Photo: Badge pickup at Moscone')
    expect(markerLabel(START)).toBe('Trip start')
    expect(markerLabel({ type: 'note', text: 'x'.repeat(100) })).toBe(`Note: ${'x'.repeat(80)}`)
  })
})

describe('markerDiff', () => {
  it('changes nothing for an unchanged list', () => {
    const events = [START, PHOTO, NOTE]
    expect(markerDiff(shownFor(events), events)).toEqual({ add: [], move: [], relabel: [], remove: [] })
  })

  it('adds a marker for a new event with coordinates, at its index', () => {
    const events = [START, PHOTO, NOTE]
    expect(markerDiff(shownFor([START, PHOTO]), events).add).toEqual([
      { event: NOTE, index: 2, label: 'Note: Ferry Building' },
    ])
  })

  it('adds no marker for an event without coordinates', () => {
    const inserted = ev('inserted', 'note', 'The missing quarter hour', null)
    expect(markerDiff(shownFor([PHOTO]), [PHOTO, inserted])).toEqual({ add: [], move: [], relabel: [], remove: [] })
  })

  it('moves a marker whose event has new coordinates', () => {
    const moved = { ...NOTE, coords: [-122.39, 37.8] as [number, number] }
    expect(markerDiff(shownFor([PHOTO, NOTE]), [PHOTO, moved]).move).toEqual([{ id: 'note', coords: [-122.39, 37.8] }])
  })

  it('relabels a marker whose text changed, down to the bare type for no text', () => {
    const edited = { ...PHOTO, text: 'Corrected caption' }
    const cleared = { ...NOTE, text: null }
    expect(markerDiff(shownFor([PHOTO, NOTE]), [edited, cleared]).relabel).toEqual([
      { id: 'photo', label: 'Photo: Corrected caption' },
      { id: 'note', label: 'Note' },
    ])
  })

  it('removes the marker of an event that left the list', () => {
    expect(markerDiff(shownFor([START, PHOTO, NOTE]), [START, NOTE])).toEqual({
      add: [],
      move: [],
      relabel: [],
      remove: ['photo'],
    })
  })

  it('removes the marker of an event that lost its coordinates', () => {
    const hidden = { ...PHOTO, coords: null }
    expect(markerDiff(shownFor([PHOTO, NOTE]), [hidden, NOTE]).remove).toEqual(['photo'])
  })
})
