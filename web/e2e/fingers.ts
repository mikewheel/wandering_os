import type { Page } from '@playwright/test'

export type Finger = { x: number; y: number }

/**
 * Puts the fingers down and moves each in a straight line, through the Chrome
 * DevTools Protocol. Playwright's own touchscreen only taps.
 */
export async function moveFingers(page: Page, from: Finger[], to: Finger[]): Promise<void> {
  const devtools = await page.context().newCDPSession(page)
  const steps = 12
  const at = (step: number) =>
    from.map(({ x, y }, id) => ({
      id,
      x: x + ((to[id]!.x - x) * step) / steps,
      y: y + ((to[id]!.y - y) * step) / steps,
    }))
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
  for (let step = 1; step <= steps; step += 1) {
    await devtools.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(step) })
  }
  await devtools.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await devtools.detach()
}
