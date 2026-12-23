import { describe, expect, it } from 'vitest'
import { byCapture, nearestFix } from '../src/projection.js'
import type { TrackFix } from '../src/source.js'

const MINUTE = 60_000
const fix = (id: string, minute: number): TrackFix => ({
  id, type: 'location_stream', t: minute * MINUTE, seq: null, lat: 44.4, lon: -68.2,
})

/** The order of `ORDER BY e.t, e.seq` in the graph (golden.int.test.ts). */
describe('byCapture', () => {
  it('goes by time, then by receipt, and puts an event without `seq` last in its moment', () => {
    const event = (t: number, seq: string | null) => ({ t, seq })
    const ordered = [event(1, 'A'), event(1, 'B'), event(1, null), event(2, 'A'), event(2, null)]
    expect([...ordered].sort(byCapture)).toEqual(ordered)
    expect([...ordered].reverse().sort(byCapture)).toEqual(ordered)
  })
})

/** The rule of the graph-writer's anchors.ts, by which the graph's own events borrow a place. */
describe('nearestFix', () => {
  it.each([
    ['the nearer one', [fix('a', 0), fix('b', 8)], 5, 'b'],
    ['the earlier of two equally near', [fix('b', 0), fix('a', 10)], 5, 'b'],
    ['the lower eventId of two at one moment', [fix('b', 3), fix('a', 3)], 5, 'a'],
    ['one exactly 15 minutes before', [fix('a', 0)], 15, 'a'],
    ['one exactly 15 minutes after', [fix('a', 15)], 0, 'a'],
    ['none further away', [fix('a', 0), fix('b', 31)], 15.5, undefined],
    ['none on an empty route', [], 0, undefined],
  ])('gives %s', (_, track, minute, id) => {
    expect(nearestFix(track, minute * MINUTE)?.id).toBe(id)
    expect(nearestFix([...track].reverse(), minute * MINUTE)?.id).toBe(id)
  })
})
