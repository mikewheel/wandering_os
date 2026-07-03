import { describe, expect, it } from 'vitest'
import { createRateLimiter } from '../src/rate-limit.js'

describe('createRateLimiter (PRD §16.7 kill switch #4)', () => {
  it('allows up to the limit, then denies', () => {
    const limiter = createRateLimiter(3, () => 0)
    expect(limiter.allow('tok')).toBe(true)
    expect(limiter.allow('tok')).toBe(true)
    expect(limiter.allow('tok')).toBe(true)
    expect(limiter.allow('tok')).toBe(false)
  })

  it('tracks tokens independently', () => {
    const limiter = createRateLimiter(1, () => 0)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('b')).toBe(true)
    expect(limiter.allow('a')).toBe(false)
  })

  it('resets after the hour window rolls over', () => {
    let t = 0
    const limiter = createRateLimiter(1, () => t)
    expect(limiter.allow('tok')).toBe(true)
    expect(limiter.allow('tok')).toBe(false)
    t = 3_600_000
    expect(limiter.allow('tok')).toBe(true)
  })
})
