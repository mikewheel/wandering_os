import { describe, expect, it } from 'vitest'
import {
  centerOffset,
  clampPan,
  formatClock,
  formatElapsed,
  hitBand,
  MIN_GAP,
  nearestIndex,
  nearestTimeIndex,
  RAIL_PAD,
  railLayout,
  shouldRecenter,
  timeAtX,
  timeX,
  visibleRange,
} from './timeline'

describe('railLayout (equal index spacing, enforced minimum gap)', () => {
  it('is empty for zero events and fills the container', () => {
    const l = railLayout(0, 960)
    expect(l.xs).toEqual([])
    expect(l.width).toBe(960)
  })

  it('centers a single dot', () => {
    const l = railLayout(1, 960)
    expect(l.xs).toEqual([480])
    expect(l.width).toBe(960)
  })

  it('spreads a few dots to fill the container (gap above the minimum)', () => {
    const l = railLayout(5, 960)
    // inner span = 960 - 2*16 = 928 → gap 232
    expect(l.gap).toBe(232)
    expect(l.xs[0]).toBe(RAIL_PAD)
    expect(l.xs[4]).toBe(960 - RAIL_PAD)
    expect(l.width).toBe(960)
  })

  it('enforces the minimum gap when dots would bunch, growing the rail', () => {
    const l = railLayout(60, 960)
    expect(l.gap).toBe(MIN_GAP)
    expect(l.xs[1]! - l.xs[0]!).toBe(MIN_GAP)
    expect(l.width).toBe(2 * RAIL_PAD + 59 * MIN_GAP) // 1212 > 960 → rail pans
    expect(l.width).toBeGreaterThan(960)
  })

  it('honors a custom minimum gap and pad', () => {
    const l = railLayout(100, 500, 18, 10)
    expect(l.gap).toBe(18)
    expect(l.xs[0]).toBe(10)
    expect(l.width).toBe(2 * 10 + 99 * 18)
  })
})

describe('clampPan / centerOffset (rail panning)', () => {
  it('never pans when the rail fits the container', () => {
    expect(clampPan(120, 960, 960)).toBe(0)
    expect(clampPan(-50, 960, 800)).toBe(0)
  })

  it('clamps to [0, rail - container]', () => {
    expect(clampPan(-10, 400, 1200)).toBe(0)
    expect(clampPan(500, 400, 1200)).toBe(500)
    expect(clampPan(900, 400, 1200)).toBe(800)
  })

  it('centers the active dot, clamped at both rail edges', () => {
    expect(centerOffset(600, 400, 1200)).toBe(400)
    expect(centerOffset(10, 400, 1200)).toBe(0)
    expect(centerOffset(1190, 400, 1200)).toBe(800)
    expect(centerOffset(480, 960, 960)).toBe(0)
  })
})

describe('nearestIndex (snap-select over dot positions)', () => {
  const xs = [16, 36, 56, 76]

  it('returns 0 for an empty rail', () => {
    expect(nearestIndex([], 123)).toBe(0)
  })

  it('snaps to the nearest dot, first dot winning ties', () => {
    expect(nearestIndex(xs, -100)).toBe(0)
    expect(nearestIndex(xs, 16)).toBe(0)
    expect(nearestIndex(xs, 25)).toBe(0)
    expect(nearestIndex(xs, 26)).toBe(0) // equidistant → first
    expect(nearestIndex(xs, 27)).toBe(1)
    expect(nearestIndex(xs, 70)).toBe(3)
    expect(nearestIndex(xs, 9999)).toBe(3)
  })
})

describe('visibleRange (which dots sit in the panned viewport)', () => {
  const xs = [16, 36, 56, 76, 96, 116]

  it('covers everything when the rail fits', () => {
    expect(visibleRange(xs, 0, 200)).toEqual([0, 5])
  })

  it('returns the inclusive index window under the viewport', () => {
    expect(visibleRange(xs, 30, 40)).toEqual([1, 2]) // [30, 70] → 36, 56
    expect(visibleRange(xs, 50, 30)).toEqual([2, 3]) // [50, 80] → 56, 76
  })

  it('is [-1, -1] when no dot is visible', () => {
    expect(visibleRange(xs, 200, 40)).toEqual([-1, -1])
    expect(visibleRange([], 0, 100)).toEqual([-1, -1])
  })
})

describe('shouldRecenter (auto-center only on genuine nav)', () => {
  it('centers on first render (no previous index)', () => {
    expect(shouldRecenter(null, 0)).toBe(true)
    expect(shouldRecenter(null, 30)).toBe(true)
  })

  it('centers when activeIndex actually changed (nav in either direction)', () => {
    expect(shouldRecenter(4, 5)).toBe(true)
    expect(shouldRecenter(5, 4)).toBe(true)
    expect(shouldRecenter(0, 59)).toBe(true)
  })

  it('holds the pan when only the rail identity changed (live poll append)', () => {
    expect(shouldRecenter(10, 10)).toBe(false)
    expect(shouldRecenter(0, 0)).toBe(false)
  })
})

