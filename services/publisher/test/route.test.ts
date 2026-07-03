import { describe, expect, it } from 'vitest'
import { MAX_ROUTE_POINTS, decimate, round6 } from '../src/route.js'

describe('route simplification (PRD §9.2: ≤ 2,000 points)', () => {
  it('leaves short routes untouched', () => {
    const points = [1, 2, 3]
    expect(decimate(points)).toBe(points)
    expect(decimate([], 10)).toEqual([])
  })

  it('decimates long routes to the cap, keeping first and last', () => {
    const points = Array.from({ length: 5001 }, (_, i) => i)
    const out = decimate(points)
    expect(out.length).toBeLessThanOrEqual(MAX_ROUTE_POINTS)
    expect(out[0]).toBe(0)
    expect(out.at(-1)).toBe(5000)
    // strictly increasing — no duplicates, order preserved
    for (let i = 1; i < out.length; i += 1) expect(out[i]!).toBeGreaterThan(out[i - 1]!)
  })

  it('exactly at the cap is untouched', () => {
    const points = Array.from({ length: MAX_ROUTE_POINTS }, (_, i) => i)
    expect(decimate(points)).toHaveLength(MAX_ROUTE_POINTS)
  })

  it('round6 matches the fixture precision (~0.1 m)', () => {
    expect(round6(-122.40212678)).toBe(-122.402127)
    expect(round6(37.7833)).toBe(37.7833)
  })
})
