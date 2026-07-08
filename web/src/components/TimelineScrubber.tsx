import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { STAY_COLOR, typeColor, typeLabel } from '../lib/colors'
import { formatTime } from '../lib/format'
import {
  centerOffset,
  clampPan,
  formatClock,
  formatElapsed,
  hitBand,
  nearestIndex,
  nearestTimeIndex,
  railLayout,
  shouldRecenter,
  timeX,
  visibleRange,
} from '../lib/timeline'
import type { Ev, Stay } from '../types'

const RAIL_H = 36
const DOT_R = 6
const DOT_R_ACTIVE = 8
const RING_R = 11.5
const STRIP_H = 30
/** The context strip's band area (the "slim true-time strip") is 16px tall. */
const BAND_TOP = 2
const BAND_H = 16

export interface TimelineScrubberProps {
  events: readonly Ev[]
  stays: readonly Stay[]
  /** Route fix count — drawn as faint density micro-ticks. */
  routeCount: number
  t0: number
  t1: number
  activeIndex: number
  onSelect: (index: number) => void
}

/**
 * The timeline scrubber (PRD §9.5), redesigned as a dot rail: one circular
 * dot per content event at EQUAL INDEX spacing with an enforced minimum gap
 * — users flip events like slides, so before-vs-after beats time-proportional
 * bunching. When the rail outgrows the row it pans (active dot auto-centered;
 * wheel scrolls; drag keeps snap-to-nearest scrub semantics). True time is
 * preserved by the slim context strip below (stay bands + density micro-ticks
 * + a viewport-window indicator) and by the two LCD readouts (absolute
 * capture time, elapsed since trip start). Keyboard-complete via
 * role="slider" — still one of the five activeIndex writers.
 */
