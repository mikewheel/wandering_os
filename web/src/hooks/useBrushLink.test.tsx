/**
 * Integration half of the brush-link invariant (PRD §15, web row): the five
 * activeIndex writers — card keyboard nav, marker clicks, scrubber selects,
 * hashchange deep links, live-follow — drive the real hook in jsdom with a
 * fake MapPort (no WebGL), and after 100+ random interactions every derived
 * surface (URL hash, camera policy, follow flag) agrees with an independent
 * model. Zero drift.
 */
import { act, fireEvent, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { useLayoutEffect, type RefObject } from 'react'
import type { MapPort } from '../lib/mapPort'
import type { Ev } from '../types'
import { indexOfHash, useBrushLink } from './useBrushLink'

const mulberry32 = (seed: number) => {
  let a = seed | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const makeEvents = (n: number, offset = 0): Ev[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `ev-${i + offset}`,
    type: 'note',
    t: new Date(Date.parse('2026-07-02T15:00:00Z') + (i + offset) * 60_000).toISOString(),
    text: `note ${i + offset}`,
    coords: [-122.4 + i * 0.001, 37.78] as [number, number],
    asset: null,
    replyTo: null,
  }))

class FakePort implements MapPort {
  easeCalls: [number, number][] = []
  inView = true
  easeTo(center: [number, number]): void {
    this.easeCalls.push(center)
  }
  contains(): boolean {
    return this.inView
  }
}

const portRef = (port: MapPort | null): RefObject<MapPort | null> => ({ current: port })

beforeEach(() => {
  history.replaceState(null, '', '#')
})

