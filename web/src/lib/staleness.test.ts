import { describe, expect, it } from 'vitest'
import {
  formatAgo,
  isEffectivelyLive,
  LIVE_MAX_AGE_MS,
  STALE_THRESHOLD_MS,
  stalenessMessage,
} from './staleness'

const T0 = Date.parse('2026-07-02T18:00:00.000Z')

describe('stalenessMessage', () => {
  it('is silent while fresh (≤ 15 min)', () => {
    expect(stalenessMessage('2026-07-02T18:00:00.000Z', T0)).toBeNull()
    expect(stalenessMessage('2026-07-02T18:00:00.000Z', T0 + STALE_THRESHOLD_MS)).toBeNull()
  })

  it('speaks up just past the threshold', () => {
    expect(stalenessMessage('2026-07-02T18:00:00.000Z', T0 + STALE_THRESHOLD_MS + 60_000)).toBe(
      'Last heard from Mike 16m ago',
    )
  })

  it('tells the 2h 14m story from the PRD', () => {
    const now = T0 + (2 * 60 + 14) * 60_000 + 30_000
    expect(stalenessMessage('2026-07-02T18:00:00.000Z', now)).toBe('Last heard from Mike 2h 14m ago')
  })

  it('handles unparseable timestamps by staying quiet', () => {
    expect(stalenessMessage('not-a-date', T0)).toBeNull()
  })
})

describe('isEffectivelyLive', () => {
  it('stays live when recently heard from (30 min ago)', () => {
    const last = new Date(T0 - 30 * 60_000).toISOString()
    expect(isEffectivelyLive('live', last, T0)).toBe(true)
  })

  it('retires the banner once silence exceeds the ceiling (12h ago) — the bug', () => {
    const last = new Date(T0 - 12 * 3_600_000).toISOString()
    expect(isEffectivelyLive('live', last, T0)).toBe(false)
  })

  it('is never live when the status is archived', () => {
    expect(isEffectivelyLive('archived', new Date(T0).toISOString(), T0)).toBe(false)
  })

  it('stays live with no timestamp yet (null)', () => {
    expect(isEffectivelyLive('live', null, T0)).toBe(true)
  })

  it('stays live when the timestamp is unparseable garbage', () => {
    expect(isEffectivelyLive('live', 'garbage', T0)).toBe(true)
  })

  it('is inclusive at exactly the ceiling and retires just past it', () => {
    const atCeiling = new Date(T0 - LIVE_MAX_AGE_MS).toISOString()
    expect(isEffectivelyLive('live', atCeiling, T0)).toBe(true)
    const pastCeiling = new Date(T0 - LIVE_MAX_AGE_MS - 1).toISOString()
    expect(isEffectivelyLive('live', pastCeiling, T0)).toBe(false)
  })
})

describe('formatAgo', () => {
  it('floors to minutes and never says 0m', () => {
    expect(formatAgo(30_000)).toBe('1m')
    expect(formatAgo(59 * 60_000)).toBe('59m')
  })

  it('drops zero components', () => {
    expect(formatAgo(60 * 60_000)).toBe('1h')
    expect(formatAgo(26 * 3_600_000)).toBe('1d 2h')
    expect(formatAgo(24 * 3_600_000)).toBe('1d')
  })

  it('formats hours + minutes', () => {
    expect(formatAgo((2 * 60 + 14) * 60_000)).toBe('2h 14m')
  })
})
