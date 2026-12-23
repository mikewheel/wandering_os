/**
 * Pointer-type gating for the atlas nav (PRD §9.7). Touch has no hover state,
 * so hover-driven previews must not fire on a tap: on iOS Safari a tap that
 * reveals hover content (the floating trip card) is consumed as the "hover"
 * and the underlying <a> never navigates until a *second* tap — which reads as
 * "clicking a trip does nothing." Gate the preview to genuine mouse pointers;
 * touch/pen taps act (navigate) instead of previewing.
 */
export const isMousePointer = (pointerType: string): boolean => pointerType === 'mouse'

/**
 * A coarse pointer (touch) has no hover affordance to preview a route before
 * opening it, so tapping a route on the map should open the trip directly
 * rather than only surfacing the mouse-oriented trip card. Where the browser
 * has no `matchMedia` the answer is false, as for a device that can hover.
 * `matchMedia` is injectable for unit tests.
 */
export const prefersDirectTap = (
  matchMedia: ((query: string) => { matches: boolean }) | undefined =
    typeof window !== 'undefined' ? window.matchMedia?.bind(window) : undefined,
): boolean => Boolean(matchMedia?.('(hover: none)').matches)
