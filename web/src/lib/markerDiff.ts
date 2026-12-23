import type { Ev } from '../types'
import { typeLabel } from './colors'

/** What the map shows for one event's marker. */
export interface ShownMarker {
  coords: [number, number]
  label: string
}

/** The steps that take the map's markers to a new list of events. */
export interface MarkerDiff {
  /** Events with coordinates and no marker, with their index in the list. */
  add: { event: Ev; index: number; label: string }[]
  /** Markers whose event has new coordinates. */
  move: { id: string; coords: [number, number] }[]
  /** Markers whose event has new text. */
  relabel: { id: string; label: string }[]
  /** Markers whose event left the list or lost its coordinates. */
  remove: string[]
}

/** A marker's accessible name: the type and the first 80 characters of the text. */
export const markerLabel = (e: Pick<Ev, 'type' | 'text'>): string =>
  `${typeLabel(e.type)}${e.text ? `: ${e.text.slice(0, 80)}` : ''}`

/**
 * Compares the markers on the map, by event id, with the events to show. An
 * owner's edit relabels a marker and a delete removes one, without a reload.
 */
export function markerDiff(shown: ReadonlyMap<string, ShownMarker>, events: readonly Ev[]): MarkerDiff {
  const diff: MarkerDiff = { add: [], move: [], relabel: [], remove: [] }
  const wanted = new Set<string>()
  events.forEach((event, index) => {
    if (!event.coords) return
    wanted.add(event.id)
    const label = markerLabel(event)
    const marker = shown.get(event.id)
    if (!marker) {
      diff.add.push({ event, index, label })
      return
    }
    if (marker.coords[0] !== event.coords[0] || marker.coords[1] !== event.coords[1]) {
      diff.move.push({ id: event.id, coords: event.coords })
    }
    if (marker.label !== label) diff.relabel.push({ id: event.id, label })
  })
  for (const id of shown.keys()) if (!wanted.has(id)) diff.remove.push(id)
  return diff
}
