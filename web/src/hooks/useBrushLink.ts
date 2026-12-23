import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import {
  brushReducer,
  initialBrush,
  type BrushState,
  type NavSource,
} from '../lib/brushLink'
import type { MapPort } from '../lib/mapPort'
import type { Ev } from '../types'

const HASH_RE = /^#e=(.+)$/

/** `#e=<eventId>` deep links (PRD §9.5). */
export function indexOfHash(events: readonly Ev[], hash: string): number | null {
  const m = HASH_RE.exec(hash)
  if (!m) return null
  const id = decodeURIComponent(m[1]!)
  const idx = events.findIndex((e) => e.id === id)
  return idx === -1 ? null : idx
}

export interface BrushLink {
  state: BrushState
  /** Writers: card nav, marker clicks, scrubber — all funnel through here. */
  nav: (index: number, source: NavSource) => void
  jumpToLive: () => void
  /** A voice note or video on the active card started playing, or an owner dialog opened from it: stop following, keep the card. */
  hold: () => void
  /** A fetch or an owner change replaced the event list; the arguments are the `sync` action's. */
  sync: (count: number, mappedIndex: number | null, live: boolean) => void
}

/**
 * Wires the pure brush-link reducer to the world: keyboard + hashchange
 * writers in, and the effects out — URL hash (`history.replaceState`), camera
 * `easeTo` (zoom preserved, only when the marker left the viewport), and
 * adjacent-image preload. The map stays behind `MapPort`, so tests run
 * without WebGL.
 */
export function useBrushLink(
  events: readonly Ev[],
  live: boolean,
  mapPort: RefObject<MapPort | null>,
): BrushLink {
  const [state, dispatch] = useReducer(brushReducer, null, () =>
    initialBrush(events.length, live, indexOfHash(events, window.location.hash)),
  )
  const eventsRef = useRef(events)
  eventsRef.current = events
  const stateRef = useRef(state)
  stateRef.current = state

  const nav = useCallback(
    (index: number, source: NavSource) => dispatch({ kind: 'nav', index, source }),
    [],
  )
  const jumpToLive = useCallback(() => dispatch({ kind: 'jumpToLive' }), [])
  const hold = useCallback(() => dispatch({ kind: 'hold' }), [])
  const sync = useCallback(
    (count: number, mappedIndex: number | null, isLive: boolean) =>
      dispatch({ kind: 'sync', count, mappedIndex, live: isLive }),
    [],
  )

  // Writer: hashchange deep links.
  useEffect(() => {
    const onHash = () => {
      const idx = indexOfHash(eventsRef.current, window.location.hash)
      if (idx !== null && idx !== stateRef.current.activeIndex) {
        dispatch({ kind: 'nav', index: idx, source: 'hash' })
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // Writer: keyboard card nav (←/→, Home/End) — anywhere except form fields,
  // the scrubber, which is its own writer, and voice note and video players,
  // whose arrow keys seek; and never while a modal dialog is open, wherever
  // focus is. A layout effect, so that the page listens by the time it is
  // drawn: the other effects of a trip page run after that, and the one that
  // builds the map runs first and takes a while.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      if (document.querySelector('[aria-modal="true"]')) return
      const t = e.target
      if (
        t instanceof HTMLElement &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.tagName === 'SELECT' ||
          t.tagName === 'AUDIO' ||
          t.tagName === 'VIDEO' ||
          t.isContentEditable ||
          t.getAttribute('role') === 'slider')
      ) {
        return
      }
      const s = stateRef.current
      const to =
        e.key === 'ArrowLeft'
          ? s.activeIndex - 1
          : e.key === 'ArrowRight'
            ? s.activeIndex + 1
            : e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? s.count - 1
                : null
      if (to === null) return
      e.preventDefault()
      dispatch({ kind: 'nav', index: to, source: 'card' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Effects of activeIndex — applied once per active *event id*, so a live
  // poll that merely replaces the array doesn't re-yank the camera.
  const appliedIdRef = useRef<string | null>(null)
  useEffect(() => {
    const evs = eventsRef.current
    const e = evs[state.activeIndex]
    if (!e || appliedIdRef.current === e.id) return
    appliedIdRef.current = e.id

    history.replaceState(null, '', `#e=${encodeURIComponent(e.id)}`)

    const port = mapPort.current
    if (port && e.coords && !port.contains(e.coords)) port.easeTo(e.coords)

    for (const neighbor of [evs[state.activeIndex - 1], evs[state.activeIndex + 1]]) {
      const src = neighbor?.asset?.src
      if (src && typeof Image !== 'undefined') new Image().src = src
    }
  }, [state.activeIndex, events, mapPort])

  return { state, nav, jumpToLive, hold, sync }
}
