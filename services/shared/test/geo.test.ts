import { describe, expect, it } from 'vitest'
import { haversineMeters, round6 } from '../src/index.js'

describe('haversineMeters (TRACK edge weights, PRD §6.1)', () => {
  it('is zero for identical points', () => {
    expect(haversineMeters(37.7749, -122.4194, 37.7749, -122.4194)).toBe(0)
  })

  it('matches the known SF → LA great-circle distance within 0.5%', () => {
    const m = haversineMeters(37.7749, -122.4194, 34.0522, -118.2437)
    expect(m).toBeGreaterThan(556_000)
    expect(m).toBeLessThan(562_000)
  })

  it('handles small deltas at street scale', () => {
    // 0.001° of latitude ≈ 111.2 m
    const m = haversineMeters(37.7749, -122.4194, 37.7759, -122.4194)
    expect(m).toBeGreaterThan(110)
    expect(m).toBeLessThan(112)
  })

  it('is symmetric', () => {
    const a = haversineMeters(51.5074, -0.1278, 48.8566, 2.3522)
    const b = haversineMeters(48.8566, 2.3522, 51.5074, -0.1278)
    expect(a).toBeCloseTo(b, 6)
  })
})

describe('round6 (what the public sees of a coordinate)', () => {
  it('keeps six decimals, on both sides of zero', () => {
    expect(round6(48.51234567891)).toBe(48.512346)
    expect(round6(-123.01234567891)).toBe(-123.012346)
    expect(round6(48.5)).toBe(48.5)
  })
})
