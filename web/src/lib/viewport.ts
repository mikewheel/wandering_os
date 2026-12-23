/**
 * The height at the end of the visible page that something covers. The app's
 * tab bar floats over the end of its web view. Of the heights WebKit gives the
 * page, only the root's clientHeight leaves it out.
 */
export function coveredHeight(): number {
  const viewport = window.visualViewport
  if (!viewport) return 0
  return Math.max(0, viewport.height - document.documentElement.clientHeight / viewport.scale)
}

/** Scrolls the page until each element is in view and nothing covers it. The page stays where it is when they all are. */
export function scrollIntoSight(elements: readonly (Element | null)[]): void {
  const { style } = document.documentElement
  style.setProperty('scroll-padding-bottom', `${coveredHeight()}px`)
  for (const element of elements) element?.scrollIntoView({ block: 'nearest' })
  style.removeProperty('scroll-padding-bottom')
}
