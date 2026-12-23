import type { MLMap } from './maplibre'

/** How long the hint waits for a second finger, in ms. Two fingers seldom land at the same moment. */
export const SECOND_FINGER_MS = 200
/** How long after the finger's last move the hint begins to fade, in ms, as MapLibre has it. */
export const SHOW_MS = 100
/** How far a finger moves before it drags, in px. Safari on an iPhone scrolls from there on, and takes less for a tap. */
const DRAG_PX = 10

/**
 * Times the hint "Use two fingers to move the map", which MapLibre lays over
 * a map with cooperative gestures at the first move of one finger, for two
 * seconds. Here it waits until a second finger has had time to land, stays
 * away from a tap, and goes when a second finger lands or a tap picks a
 * point. MapLibre's hint for the mouse wheel stays as it is.
 *
 * `styles.css` draws the state in `data-hint` of `container`, the map's
 * element, over the class that MapLibre sets for the hint:
 *
 * - `wait`: a second finger may still land, or the one finger has not dragged
 *   the map. The hint does not appear, and one from the touch before goes on
 *   fading.
 * - `on`: one finger drags the map. MapLibre's class cannot show this, as a
 *   timer of each move takes it away 100 ms later, also while more moves come.
 * - `off`: the gesture was right, so the hint goes at once.
 *
 * @returns stops the clock, for when the map goes
 */
export function timeTouchHint(map: MLMap, container: HTMLElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let from = { x: 0, y: 0 }
  // Whether a second finger has had its time to land, and whether the one finger has dragged the map.
  let waited = false
  let dragged = false

  const show = () => {
    clearTimeout(timer)
    container.dataset.hint = 'on'
    timer = setTimeout(clear, SHOW_MS)
  }
  const clear = () => {
    clearTimeout(timer)
    delete container.dataset.hint
  }
  const off = () => {
    clearTimeout(timer)
    container.dataset.hint = 'off'
  }

  map.on('touchstart', ({ originalEvent: { targetTouches } }) => {
    if (targetTouches.length > 1) {
      off()
      return
    }
    clearTimeout(timer)
    // A copy: Safari on an iPhone updates the touch itself as the finger moves.
    from = { x: targetTouches[0]!.clientX, y: targetTouches[0]!.clientY }
    waited = false
    dragged = false
    container.dataset.hint = 'wait'
    timer = setTimeout(() => {
      waited = true
      // A quick swipe is over by then, and gets the hint too.
      if (dragged) show()
    }, SECOND_FINGER_MS)
  })
  map.on('cooperativegestureprevented', ({ gestureType, originalEvent }) => {
    if (gestureType === 'wheel_zoom') {
      clear()
      return
    }
    const { clientX, clientY } = (originalEvent as TouchEvent).targetTouches[0]!
    dragged ||= Math.hypot(clientX - from.x, clientY - from.y) >= DRAG_PX
    if (waited && dragged && container.dataset.hint !== 'off') show()
  })
  map.on('click', off)
  return () => clearTimeout(timer)
}
