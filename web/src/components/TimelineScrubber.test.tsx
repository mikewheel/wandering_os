import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { typeColor } from '../lib/colors'
import { formatClock } from '../lib/timeline'
import type { Ev, EvType, Stay } from '../types'
import { TimelineScrubber } from './TimelineScrubber'

const T0 = Date.parse('2026-07-04T09:00:00.000Z')

function mkEv(i: number, type: EvType): Ev {
  return {
    id: `e${i}`,
    type,
    t: new Date(T0 + i * 600_000).toISOString(), // 10 min apart
    text: null,
    coords: null,
    asset: null,
    replyTo: null,
  }
}

const events: Ev[] = [
  mkEv(0, 'trip_start'),
  mkEv(1, 'photo'),
  mkEv(2, 'note'),
  mkEv(3, 'audio'),
  mkEv(4, 'trip_end'),
]
const stays: Stay[] = [
  { coords: [-122.4, 37.78], start: events[1]!.t, end: events[2]!.t, durationMin: 10 },
]

function renderScrubber(activeIndex = 1, evs: readonly Ev[] = events) {
  const onSelect = vi.fn()
  const t1 = Date.parse(evs[evs.length - 1]!.t)
  const utils = render(
    <TimelineScrubber
      events={evs}
      stays={stays}
      routeCount={50}
      t0={T0}
      t1={t1}
      activeIndex={activeIndex}
      onSelect={onSelect}
    />,
  )
  return { onSelect, ...utils }
}

describe('TimelineScrubber — dot rail', () => {
  it('renders one dot per content event, colored by type', () => {
    const { container } = renderScrubber()
    const dots = container.querySelectorAll('circle.rail-dot')
    expect(dots).toHaveLength(events.length)
    events.forEach((e, i) => {
      expect(dots[i]!.getAttribute('fill')).toBe(typeColor(e.type))
    })
  })

  it('marks the active dot larger, with a ring', () => {
    const { container } = renderScrubber(2)
    const dots = container.querySelectorAll('circle.rail-dot')
    expect(dots[2]!.classList.contains('is-active')).toBe(true)
    const rActive = Number(dots[2]!.getAttribute('r'))
    const rIdle = Number(dots[1]!.getAttribute('r'))
    expect(rActive).toBeGreaterThan(rIdle)
    expect(container.querySelectorAll('circle.rail-ring')).toHaveLength(1)
  })

  it('keeps the slider contract: role, name, aria values', () => {
    renderScrubber(1)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    expect(slider.getAttribute('aria-valuemin')).toBe('0')
    expect(slider.getAttribute('aria-valuemax')).toBe(String(events.length - 1))
    expect(slider.getAttribute('aria-valuenow')).toBe('1')
    expect(slider.getAttribute('aria-valuetext')).toContain('Photo')
  })
})

