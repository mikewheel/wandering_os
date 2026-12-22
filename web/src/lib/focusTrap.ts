/**
 * Keyboard focus containment for a modal dialog: which elements Tab stops on,
 * and where Tab has to land at the edges so that focus stays inside.
 */

const CANDIDATES = 'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]'

/**
 * The elements inside `root` that Tab stops on, in document order: links, form
 * controls and anything with a `tabindex` of 0 or more. Disabled controls and
 * anything under `hidden` or `inert` are left out.
 */
export function tabbableIn(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CANDIDATES)).filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.closest('[hidden], [inert]') === null,
  )
}

/**
 * Where a Tab press has to move focus to keep it inside a dialog, or `null`
 * when the browser's own move already stays inside.
 *
 * @param stops    the dialog's tab stops in document order (`tabbableIn`)
 * @param active   the focused element
 * @param backward true for Shift+Tab
 * @param dialog   the dialog element, which takes focus when there are no stops
 */
export function tabTrapTarget<T>(
  stops: readonly T[],
  active: unknown,
  backward: boolean,
  dialog: T,
): T | null {
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (first === undefined || last === undefined) return dialog
  const at = stops.indexOf(active as T)
  if (at === -1) return backward ? last : first
  if (backward) return at === 0 ? last : null
  return at === stops.length - 1 ? first : null
}
