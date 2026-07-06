/**
 * Pure layout + format logic for the dot-rail timeline (PRD §9.5).
 *
 * The rail spaces one dot per content event at EQUAL INDEX intervals — users
 * flip events like slides, so before-vs-after matters and time-proportional
 * bunching does not. A minimum gap keeps every dot tappable; when the rail
 * outgrows its container it pans horizontally and the active dot is kept
 * centered. True time lives in the context strip below (see `timeX`).
 */

/** Minimum center-to-center gap between dots, px — the tap-target floor. */
export const MIN_GAP = 20

/** Horizontal padding inside the rail and the context strip, px. */
export const RAIL_PAD = 16

export interface RailLayout {
  /** Dot centers, in rail (content) coordinates. */
  xs: number[]
  /** Total rail width; wider than the container ⇒ the rail pans. */
  width: number
  /** The applied inter-dot gap. */
  gap: number
}

/**
 * Equal-index dot spacing: dots spread to fill the container when they fit,
 * and never sit closer than `minGap` when they don't — the rail grows and
 * pans instead.
 */
export function railLayout(
  count: number,
  containerWidth: number,
  minGap: number = MIN_GAP,
  pad: number = RAIL_PAD,
): RailLayout {
  if (count <= 0) return { xs: [], width: containerWidth, gap: minGap }
  if (count === 1) return { xs: [containerWidth / 2], width: containerWidth, gap: minGap }
  const inner = Math.max(0, containerWidth - 2 * pad)
  const gap = Math.max(minGap, inner / (count - 1))
  const xs = Array.from({ length: count }, (_, i) => pad + i * gap)
  const width = Math.max(containerWidth, 2 * pad + (count - 1) * gap)
  return { xs, width, gap }
}

/** Clamp a pan offset to what the rail can actually scroll: [0, rail − container]. */
export function clampPan(offset: number, containerWidth: number, railWidth: number): number {
  const max = Math.max(0, railWidth - containerWidth)
  return Math.min(max, Math.max(0, offset))
}

/** The pan offset that centers `activeX` in the viewport, clamped to the rail. */
export function centerOffset(activeX: number, containerWidth: number, railWidth: number): number {
  return clampPan(activeX - containerWidth / 2, containerWidth, railWidth)
}

/** Snap-select: the index of the dot nearest to x (first dot wins ties). */
export function nearestIndex(xs: readonly number[], x: number): number {
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i]! - x)
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

/**
 * The inclusive [first, last] dot indices inside the panned viewport, or
 * [-1, -1] when none are — feeds the context strip's window indicator.
 */
export function visibleRange(
  xs: readonly number[],
  pan: number,
  containerWidth: number,
): [number, number] {
  let first = -1
  let last = -1
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i]!
    if (x >= pan && x <= pan + containerWidth) {
      if (first === -1) first = i
      last = i
    }
  }
  return [first, last]
}

/**
 * Auto-center policy: re-center the rail only on genuine navigation — the
 * first render (no previous index) or an actual activeIndex change. A rail
 * identity change alone (a live poll appending events, so events.length
 * grows) must never move a user's wheel-panned rail.
 */
export function shouldRecenter(prevActiveIndex: number | null, activeIndex: number): boolean {
  return prevActiveIndex === null || prevActiveIndex !== activeIndex
}

/**
 * Which hit band a pointer y (relative to the scrubber top) falls in. The
 * scrubber is one hit target with two coordinate systems stacked: the dot
 * rail (index space, pannable) on top, the true-time context strip below.
 * Out-of-range y (a captured drag above the scrubber) stays on the rail.
 */
export function hitBand(y: number, railHeight: number): 'rail' | 'strip' {
  return y >= railHeight ? 'strip' : 'rail'
}

/**
 * Inverse of `timeX`: container x → time on the [t0, t1] strip scale.
 * Extrapolates past the pads — callers snap to a nearest event, which
 * clamps to the trip's ends naturally.
 */
export function timeAtX(
  x: number,
  t0: number,
  t1: number,
  width: number,
  pad: number = RAIL_PAD,
): number {
  const span = width - 2 * pad
  if (span <= 0) return t0
  return t0 + ((x - pad) / span) * (t1 - t0)
}

/**
 * Strip-click selection: the index of the event whose capture time is
 * nearest to the time under container x — the strip is true-time, so its
 * clicks resolve on the [t0, t1] scale, never by index spacing or pan.
 */
export function nearestTimeIndex(
  times: readonly number[],
  x: number,
  t0: number,
  t1: number,
  width: number,
  pad: number = RAIL_PAD,
): number {
  return nearestIndex(times, timeAtX(x, t0, t1, width, pad))
}

/** True-time x for the context strip: linear [t0, t1] → [pad, width − pad]. */
export function timeX(
  ms: number,
  t0: number,
  t1: number,
  width: number,
  pad: number = RAIL_PAD,
): number {
  const span = Math.max(1, t1 - t0)
  return pad + ((ms - t0) / span) * (width - 2 * pad)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/**
 * Elapsed-since-trip-start readout: `T+HH:MM:SS`. Negative clamps to
 * T+00:00:00; hours run past 24 on multi-day trips (no day wrap).
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `T+${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

/**
 * Absolute capture time readout: local wall-clock `HH:MM:SS`, same tz-aware
 * en-US approach as lib/format.ts (h23 avoids Intl's "24:00" midnight quirk).
 */
export function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', {
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
