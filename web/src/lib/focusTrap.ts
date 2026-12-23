/**
 * Keyboard focus containment for a modal dialog: which elements Tab stops on,
 * and where each Tab press moves focus so that it stays inside. And what has
 * the focus, for a page that takes a focused control away.
 */

const CANDIDATES = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex]'

/**
 * The elements inside `root` that Tab stops on, in document order: links, form
 * controls, the `<summary>` that opens a `<details>`, and anything with a
 * `tabindex` of 0 or more. Disabled controls and anything under `hidden` or
 * `inert` are left out.
 */
export function tabbableIn(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CANDIDATES)).filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.closest('[hidden], [inert]') === null,
  )
}

/**
 * Where a Tab press moves focus inside a dialog: the next stop, or the
 * previous one for Shift+Tab, wrapping at the ends. The dialog moves focus
 * itself on every press, because Safari's own Tab skips buttons and links
 * unless the system's keyboard navigation setting is on.
 *
 * @param stops    the dialog's tab stops in document order (`tabbableIn`)
 * @param active   the focused element; from outside the stops, Tab goes to
 *                 the first stop and Shift+Tab to the last
 * @param backward true for Shift+Tab
 * @param dialog   the dialog element, which takes focus when there are no stops
 */
export function tabTrapTarget<T>(
  stops: readonly T[],
  active: unknown,
  backward: boolean,
  dialog: T,
): T {
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (first === undefined || last === undefined) return dialog
  const at = stops.indexOf(active as T)
  if (at === -1) return backward ? last : first
  return stops[at + (backward ? -1 : 1)] ?? (backward ? last : first)
}

/** No control has the focus. Browsers leave it on <body> when the control that had it goes. */
export const nothingHasFocus = (): boolean =>
  document.activeElement === null || document.activeElement === document.body

/** What has the focus, as `focusHolder` tells it. */
export type FocusHolder = 'part' | 'dialog' | null

/**
 * What has the focus just before an update takes `part` off the page: a
 * control in it, a dialog over the page, or neither. Where the focus goes
 * after the update depends on it, and so does whether the page scrolls there.
 */
export function focusHolder(part: Element | null | undefined): FocusHolder {
  const active = document.activeElement
  if (active?.closest('[aria-modal="true"]')) return 'dialog'
  return active && part?.contains(active) ? 'part' : null
}
