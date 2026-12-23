import { describe, expect, it } from 'vitest'
import { decimate } from '../src/server.js'

/** `get_route` thins a long route to `maxPoints`, 2 or more. Its last point is where the trip is now. */
describe('decimate', () => {
  const route = (length: number): number[] => Array.from({ length }, (_, i) => i)

  it('returns a route that fits as it is', () => {
    expect(decimate(route(5), 5)).toEqual(route(5))
    expect(decimate([], 2)).toEqual([])
  })

  it('fills the budget in order, from the first point to the last', () => {
    for (let length = 3; length <= 60; length += 1) {
      for (let maxPoints = 2; maxPoints < length; maxPoints += 1) {
        const thinned = decimate(route(length), maxPoints)
        expect(thinned, `${length} points to ${maxPoints}`).toHaveLength(maxPoints)
        expect([thinned[0], thinned.at(-1)]).toEqual([0, length - 1])
        for (let i = 1; i < thinned.length; i += 1) expect(thinned[i]!).toBeGreaterThan(thinned[i - 1]!)
      }
    }
  })
})