export function TimelineScrubber({ events, stays, routeCount, t0, t1, activeIndex, onSelect }: TimelineScrubberProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(960)

  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width
      if (w && w > 80) setWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Dot rail: equal index spacing, min-gap floor (lib/timeline).
  const rail = useMemo(() => railLayout(events.length, width), [events.length, width])

  // Rail panning. 'smooth' pans (auto-center) animate; wheel pans don't.
  const [pan, setPan] = useState(0)
  const [panSmooth, setPanSmooth] = useState(true)
  const panRef = useRef(pan)
  panRef.current = pan
  const railRef = useRef(rail)
  railRef.current = rail
  const widthRef = useRef(width)
  widthRef.current = width
  const dragging = useRef(false)

  // Auto-center the active dot on genuine nav ONLY (shouldRecenter): the
  // effect also fires when rail identity changes — a live poll appending an
  // event, a resize relayout — and those must not move a user's wheel-panned
  // rail. Suspended mid-drag, where the rail sliding under a held pointer
  // would fight the scrub; recentered on pointer up.
  const prevActive = useRef<number | null>(null)
  useEffect(() => {
    const prev = prevActive.current
    prevActive.current = activeIndex
    if (dragging.current || !shouldRecenter(prev, activeIndex)) return
    setPanSmooth(true)
    setPan(centerOffset(rail.xs[activeIndex] ?? 0, width, rail.width))
  }, [activeIndex, rail, width])

  // Wheel/trackpad horizontal scroll pans the rail. Native listener because
  // React registers wheel as passive, which blocks preventDefault.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const railW = railRef.current.width
      if (railW <= widthRef.current) return
      e.preventDefault()
      const d = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY
      setPanSmooth(false)
      setPan((p) => clampPan(p + d, widthRef.current, railW))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Pointer scrub. The two coordinate systems (index-space dot rail on top,
  // true-time context strip below) are chosen ONCE at pointer-down and LATCHED
  // for the whole drag — the old code re-derived the band from pointer y on
  // every move, so a finger drifting across the RAIL_H boundary flipped
  // between index-space and true-time, jumping to a seemingly-random event
  // (the mobile "glitches out" report). Touch/pen always scrub the index-space
  // rail: the true-time strip bunches temporally-clustered events under a
  // fingertip, so it stays a mouse-precision affordance (and a read-only
  // overview on touch). The prev/next stepper below is the granular control.
  const times = useMemo(() => events.map((e) => Date.parse(e.t)), [events])
  const band = useRef<'rail' | 'strip'>('rail')
  const selectAt = (clientX: number) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect || rail.xs.length === 0) return
    const x = clientX - rect.left
    onSelect(
      band.current === 'strip'
        ? nearestTimeIndex(times, x, t0, t1, width)
        : nearestIndex(rail.xs, x + panRef.current),
    )
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const y = rect ? e.clientY - rect.top : 0
    // mouse keeps the true-time strip; touch/pen are always index-space
    band.current = e.pointerType === 'mouse' ? hitBand(y, RAIL_H) : 'rail'
    dragging.current = true
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // jsdom / older browsers without pointer capture — drag still works
    }
    selectAt(e.clientX)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragging.current) selectAt(e.clientX)
  }
  const onPointerUp = () => {
    dragging.current = false
    setPanSmooth(true)
    setPan(centerOffset(rail.xs[activeIndex] ?? 0, width, rail.width))
  }

  // Prev/next stepper — the reliable, granular control on touch, where a
  // fingertip can't land on an exact dot. Clamped; the buttons disable at the
  // ends. Same activeIndex writer as the rail and the arrow keys.
  const step = (delta: number) =>
    onSelect(Math.max(0, Math.min(events.length - 1, activeIndex + delta)))

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const to =
      e.key === 'ArrowLeft' || e.key === 'ArrowDown'
        ? activeIndex - 1
        : e.key === 'ArrowRight' || e.key === 'ArrowUp'
          ? activeIndex + 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? events.length - 1
              : null
    if (to === null) return
    e.preventDefault()
    e.stopPropagation() // the scrubber is its own writer; don't double-fire card nav
    onSelect(Math.max(0, Math.min(events.length - 1, to)))
  }

  const active = events[activeIndex]
  const microCount = Math.min(routeCount, 220)

  // Context strip: true time. The window indicator marks where the visible
  // dots sit in [t0, t1] — what equal spacing gives up, the strip keeps.
  const stripX = (ms: number) => timeX(ms, t0, t1, width)
  const [visFirst, visLast] = visibleRange(rail.xs, pan, width)
  const winX1 = visFirst >= 0 ? stripX(Date.parse(events[visFirst]!.t)) : null
  const winX2 = visLast >= 0 ? stripX(Date.parse(events[visLast]!.t)) : null

  return (
    <div className="timeline-unit">
      <div
        ref={wrapRef}
        className="scrubber"
        role="slider"
        tabIndex={0}
        aria-label="Timeline scrubber"
        aria-valuemin={0}
        aria-valuemax={Math.max(0, events.length - 1)}
        aria-valuenow={activeIndex}
        aria-valuetext={active ? `${typeLabel(active.type)} at ${formatTime(active.t)}` : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      >
        <div className="rail-viewport">
          <svg
            width={rail.width}
            height={RAIL_H}
            className={panSmooth ? 'dot-rail pan-smooth' : 'dot-rail'}
            style={{ transform: `translateX(${-pan}px)` }}
            aria-hidden="true"
          >
            {events.map((e, i) => {
              const isActive = i === activeIndex
              return (
                <g key={e.id}>
                  {isActive && (
                    <circle
                      className="rail-ring"
                      cx={rail.xs[i]}
                      cy={RAIL_H / 2}
                      r={RING_R}
                      fill="none"
                      stroke={typeColor(e.type)}
                      strokeOpacity={0.55}
                      strokeWidth={1.5}
                    />
                  )}
                  <circle
                    className={isActive ? 'rail-dot is-active' : 'rail-dot'}
                    cx={rail.xs[i]}
                    cy={RAIL_H / 2}
                    r={isActive ? DOT_R_ACTIVE : DOT_R}
                    fill={typeColor(e.type)}
                    opacity={isActive ? 1 : 0.85}
                  >
                    <title>{`${typeLabel(e.type)} · ${formatTime(e.t)}`}</title>
                  </circle>
                </g>
              )
            })}
          </svg>
        </div>
        <svg width={width} height={STRIP_H} className="context-strip" aria-hidden="true">
          {/* translucent stay bands (true time, as before) */}
          {stays.map((s, i) => {
            const x1 = stripX(Date.parse(s.start))
            const x2 = stripX(Date.parse(s.end))
            return (
              <rect
                key={i}
                x={x1}
                y={BAND_TOP}
                width={Math.max(2, x2 - x1)}
                height={BAND_H}
                rx={2}
                fill={STAY_COLOR}
                opacity={0.14}
              />
            )
          })}
          {/* route density micro-ticks (route points carry no timestamps in
              data.json, so they spread uniformly across the trip span) */}
          {Array.from({ length: microCount }, (_, i) => {
            const x = stripX(t0) + (i / Math.max(1, microCount - 1)) * (stripX(t1) - stripX(t0))
            return (
              <line
                key={i}
                x1={x}
                x2={x}
                y1={BAND_TOP + BAND_H / 2 - 3}
                y2={BAND_TOP + BAND_H / 2 + 3}
                stroke="currentColor"
                strokeOpacity={0.1}
              />
            )
          })}
          {/* where the visible dots sit in true time */}
          {winX1 !== null && winX2 !== null && (
            <rect
              className="strip-window"
              x={Math.min(winX1, winX2) - 2}
              y={BAND_TOP - 1}
              width={Math.max(4, Math.abs(winX2 - winX1) + 4)}
              height={BAND_H + 2}
              rx={3}
              fill="none"
              stroke="currentColor"
              strokeOpacity={0.35}
            />
          )}
          {/* the active event's true-time position */}
          {active && (
            <line
              className="strip-cursor"
              x1={stripX(Date.parse(active.t))}
              x2={stripX(Date.parse(active.t))}
              y1={0}
              y2={BAND_TOP + BAND_H + 2}
              stroke="#ECE7DE"
              strokeOpacity={0.7}
            />
          )}
          {/* edge time labels */}
          <text x={stripX(t0)} y={STRIP_H - 2} className="scrubber-label" textAnchor="start">
            {formatTime(new Date(t0).toISOString())}
          </text>
          <text x={stripX(t1)} y={STRIP_H - 2} className="scrubber-label" textAnchor="end">
            {formatTime(new Date(t1).toISOString())}
          </text>
        </svg>
      </div>
      <div className="scrubber-steps">
        <button
          type="button"
          className="step-btn"
          aria-label="Previous event"
          disabled={activeIndex <= 0}
          onClick={() => step(-1)}
        >
          <span aria-hidden="true">‹</span> Prev
        </button>
        <span className="step-count" data-testid="step-count">
          {events.length === 0 ? '0 / 0' : `${activeIndex + 1} / ${events.length}`}
        </span>
        <button
          type="button"
          className="step-btn"
          aria-label="Next event"
          disabled={activeIndex >= events.length - 1}
          onClick={() => step(1)}
        >
          Next <span aria-hidden="true">›</span>
        </button>
      </div>
      <div className="lcd-row">
        <div className="lcd" data-testid="lcd-absolute">
          <span className="lcd-label">captured</span>
          <span className="lcd-digits">{active ? formatClock(active.t) : '--:--:--'}</span>
        </div>
        <div className="lcd lcd-elapsed" data-testid="lcd-elapsed">
          <span className="lcd-label">elapsed</span>
          <span className="lcd-digits">
            {active ? formatElapsed(Date.parse(active.t) - t0) : 'T+--:--:--'}
          </span>
        </div>
      </div>
    </div>
  )
}
