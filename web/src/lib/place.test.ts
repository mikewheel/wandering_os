import { describe, expect, it } from 'vitest'
import type { Ev, LineString } from '../types'
import {
  formatCoordinate,
  initialPickerCenter,
  parseCoordinate,
  parseLatLonPair,
  pixelsApart,
  round6,
  samePlace,
  wrapLon,
  zoomWithRoomAbove,
  zoomWithRoomBelow,
} from './place'

const ev = (id: string, minute: number, coords: [number, number] | null): Ev => ({
  id,
  type: 'note',
  t: new Date(Date.UTC(2026, 5, 26, 16, minute)).toISOString(),
  text: id,
  coords,
  asset: null,
  replyTo: null,
})

const ROUTE: LineString = {
  type: 'LineString',
  coordinates: [
    [-122.41, 37.78],
    [-122.4, 37.79],
  ],
}
const NO_ROUTE: LineString = { type: 'LineString', coordinates: [] }

describe('parseCoordinate', () => {
  it.each([
    ['37.8024', 'lat', 37.8024],
    ['  -122.4058 ', 'lon', -122.4058],
    ['\u2212122.4058', 'lon', -122.4058],
    ['+12.5', 'lat', 12.5],
    ['90', 'lat', 90],
    ['-90', 'lat', -90],
    ['180', 'lon', 180],
    ['-180', 'lon', -180],
    ['0', 'lon', 0],
    ['.5', 'lat', 0.5],
    ['12.', 'lat', 12],
  ] as const)('reads %j as a %s of %d', (raw, axis, expected) => {
    expect(parseCoordinate(raw, axis)).toBe(expected)
  })

  it.each([
    ['90.000001', 'lat'],
    ['-90.5', 'lat'],
    ['120', 'lat'],
    ['180.1', 'lon'],
    ['-181', 'lon'],
    ['', 'lat'],
    ['   ', 'lon'],
    ['north', 'lat'],
    ['12a', 'lat'],
    ['0x10', 'lat'],
    ['1e1', 'lat'],
    ['Infinity', 'lon'],
    ['NaN', 'lat'],
    ['-', 'lat'],
    ['.', 'lon'],
    ['--1', 'lat'],
    ['37,8024', 'lat'],
    ['37.8024, -122.4058', 'lat'],
  ] as const)('refuses %j as a %s', (raw, axis) => {
    expect(parseCoordinate(raw, axis)).toBeNull()
  })
})

describe('parseLatLonPair', () => {
  it.each([
    '37.8024, -122.4058',
    '37.8024,-122.4058',
    '37.8024 -122.4058',
    ' 37.8024 ;  -122.4058 ',
    '37.8024, \u2212122.4058',
  ])('reads %j, latitude first, as [lon, lat]', (raw) => {
    expect(parseLatLonPair(raw)).toEqual([-122.4058, 37.8024])
  })

  it.each([
    '37.8024',
    '',
    'north, west',
    '37.8024, -122.4058, 12',
    '37.8024,, -122.4058',
    // longitude first puts -122 in the latitude's place
    '-122.4058, 37.8024',
  ])('refuses %j', (raw) => {
    expect(parseLatLonPair(raw)).toBeNull()
  })
})

describe('round6', () => {
  it('rounds to six decimals, as the publisher does', () => {
    expect(round6(37.80240049)).toBe(37.8024)
    expect(round6(-122.40580051)).toBe(-122.405801)
    expect(round6(37.8024)).toBe(37.8024)
  })

  it('gives a plain zero for a tiny negative number', () => {
    expect(Object.is(round6(-0.0000004), 0)).toBe(true)
  })
})

describe('wrapLon', () => {
  it('leaves a longitude inside [-180, 180] as it is', () => {
    expect(wrapLon(-122.4058)).toBe(-122.4058)
    expect(wrapLon(180)).toBe(180)
    expect(wrapLon(-180)).toBe(-180)
  })

  it('brings a longitude from a copy of the world back into range', () => {
    expect(wrapLon(190)).toBe(-170)
    expect(wrapLon(-190)).toBe(170)
    expect(wrapLon(370)).toBe(10)
    expect(wrapLon(-122.4058 - 360)).toBeCloseTo(-122.4058, 9)
  })
})

describe('formatCoordinate', () => {
  it('writes six decimals with an ASCII minus, ready to edit', () => {
    expect(formatCoordinate(37.8024)).toBe('37.802400')
    expect(formatCoordinate(-122.4058)).toBe('-122.405800')
    expect(formatCoordinate(0)).toBe('0.000000')
  })
})

describe('samePlace', () => {
  it('treats two missing places as the same', () => {
    expect(samePlace(null, null)).toBe(true)
  })

  it('tells a place from no place', () => {
    expect(samePlace(null, [-122.4058, 37.8024])).toBe(false)
    expect(samePlace([-122.4058, 37.8024], null)).toBe(false)
  })

  it('matches within 0.00001 degrees on each axis', () => {
    expect(samePlace([-122.4058, 37.8024], [-122.405801, 37.802409])).toBe(true)
    expect(samePlace([-122.4058, 37.8024], [-122.4058, 37.80242])).toBe(false)
    expect(samePlace([-122.4058, 37.8024], [-122.40582, 37.8024])).toBe(false)
  })
})

