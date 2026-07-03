import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { STAY_COLOR, typeColor, typeLabel } from '../lib/colors'
import { formatTime } from '../lib/format'
import type { Ev, Stay } from '../types'

const H = 64
const PAD = 16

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
 * The SVG timeline scrubber (PRD §9.5): x = time, one colored tick per content
 * event, faint micro-ticks for the route track, translucent stay bands, a
 * draggable cursor. Keyboard-complete via role="slider".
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

  const span = Math.max(1, t1 - t0)
  const xOf = useMemo(() => {
    const inner = width - 2 * PAD
    return (ms: number) => PAD + ((ms - t0) / span) * inner
  }, [width, t0, span])

  const xs = useMemo(() => events.map((e) => xOf(Date.parse(e.t))), [events, xOf])

  const nearestIndex = (px: number): number => {
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < xs.length; i++) {
      const d = Math.abs(xs[i]! - px)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    return best
  }

  const dragging = useRef(false)
  const selectAt = (clientX: number) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect) return
    onSelect(nearestIndex(clientX - rect.left))
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    dragging.current = true
    e.currentTarget.setPointerCapture(e.pointerId)
    selectAt(e.clientX)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragging.current) selectAt(e.clientX)
  }
  const onPointerUp = () => {
    dragging.current = false
  }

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
  const cursorX = xs[activeIndex] ?? PAD

  return (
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
      onKeyDown={onKeyDown}
    >
      <svg width={width} height={H} className="scrubber-svg" aria-hidden="true">
        {/* stay bands */}
        {stays.map((s, i) => {
          const x1 = xOf(Date.parse(s.start))
          const x2 = xOf(Date.parse(s.end))
          return (
            <rect
              key={i}
              x={x1}
              y={10}
              width={Math.max(2, x2 - x1)}
              height={H - 20}
              rx={3}
              fill={STAY_COLOR}
              opacity={0.14}
            />
          )
        })}
        {/* route density micro-ticks (route points carry no timestamps in
            data.json, so they spread uniformly across the trip span) */}
        {Array.from({ length: microCount }, (_, i) => {
          const x = PAD + (i / Math.max(1, microCount - 1)) * (width - 2 * PAD)
          return <line key={i} x1={x} x2={x} y1={H / 2 - 4} y2={H / 2 + 4} stroke="currentColor" strokeOpacity={0.1} />
        })}
        {/* baseline */}
        <line x1={PAD} x2={width - PAD} y1={H / 2} y2={H / 2} stroke="currentColor" strokeOpacity={0.22} />
        {/* event ticks */}
        {events.map((e, i) => (
          <line
            key={e.id}
            x1={xs[i]}
            x2={xs[i]}
            y1={i === activeIndex ? 14 : 20}
            y2={i === activeIndex ? H - 14 : H - 20}
            stroke={typeColor(e.type)}
            strokeWidth={i === activeIndex ? 3 : 2}
            strokeLinecap="round"
            opacity={i === activeIndex ? 1 : 0.85}
          >
            <title>{`${typeLabel(e.type)} · ${formatTime(e.t)}`}</title>
          </line>
        ))}
        {/* cursor */}
        <line x1={cursorX} x2={cursorX} y1={6} y2={H - 6} stroke="#ECE7DE" strokeOpacity={0.55} strokeWidth={1} />
        <path
          d={`M ${cursorX - 4} 2 L ${cursorX + 4} 2 L ${cursorX} 9 Z`}
          fill="#ECE7DE"
          opacity={0.9}
        />
        {/* edge time labels */}
        <text x={PAD} y={H - 2} className="scrubber-label" textAnchor="start">
          {formatTime(new Date(t0).toISOString())}
        </text>
        <text x={width - PAD} y={H - 2} className="scrubber-label" textAnchor="end">
          {formatTime(new Date(t1).toISOString())}
        </text>
      </svg>
    </div>
  )
}
