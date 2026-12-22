import { describe, expect, it } from 'vitest'
import { brushReducer, initialBrush, type BrushAction, type BrushState } from './brushLink'

const mulberry32 = (seed: number) => {
  let a = seed | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('initialBrush', () => {
  it('archived trips open on the first event', () => {
    expect(initialBrush(10, false, null)).toEqual({ activeIndex: 0, count: 10, live: false, following: false })
  })

  it('live trips open following the head', () => {
    expect(initialBrush(10, true, null)).toEqual({ activeIndex: 9, count: 10, live: true, following: true })
  })

  it('a deep link wins over both defaults, clamped', () => {
    expect(initialBrush(10, true, 4).activeIndex).toBe(4)
    expect(initialBrush(10, true, 4).following).toBe(false)
    expect(initialBrush(10, false, 99).activeIndex).toBe(9)
  })

  it('a deep link to the live head still follows', () => {
    expect(initialBrush(10, true, 9).following).toBe(true)
  })
})

describe('brushReducer nav', () => {
  const live: BrushState = { activeIndex: 9, count: 10, live: true, following: true }

  it('clamps out-of-range indices', () => {
    expect(brushReducer(live, { kind: 'nav', index: -3, source: 'card' }).activeIndex).toBe(0)
    expect(brushReducer(live, { kind: 'nav', index: 42, source: 'scrubber' }).activeIndex).toBe(9)
  })

  it('navigating back detaches live-follow (time-traveling)', () => {
    const s = brushReducer(live, { kind: 'nav', index: 5, source: 'scrubber' })
    expect(s).toMatchObject({ activeIndex: 5, following: false })
  })

  it('navigating onto the head reattaches', () => {
    const detached = brushReducer(live, { kind: 'nav', index: 5, source: 'card' })
    const s = brushReducer(detached, { kind: 'nav', index: 9, source: 'card' })
    expect(s.following).toBe(true)
  })

  it('never follows on archived trips', () => {
    const archived: BrushState = { activeIndex: 0, count: 10, live: false, following: false }
    const s = brushReducer(archived, { kind: 'nav', index: 9, source: 'marker' })
    expect(s.following).toBe(false)
  })

  it('returns the same state object when nothing changes', () => {
    const s = brushReducer(live, { kind: 'nav', index: 9, source: 'hash' })
    expect(s).toBe(live)
  })
})

describe('brushReducer sync (live poll)', () => {
  it('while following, appended events advance the active card to the new head', () => {
    const s: BrushState = { activeIndex: 9, count: 10, live: true, following: true }
    expect(brushReducer(s, { kind: 'sync', count: 13, mappedIndex: 9, live: true })).toEqual({
      activeIndex: 12,
      count: 13,
      live: true,
      following: true,
    })
  })

  it('while detached, the active card stays pinned to the same event id', () => {
    const s: BrushState = { activeIndex: 4, count: 10, live: true, following: false }
    // an owner-mode splice landed before it: the event moved from 4 to 5
    expect(brushReducer(s, { kind: 'sync', count: 12, mappedIndex: 5, live: true })).toMatchObject({
      activeIndex: 5,
      following: false,
    })
  })

  it('trip_end flips live off and stops following', () => {
    const s: BrushState = { activeIndex: 9, count: 10, live: true, following: true }
    const out = brushReducer(s, { kind: 'sync', count: 11, mappedIndex: 9, live: false })
    expect(out).toMatchObject({ live: false, following: false })
    expect(out.activeIndex).toBe(9)
  })

  it('a vanished active event falls back to its old index, clamped', () => {
    const s: BrushState = { activeIndex: 9, count: 10, live: true, following: false }
    expect(brushReducer(s, { kind: 'sync', count: 8, mappedIndex: null, live: true }).activeIndex).toBe(7)
  })
})

describe('brushReducer jumpToLive', () => {
  it('reattaches to the head', () => {
    const s: BrushState = { activeIndex: 2, count: 10, live: true, following: false }
    expect(brushReducer(s, { kind: 'jumpToLive' })).toMatchObject({ activeIndex: 9, following: true })
  })

  it('on an archived trip it goes to the end but does not follow', () => {
    const s: BrushState = { activeIndex: 2, count: 10, live: false, following: false }
    expect(brushReducer(s, { kind: 'jumpToLive' })).toMatchObject({ activeIndex: 9, following: false })
  })
})

describe('brushReducer hold (a player started on the active card)', () => {
  const following: BrushState = { activeIndex: 9, count: 10, live: true, following: true }

  it('stops following and keeps the card', () => {
    expect(brushReducer(following, { kind: 'hold' })).toEqual({
      activeIndex: 9,
      count: 10,
      live: true,
      following: false,
    })
  })

  it('keeps the card when a later poll appends events', () => {
    const held = brushReducer(following, { kind: 'hold' })
    expect(brushReducer(held, { kind: 'sync', count: 12, mappedIndex: 9, live: true })).toMatchObject({
      activeIndex: 9,
      count: 12,
      following: false,
    })
  })

  it('"Jump to live" resumes following', () => {
    const held = brushReducer(following, { kind: 'hold' })
    const polled = brushReducer(held, { kind: 'sync', count: 12, mappedIndex: 9, live: true })
    expect(brushReducer(polled, { kind: 'jumpToLive' })).toMatchObject({ activeIndex: 11, following: true })
  })

  it('keeps holding when a nav lands on the card that is playing', () => {
    const held = brushReducer(following, { kind: 'hold' })
    // the card's own marker or timeline dot, End, and → or a swipe on the last card
    for (const index of [9, 10]) {
      for (const source of ['card', 'marker', 'scrubber', 'hash'] as const) {
        expect(brushReducer(held, { kind: 'nav', index, source }), `${source} → ${index}`).toBe(held)
      }
    }
    const clicked = brushReducer(held, { kind: 'nav', index: 9, source: 'marker' })
    expect(brushReducer(clicked, { kind: 'sync', count: 12, mappedIndex: 9, live: true })).toMatchObject({
      activeIndex: 9,
      count: 12,
      following: false,
    })
  })

  it('moving to another card and back onto the head follows again', () => {
    const held = brushReducer(following, { kind: 'hold' })
    const back = brushReducer(held, { kind: 'nav', index: 8, source: 'card' })
    expect(brushReducer(back, { kind: 'nav', index: 9, source: 'card' })).toMatchObject({
      activeIndex: 9,
      following: true,
    })
  })

  it('returns the same state object when the viewer was not following', () => {
    const detached: BrushState = { activeIndex: 4, count: 10, live: true, following: false }
    const archived: BrushState = { activeIndex: 4, count: 10, live: false, following: false }
    expect(brushReducer(detached, { kind: 'hold' })).toBe(detached)
    expect(brushReducer(archived, { kind: 'hold' })).toBe(archived)
  })
})

describe('brush-link invariant — 100+ random actions, zero drift', () => {
  // A minimal independent model of what §9.5 promises. If reducer and model
  // ever disagree, some writer drifted from the single source of truth.
  interface Model {
    idx: number
    count: number
    live: boolean
    following: boolean
  }

  const applyModel = (m: Model, a: BrushAction): Model => {
    const clamp = (i: number, c: number) => Math.max(0, Math.min(c - 1, i))
    switch (a.kind) {
      case 'nav': {
        const idx = clamp(a.index, m.count)
        // a nav onto the card already shown changes nothing, so a hold stays
        if (idx === m.idx) return m
        return { ...m, idx, following: m.live && idx === m.count - 1 }
      }
      case 'sync': {
        const following = m.following && a.live
        return {
          idx: following ? a.count - 1 : clamp(a.mappedIndex ?? m.idx, a.count),
          count: a.count,
          live: a.live,
          following,
        }
      }
      case 'jumpToLive':
        return { ...m, idx: m.count - 1, following: m.live }
      case 'hold':
        return { ...m, following: false }
    }
  }

  for (const live of [true, false]) {
    it(`converges across all writers (live=${live})`, () => {
      const rng = mulberry32(live ? 0xb005 : 0x50da)
      let state = initialBrush(12, live, null)
      let model: Model = { idx: state.activeIndex, count: 12, live, following: state.following }
      const sources = ['card', 'marker', 'scrubber', 'hash'] as const

      for (let step = 0; step < 150; step++) {
        const roll = rng()
        let action: BrushAction
        if (roll < 0.7) {
          // one of the four manual writers, random target (occasionally out of range)
          const source = sources[Math.floor(rng() * sources.length)]!
          const index = Math.floor(rng() * (state.count + 4)) - 2
          action = { kind: 'nav', index, source }
        } else if (roll < 0.85 && live) {
          // the fifth writer: live-follow via poll sync (append 0–3 events)
          const count = state.count + Math.floor(rng() * 4)
          action = { kind: 'sync', count, mappedIndex: state.activeIndex, live: true }
        } else if (roll < 0.92) {
          // a voice note or video started playing on the active card
          action = { kind: 'hold' }
        } else {
          action = { kind: 'jumpToLive' }
        }

        state = brushReducer(state, action)
        model = applyModel(model, action)

        // no drift: reducer ≡ model, and hard invariants always hold
        expect(state.activeIndex).toBe(model.idx)
        expect(state.count).toBe(model.count)
        expect(state.following).toBe(model.following)
        expect(state.activeIndex).toBeGreaterThanOrEqual(0)
        expect(state.activeIndex).toBeLessThan(state.count)
        if (!state.live) expect(state.following).toBe(false)
        if (state.following) expect(state.activeIndex).toBe(state.count - 1)
      }
    })
  }
})