describe('pixelsApart', () => {
  it('measures on a world that is 512 px wide at zoom 0 and doubles with each zoom', () => {
    expect(pixelsApart([0, 0], [90, 0], 0)).toBeCloseTo(128)
    expect(pixelsApart([0, 0], [90, 0], 3)).toBeCloseTo(1024)
    expect(pixelsApart([12.5, 41.9], [12.5, 41.9], 15)).toBe(0)
  })

  it('stretches latitudes away from the equator, as the map does', () => {
    const atEquator = pixelsApart([0, 0], [0, 0.01], 15)
    expect(pixelsApart([0, 0], [0.01, 0], 15)).toBeCloseTo(atEquator)
    expect(pixelsApart([0, 60], [0, 60.01], 15) / atEquator).toBeCloseTo(2, 2)
  })

  it('goes the short way round the world', () => {
    expect(pixelsApart([179.9, 0], [-179.9, 0], 0)).toBeCloseTo((0.2 / 360) * 512)
  })
})

describe('zoomWithRoomAbove', () => {
  it('is the zoom at which the world reaches that far up from the place', () => {
    // At zoom 0, half of its 512 px lie north of the equator.
    expect(zoomWithRoomAbove([12.5, 0], 256)).toBeCloseTo(0)
    expect(zoomWithRoomAbove([12.5, 0], 1024)).toBeCloseTo(2)
  })

  it('grows toward the north, where less of the world is left', () => {
    const TOP = 85.051129
    const reykjavik: [number, number] = [-21.9, 64.1]
    const zoom = zoomWithRoomAbove(reykjavik, 400)
    expect(zoom).toBeGreaterThan(zoomWithRoomAbove([-21.9, 0], 400))
    expect(pixelsApart(reykjavik, [-21.9, TOP], zoom)).toBeCloseTo(400, 0)
  })

  it('is 0 past 85° north, where the map has ended', () => {
    expect(zoomWithRoomAbove([0, 86], 400)).toBe(0)
    expect(zoomWithRoomAbove([0, 90], 400)).toBe(0)
  })
})

describe('zoomWithRoomBelow', () => {
  it('is the zoom at which the world reaches that far down from the place', () => {
    // At zoom 0, half of its 512 px lie south of the equator.
    expect(zoomWithRoomBelow([12.5, 0], 256)).toBeCloseTo(0)
    expect(zoomWithRoomBelow([12.5, 0], 1024)).toBeCloseTo(2)
  })

  it('grows toward the south, where less of the world is left', () => {
    const BOTTOM = -85.051129
    const mcMurdo: [number, number] = [166.67, -77.85]
    const zoom = zoomWithRoomBelow(mcMurdo, 200)
    expect(zoom).toBeGreaterThan(zoomWithRoomBelow([166.67, 0], 200))
    expect(pixelsApart(mcMurdo, [166.67, BOTTOM], zoom)).toBeCloseTo(200, 0)
  })

  it('is 0 past 85° south, where the map has ended', () => {
    expect(zoomWithRoomBelow([0, -86], 200)).toBe(0)
    expect(zoomWithRoomBelow([0, -90], 200)).toBe(0)
  })
})

describe('initialPickerCenter', () => {
  it("starts at the event's own place", () => {
    const own = ev('own', 30, [-122.39, 37.8])
    const events = [ev('before', 20, [-122.45, 37.75]), own]
    expect(initialPickerCenter(own, events, ROUTE)).toEqual([-122.39, 37.8])
  })

  it('takes the place of the nearest event in time when the event has none', () => {
    const target = ev('target', 30, null)
    const events = [
      ev('far before', 5, [-122.5, 37.7]),
      ev('just before', 26, [-122.42, 37.77]),
      target,
      ev('no place', 31, null),
      ev('after', 33, [-122.38, 37.81]),
    ]
    expect(initialPickerCenter(target, events, ROUTE)).toEqual([-122.38, 37.81])
  })

  it('prefers the earlier event when two are as near', () => {
    const target = ev('target', 30, null)
    const events = [ev('before', 25, [-122.42, 37.77]), target, ev('after', 35, [-122.38, 37.81])]
    expect(initialPickerCenter(target, events, ROUTE)).toEqual([-122.42, 37.77])
  })

  it('falls back to the start of the route', () => {
    const target = ev('target', 30, null)
    expect(initialPickerCenter(target, [target, ev('other', 40, null)], ROUTE)).toEqual([-122.41, 37.78])
  })

  it('gives null when nothing on the page has a place', () => {
    const target = ev('target', 30, null)
    expect(initialPickerCenter(target, [target], NO_ROUTE)).toBeNull()
  })
})