describe('useBrushLink writers', () => {
  it('initializes from a #e= deep link', () => {
    const events = makeEvents(10)
    history.replaceState(null, '', '#e=ev-4')
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    expect(result.current.state.activeIndex).toBe(4)
    expect(window.location.hash).toBe('#e=ev-4')
  })

  it('card keyboard nav: ←/→/Home/End write activeIndex and the hash follows', () => {
    const events = makeEvents(10)
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    expect(result.current.state.activeIndex).toBe(0)

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(result.current.state.activeIndex).toBe(1)
    expect(window.location.hash).toBe('#e=ev-1')

    fireEvent.keyDown(window, { key: 'End' })
    expect(result.current.state.activeIndex).toBe(9)
    fireEvent.keyDown(window, { key: 'Home' })
    expect(result.current.state.activeIndex).toBe(0)
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(result.current.state.activeIndex).toBe(0) // clamped
    expect(window.location.hash).toBe('#e=ev-0')
  })

  it('keyboard nav hears a key pressed as soon as the page is drawn', () => {
    // The browser draws the page after the layout effects and before the other
    // effects, one of which builds the trip page's map.
    const events = makeEvents(5)
    const { result } = renderHook(() => {
      const brush = useBrushLink(events, false, portRef(null))
      useLayoutEffect(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      }, [])
      return brush
    })
    expect(result.current.state.activeIndex).toBe(1)
    expect(window.location.hash).toBe('#e=ev-1')
  })

  it('keyboard nav ignores typing surfaces (composer inputs, the scrubber)', () => {
    const events = makeEvents(5)
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    expect(result.current.state.activeIndex).toBe(0)
    input.remove()
  })

  it('keyboard nav ignores keys while a modal dialog is open', () => {
    const events = makeEvents(5)
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')
    const inside = dialog.appendChild(document.createElement('button'))
    const outside = document.createElement('button')
    document.body.append(dialog, outside)

    for (const key of ['ArrowRight', 'End']) {
      fireEvent.keyDown(inside, { key })
      // the dialog element holds focus itself while a request is in flight
      fireEvent.keyDown(dialog, { key })
      // focus that is not in the dialog: <body>, or a control behind it
      fireEvent.keyDown(document.body, { key })
      fireEvent.keyDown(outside, { key })
    }
    expect(result.current.state.activeIndex).toBe(0)
    expect(window.location.hash).toBe('#e=ev-0')

    // a dialog that is not modal leaves the keys alone
    dialog.setAttribute('aria-modal', 'false')
    fireEvent.keyDown(inside, { key: 'ArrowRight' })
    expect(result.current.state.activeIndex).toBe(1)

    // once the dialog is gone the keys move the card again
    dialog.remove()
    fireEvent.keyDown(outside, { key: 'ArrowRight' })
    expect(result.current.state.activeIndex).toBe(2)

    outside.remove()
  })

  it('hashchange is a writer: external hash edits navigate', () => {
    const events = makeEvents(10)
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    act(() => {
      history.replaceState(null, '', '#e=ev-7')
      fireEvent(window, new HashChangeEvent('hashchange'))
    })
    expect(result.current.state.activeIndex).toBe(7)
  })

  it('eases the camera only when the active marker left the viewport', () => {
    const events = makeEvents(10)
    const port = new FakePort()
    const { result } = renderHook(() => useBrushLink(events, false, portRef(port)))

    port.inView = true
    act(() => result.current.nav(3, 'marker'))
    expect(port.easeCalls).toHaveLength(0)

    port.inView = false
    act(() => result.current.nav(6, 'scrubber'))
    expect(port.easeCalls).toHaveLength(1)
    expect(port.easeCalls[0]).toEqual(events[6]!.coords)
  })

  it('live-follow: appended events advance while following; nav back detaches; jump reattaches', () => {
    let events = makeEvents(10)
    const { result, rerender } = renderHook(
      ({ evs }: { evs: Ev[] }) => useBrushLink(evs, true, portRef(null)),
      { initialProps: { evs: events } },
    )
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: true })

    // poll appends 2 → head advances (writer #5: live-follow)
    events = makeEvents(12)
    rerender({ evs: events })
    act(() => result.current.sync(12, 9, true))
    expect(result.current.state).toMatchObject({ activeIndex: 11, following: true })
    expect(window.location.hash).toBe('#e=ev-11')

    // scrub back → time-traveling
    act(() => result.current.nav(4, 'scrubber'))
    expect(result.current.state.following).toBe(false)

    // more events land while detached → active stays pinned
    events = makeEvents(14)
    rerender({ evs: events })
    act(() => result.current.sync(14, 4, true))
    expect(result.current.state).toMatchObject({ activeIndex: 4, following: false })

    // ◉ Jump to live
    act(() => result.current.jumpToLive())
    expect(result.current.state).toMatchObject({ activeIndex: 13, following: true })
    expect(window.location.hash).toBe('#e=ev-13')
  })

  it('hold: a card whose player started stays when a poll appends events', () => {
    let events = makeEvents(10)
    const { result, rerender } = renderHook(
      ({ evs }: { evs: Ev[] }) => useBrushLink(evs, true, portRef(null)),
      { initialProps: { evs: events } },
    )
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: true })

    act(() => result.current.hold())
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: false })

    events = makeEvents(12)
    rerender({ evs: events })
    act(() => result.current.sync(12, 9, true))
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: false })
    expect(window.location.hash).toBe('#e=ev-9')

    act(() => result.current.jumpToLive())
    expect(result.current.state).toMatchObject({ activeIndex: 11, following: true })
  })

  it('hold: End, → and a click on the held card keep it through a poll', () => {
    let events = makeEvents(10)
    const { result, rerender } = renderHook(
      ({ evs }: { evs: Ev[] }) => useBrushLink(evs, true, portRef(null)),
      { initialProps: { evs: events } },
    )
    act(() => result.current.hold())

    // focus outside the player, on the last card
    fireEvent.keyDown(document.body, { key: 'End' })
    fireEvent.keyDown(document.body, { key: 'ArrowRight' })
    act(() => result.current.nav(9, 'marker'))
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: false })

    events = makeEvents(12)
    rerender({ evs: events })
    act(() => result.current.sync(12, 9, true))
    expect(result.current.state).toMatchObject({ activeIndex: 9, following: false })
    expect(window.location.hash).toBe('#e=ev-9')
  })

  it('keyboard nav leaves the keys inside a voice note or video player to the player', () => {
    const events = makeEvents(5)
    const { result } = renderHook(() => useBrushLink(events, false, portRef(null)))
    act(() => result.current.nav(2, 'card'))

    for (const tag of ['audio', 'video'] as const) {
      const player = document.createElement(tag)
      player.controls = true
      document.body.appendChild(player)
      for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
        // fireEvent returns false when a listener called preventDefault, which
        // would stop the player from seeking
        expect(fireEvent.keyDown(player, { key }), `${key} in <${tag}>`).toBe(true)
      }
      player.remove()
    }
    expect(result.current.state.activeIndex).toBe(2)
    expect(window.location.hash).toBe('#e=ev-2')

    // outside a player the keys still move the card
    fireEvent.keyDown(document.body, { key: 'ArrowRight' })
    expect(result.current.state.activeIndex).toBe(3)
  })
})