describe('TimelineScrubber — interaction', () => {
  it('arrow keys, Home, End are its own writer (prevented + clamped)', () => {
    const { onSelect } = renderScrubber(1)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })

    // fireEvent returns false when preventDefault was called.
    expect(fireEvent.keyDown(slider, { key: 'ArrowRight' })).toBe(false)
    expect(onSelect).toHaveBeenLastCalledWith(2)
    expect(fireEvent.keyDown(slider, { key: 'ArrowLeft' })).toBe(false)
    expect(onSelect).toHaveBeenLastCalledWith(0)
    fireEvent.keyDown(slider, { key: 'Home' })
    expect(onSelect).toHaveBeenLastCalledWith(0)
    fireEvent.keyDown(slider, { key: 'End' })
    expect(onSelect).toHaveBeenLastCalledWith(events.length - 1)
    // unrelated keys pass through untouched
    expect(fireEvent.keyDown(slider, { key: 'a' })).toBe(true)
  })

  it('clamps keyboard nav at the rail edges', () => {
    const { onSelect } = renderScrubber(0)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(0)
  })

  it('pointer down snap-selects the nearest dot', () => {
    const { onSelect } = renderScrubber(0)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    // jsdom rect is 0-width at left 0; default layout width is 960, so the
    // five dots sit at x = 16, 248, 480, 712, 944.
    fireEvent.pointerDown(slider, { clientX: 940, pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(4)
    fireEvent.pointerDown(slider, { clientX: 470, pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(2)
  })

  // Uneven trip used by the band tests: three events in two minutes, then one
  // 40 minutes in. The rail spreads them equally (x = 16, 325.3, 634.7, 944)
  // but the strip is true-time, so the same x means different events per band.
  const uneven: Ev[] = [
    mkEv(0, 'trip_start'), // T0
    { ...mkEv(1, 'photo'), t: new Date(T0 + 60_000).toISOString() }, // +1m
    { ...mkEv(2, 'note'), t: new Date(T0 + 120_000).toISOString() }, // +2m
    { ...mkEv(3, 'trip_end'), t: new Date(T0 + 2_400_000).toISOString() }, // +40m
  ]

  it('mouse: context-strip clicks select by true time; rail clicks stay index-space', () => {
    const { onSelect } = renderScrubber(0, uneven)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    // Rail band (y < 36): index-space snap — x=700 is nearest dot 2 (634.7).
    fireEvent.pointerDown(slider, { clientX: 700, clientY: 10, pointerType: 'mouse', pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(2)
    // Strip band (y ≥ 36): time snap — x=700 ≈ T0+29.5min → the +40m event.
    fireEvent.pointerDown(slider, { clientX: 700, clientY: 45, pointerType: 'mouse', pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(3)
  })

  it('touch: always scrubs the index-space rail (the true-time strip is mouse-only)', () => {
    const { onSelect } = renderScrubber(0, uneven)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    // Same strip-band y as the mouse case, but a touch pointer resolves by
    // INDEX (nearest dot 2 at x=700), never the true-time +40m event — no
    // fingertip time-bunching, the mobile "random selection" fix.
    fireEvent.pointerDown(slider, { clientX: 700, clientY: 45, pointerType: 'touch', pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(2)
  })

  it('latches the hit band at pointer-down — a drag across the boundary never flips', () => {
    const { onSelect } = renderScrubber(0, uneven)
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    // Mouse down on the rail band (y=10) → index-space, dot 2.
    fireEvent.pointerDown(slider, { clientX: 700, clientY: 10, pointerType: 'mouse', pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(2)
    // Drag down into the strip band (y=45): the OLD code re-derived the band
    // per move and flipped to true-time (event 3); latched, it stays dot 2.
    fireEvent.pointerMove(slider, { clientX: 700, clientY: 45, pointerType: 'mouse', pointerId: 1 })
    expect(onSelect).toHaveBeenLastCalledWith(2)
  })

  it('prev/next stepper steps exactly one event', () => {
    const { onSelect } = renderScrubber(2)
    fireEvent.click(screen.getByRole('button', { name: 'Next event' }))
    expect(onSelect).toHaveBeenLastCalledWith(3)
    fireEvent.click(screen.getByRole('button', { name: 'Previous event' }))
    expect(onSelect).toHaveBeenLastCalledWith(1)
  })

  it('disables Prev at the first event', () => {
    renderScrubber(0)
    expect((screen.getByRole('button', { name: 'Previous event' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Next event' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables Next at the last event', () => {
    renderScrubber(events.length - 1)
    expect((screen.getByRole('button', { name: 'Next event' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the 1-based position readout', () => {
    renderScrubber(1)
    expect(screen.getByTestId('step-count').textContent).toBe(`2 / ${events.length}`)
  })

  it('wheel pans an overflowing rail (min-gap spacing beats the container)', () => {
    const many = Array.from({ length: 60 }, (_, i) => mkEv(i, 'note'))
    const { container } = renderScrubber(0, many)
    const rail = container.querySelector<SVGSVGElement>('svg.dot-rail')!
    // 60 dots at the 20px minimum gap = 1212px rail inside a 960px viewport.
    expect(Number(rail.getAttribute('width'))).toBeGreaterThan(960)
    expect(rail.style.transform).toBe('translateX(0px)')
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    fireEvent.wheel(slider, { deltaX: 50, deltaY: 0 })
    expect(rail.style.transform).toBe('translateX(-50px)')
  })

  it('a live-poll append never yanks a wheel-panned rail; nav still recenters', () => {
    const many = Array.from({ length: 60 }, (_, i) => mkEv(i, 'note'))
    const onSelect = vi.fn()
    const props = (evs: readonly Ev[], activeIndex: number) => ({
      events: evs,
      stays,
      routeCount: 50,
      t0: T0,
      t1: Date.parse(evs[evs.length - 1]!.t),
      activeIndex,
      onSelect,
    })
    const { container, rerender } = render(<TimelineScrubber {...props(many, 30)} />)
    const rail = container.querySelector<SVGSVGElement>('svg.dot-rail')!
    // First render centers the active dot: xs[30]=616 in a 1212px rail
    // inside 960px → pan 136.
    expect(rail.style.transform).toBe('translateX(-136px)')
    // The user wheel-pans away to inspect other dots.
    const slider = screen.getByRole('slider', { name: 'Timeline scrubber' })
    fireEvent.wheel(slider, { deltaX: 50, deltaY: 0 })
    expect(rail.style.transform).toBe('translateX(-186px)')
    // 30s poll appends event 61 — rail identity changes, activeIndex doesn't.
    // The pan must hold.
    rerender(<TimelineScrubber {...props([...many, mkEv(60, 'note')], 30)} />)
    expect(rail.style.transform).toBe('translateX(-186px)')
    // Genuine nav still recenters: xs[31]=636 in the grown 1232px rail → 156.
    rerender(<TimelineScrubber {...props([...many, mkEv(60, 'note')], 31)} />)
    expect(rail.style.transform).toBe('translateX(-156px)')
  })
})

describe('TimelineScrubber — LCD readouts', () => {
  it('shows the absolute capture time of the active event', () => {
    renderScrubber(1)
    expect(screen.getByTestId('lcd-absolute').textContent).toContain(formatClock(events[1]!.t))
  })

  it('shows elapsed-since-start as T+HH:MM:SS', () => {
    renderScrubber(3) // 30 min after trip start
    expect(screen.getByTestId('lcd-elapsed').textContent).toContain('T+00:30:00')
  })

  it('clamps a pre-start event to T+00:00:00', () => {
    const early: Ev[] = [
      { ...mkEv(0, 'note'), t: new Date(T0 - 60_000).toISOString() },
      ...events.slice(1),
    ]
    renderScrubber(0, early)
    expect(screen.getByTestId('lcd-elapsed').textContent).toContain('T+00:00:00')
  })
})
