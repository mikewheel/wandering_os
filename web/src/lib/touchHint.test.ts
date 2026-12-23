import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MLMap } from './maplibre'
import { SECOND_FINGER_MS, SHOW_MS, timeTouchHint } from './touchHint'

/** The events of MapLibre's map that time the hint. */
function fakeMap() {
  const handlers = new Map<string, (event: unknown) => void>()
  // One object for the finger's whole life, which Safari on an iPhone updates as the finger moves.
  const finger = { clientX: 0, clientY: 0 }
  return {
    map: { on: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler) } as unknown as MLMap,
    /** A finger lands on the map, which then has this many on it. */
    land: (fingers: number) => {
      const others = Array.from({ length: fingers - 1 }, () => ({ clientX: 80, clientY: 0 }))
      handlers.get('touchstart')!({ originalEvent: { targetTouches: [finger, ...others] } })
    },
    /** One finger moves for `ms`, by `px` every 16 ms, and MapLibre blocks each move. */
    drag: (ms: number, px = 4) => {
      for (let t = 0; t < ms; t += 16) {
        finger.clientY += px
        handlers.get('cooperativegestureprevented')!({ gestureType: 'touch_pan', originalEvent: { targetTouches: [finger] } })
        vi.advanceTimersByTime(16)
      }
    },
    wheel: () => handlers.get('cooperativegestureprevented')!({ gestureType: 'wheel_zoom', originalEvent: {} }),
    click: () => handlers.get('click')!({}),
  }
}

describe('timeTouchHint', () => {
  let container: HTMLElement
  let fake: ReturnType<typeof fakeMap>
  let stop: () => void
  const state = () => container.dataset.hint

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    fake = fakeMap()
    stop = timeTouchHint(fake.map, container)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows the hint while one finger drags the map, once a second one has had time to land', () => {
    fake.land(1)
    fake.drag(SECOND_FINGER_MS - 16)
    expect(state()).toBe('wait')
    fake.drag(16)
    expect(state()).toBe('on')
    fake.drag(1000)
    expect(state()).toBe('on')
    vi.advanceTimersByTime(SHOW_MS)
    expect(state()).toBeUndefined()
  })

  it('shows it after a swipe that was over sooner', () => {
    fake.land(1)
    fake.drag(80)
    vi.advanceTimersByTime(SECOND_FINGER_MS - 80)
    expect(state()).toBe('on')
    vi.advanceTimersByTime(SHOW_MS)
    expect(state()).toBeUndefined()
  })

  it('shows it for a finger that has rested on the map, as soon as it drags', () => {
    fake.land(1)
    vi.advanceTimersByTime(SECOND_FINGER_MS)
    expect(state()).toBe('wait')
    fake.drag(32)
    expect(state()).toBe('wait')
    fake.drag(16)
    expect(state()).toBe('on')
  })

  it('keeps it away when a second finger lands in time, also once one of the two has lifted', () => {
    fake.land(1)
    fake.drag(SECOND_FINGER_MS - 16)
    fake.land(2)
    expect(state()).toBe('off')
    fake.drag(1000)
    expect(state()).toBe('off')
  })

  it('takes it away when the second finger lands late', () => {
    fake.land(1)
    fake.drag(SECOND_FINGER_MS + 300)
    expect(state()).toBe('on')
    fake.land(2)
    expect(state()).toBe('off')
    vi.advanceTimersByTime(5000)
    expect(state()).toBe('off')
  })

  it('keeps it away for a tap or a press, whose finger may move a little and stay for long', () => {
    fake.land(1)
    fake.drag(400, 0.2)
    expect(state()).toBe('wait')
    vi.advanceTimersByTime(5000)
    expect(state()).toBe('wait')
  })

  it('takes the hint of the touch before away when a tap picks a point', () => {
    fake.land(1)
    fake.drag(300)
    fake.land(1)
    fake.click()
    expect(state()).toBe('off')
    vi.advanceTimersByTime(5000)
    expect(state()).toBe('off')
  })

  it('starts over with the next touch', () => {
    fake.land(1)
    fake.drag(80)
    fake.land(2)
    fake.land(1)
    vi.advanceTimersByTime(SECOND_FINGER_MS)
    expect(state()).toBe('wait')
    fake.drag(16, 9)
    expect(state()).toBe('wait')
  })

  it('leaves the hint for the mouse wheel to MapLibre', () => {
    fake.click()
    expect(state()).toBe('off')
    fake.wheel()
    expect(state()).toBeUndefined()
  })

  it('stops with the map', () => {
    fake.land(1)
    fake.drag(80)
    stop()
    vi.advanceTimersByTime(5000)
    expect(state()).toBe('wait')
  })
})