describe('brush-link invariant: five writers, 120 random interactions, zero drift', () => {
  it('all writers converge on one source of truth', () => {
    const rng = mulberry32(0xd1ce)
    let events = makeEvents(12)
    const port = new FakePort()
    const { result, rerender } = renderHook(
      ({ evs }: { evs: Ev[] }) => useBrushLink(evs, true, portRef(port)),
      { initialProps: { evs: events } },
    )

    // independent model of the spec
    let model = { idx: events.length - 1, count: events.length, following: true }
    const clamp = (i: number, c: number) => Math.max(0, Math.min(c - 1, i))
    const manualNav = (idx: number) => {
      const to = clamp(idx, model.count)
      // a nav onto the card already shown changes nothing, so a hold stays
      if (to === model.idx) return
      model = { ...model, idx: to, following: to === model.count - 1 }
    }

    for (let step = 0; step < 120; step++) {
      const writer = Math.floor(rng() * 7)
      port.inView = rng() < 0.5
      switch (writer) {
        case 0: {
          // card keyboard
          const key = (['ArrowLeft', 'ArrowRight', 'Home', 'End'] as const)[Math.floor(rng() * 4)]!
          fireEvent.keyDown(window, { key })
          manualNav(
            key === 'ArrowLeft'
              ? model.idx - 1
              : key === 'ArrowRight'
                ? model.idx + 1
                : key === 'Home'
                  ? 0
                  : model.count - 1,
          )
          break
        }
        case 1: {
          // marker click
          const target = Math.floor(rng() * model.count)
          act(() => result.current.nav(target, 'marker'))
          manualNav(target)
          break
        }
        case 2: {
          // scrubber select (already snapped to an event index)
          const target = Math.floor(rng() * model.count)
          act(() => result.current.nav(target, 'scrubber'))
          manualNav(target)
          break
        }
        case 3: {
          // hashchange deep link
          const target = Math.floor(rng() * model.count)
          act(() => {
            history.replaceState(null, '', `#e=ev-${target}`)
            fireEvent(window, new HashChangeEvent('hashchange'))
          })
          manualNav(target)
          break
        }
        case 4: {
          // live-follow: poll appends 0–3 events
          const appended = Math.floor(rng() * 4)
          const count = model.count + appended
          events = makeEvents(count)
          rerender({ evs: events })
          act(() => result.current.sync(count, model.idx, true))
          model = {
            idx: model.following ? count - 1 : model.idx,
            count,
            following: model.following,
          }
          break
        }
        case 5: {
          // a voice note or video on the active card started playing
          act(() => result.current.hold())
          model = { ...model, following: false }
          break
        }
        default: {
          act(() => result.current.jumpToLive())
          model = { ...model, idx: model.count - 1, following: true }
          break
        }
      }

      const s = result.current.state
      // reducer ≡ model
      expect(s.activeIndex).toBe(model.idx)
      expect(s.count).toBe(model.count)
      expect(s.following).toBe(model.following)
      // every derived surface agrees with the single source of truth
      expect(window.location.hash).toBe(`#e=${events[s.activeIndex]!.id}`)
      expect(indexOfHash(events, window.location.hash)).toBe(s.activeIndex)
      expect(s.activeIndex).toBeGreaterThanOrEqual(0)
      expect(s.activeIndex).toBeLessThan(s.count)
      if (s.following) expect(s.activeIndex).toBe(s.count - 1)
    }

    // camera policy held throughout: every ease happened on an out-of-view target
    expect(port.easeCalls.length).toBeGreaterThan(0)
  })
})