describe('hitBand (rail vs context-strip pointer bands)', () => {
  it('y above the rail bottom is the rail band', () => {
    expect(hitBand(0, 36)).toBe('rail')
    expect(hitBand(35, 36)).toBe('rail')
  })

  it('y at or below the rail bottom is the strip band', () => {
    expect(hitBand(36, 36)).toBe('strip')
    expect(hitBand(60, 36)).toBe('strip')
  })

  it('out-of-range y (captured drag above the scrubber) stays on the rail', () => {
    expect(hitBand(-25, 36)).toBe('rail')
  })
})

describe('timeAtX (inverse strip scale, container coordinates)', () => {
  it('inverts timeX: pads map to t0/t1, midpoint to the mid time', () => {
    expect(timeAtX(RAIL_PAD, 1000, 2000, 500)).toBe(1000)
    expect(timeAtX(500 - RAIL_PAD, 1000, 2000, 500)).toBe(2000)
    expect(timeAtX(250, 1000, 2000, 500)).toBe(1500)
    expect(timeAtX(timeX(1250, 1000, 2000, 500), 1000, 2000, 500)).toBeCloseTo(1250, 6)
  })

  it('extrapolates past the pads (nearest-by-time clamps downstream)', () => {
    expect(timeAtX(0, 1000, 2000, 500)).toBeLessThan(1000)
    expect(timeAtX(500, 1000, 2000, 500)).toBeGreaterThan(2000)
  })

  it('guards a zero-width scale', () => {
    expect(timeAtX(10, 1000, 2000, 2 * RAIL_PAD)).toBe(1000)
    expect(timeAtX(10, 1000, 2000, 0)).toBe(1000)
  })
})

describe('nearestTimeIndex (strip clicks select by true time)', () => {
  // Uneven trip: a morning cluster and one far evening event.
  const times = [0, 60_000, 120_000, 2_400_000] // T0, +1m, +2m, +40m
  const t0 = 0
  const t1 = 2_400_000

  it('returns 0 for an empty trip', () => {
    expect(nearestTimeIndex([], 480, t0, t1, 960)).toBe(0)
  })

  it('picks the event nearest in TIME at the clicked x, not by index spacing', () => {
    // x=700 of 960 → ≈ t0+29.5min: nearest by time is the +40m event (idx 3);
    // index-space snapping over 4 equal dots would have said idx 2.
    expect(nearestTimeIndex(times, 700, t0, t1, 960)).toBe(3)
    // x=480 → ≈ t0+20min: 18min from the +2m event beats 20min from +40m.
    expect(nearestTimeIndex(times, 480, t0, t1, 960)).toBe(2)
    // Left pad → trip start.
    expect(nearestTimeIndex(times, RAIL_PAD, t0, t1, 960)).toBe(0)
    // Right edge → the evening event.
    expect(nearestTimeIndex(times, 960 - RAIL_PAD, t0, t1, 960)).toBe(3)
  })

  it('clamps clicks past either edge to the first/last event', () => {
    expect(nearestTimeIndex(times, -50, t0, t1, 960)).toBe(0)
    expect(nearestTimeIndex(times, 5000, t0, t1, 960)).toBe(3)
  })
})

describe('timeX (true-time context strip scale)', () => {
  it('maps t0 → left pad and t1 → right pad', () => {
    expect(timeX(1000, 1000, 2000, 500)).toBe(RAIL_PAD)
    expect(timeX(2000, 1000, 2000, 500)).toBe(500 - RAIL_PAD)
    expect(timeX(1500, 1000, 2000, 500)).toBe(250)
  })

  it('guards a zero span', () => {
    expect(timeX(1000, 1000, 1000, 500)).toBe(RAIL_PAD)
  })
})

describe('formatElapsed (T+HH:MM:SS since trip start)', () => {
  it('renders zero and floors sub-second', () => {
    expect(formatElapsed(0)).toBe('T+00:00:00')
    expect(formatElapsed(999)).toBe('T+00:00:00')
  })

  it('clamps negative to T+00:00:00', () => {
    expect(formatElapsed(-5000)).toBe('T+00:00:00')
  })

  it('renders hours, minutes, seconds', () => {
    expect(formatElapsed(3_661_000)).toBe('T+01:01:01')
    expect(formatElapsed(59_000)).toBe('T+00:00:59')
  })

  it('lets hours run past 24 on multi-day trips', () => {
    expect(formatElapsed((90 * 3600 + 2 * 60 + 5) * 1000)).toBe('T+90:02:05')
  })
})

describe('formatClock (absolute capture time, HH:MM:SS)', () => {
  it('renders local wall-clock time as HH:MM:SS', () => {
    const iso = '2026-07-04T12:34:56.000Z'
    const d = new Date(iso)
    const p = (n: number) => String(n).padStart(2, '0')
    expect(formatClock(iso)).toBe(`${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`)
    expect(formatClock(iso)).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('renders local midnight as 00, not 24', () => {
    const localMidnight = new Date(2026, 0, 2, 0, 0, 5)
    expect(formatClock(localMidnight.toISOString())).toBe('00:00:05')
  })
})
