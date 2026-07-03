import { describe, expect, it } from 'vitest'
import { formatAgo, STALE_THRESHOLD_MS, stalenessMessage } from './staleness'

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
