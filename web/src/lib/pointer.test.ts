import { afterEach, describe, expect, it, vi } from 'vitest'
import { isMousePointer, prefersDirectTap } from './pointer'

describe('isMousePointer', () => {
  it('is true only for a genuine mouse pointer', () => {
    expect(isMousePointer('mouse')).toBe(true)
  })

  it('is false for touch and pen (no hover — a tap should act, not preview)', () => {
    expect(isMousePointer('touch')).toBe(false)
    expect(isMousePointer('pen')).toBe(false)
  })

  it('is false for an empty/unknown pointerType (iOS Safari sometimes reports "")', () => {
    expect(isMousePointer('')).toBe(false)
    expect(isMousePointer('gamepad')).toBe(false)
  })
})

describe('prefersDirectTap', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is true on a coarse pointer (device cannot hover)', () => {
    expect(prefersDirectTap((q) => ({ matches: q === '(hover: none)' }))).toBe(true)
  })

  it('is false when the device can hover (has a mouse)', () => {
    expect(prefersDirectTap(() => ({ matches: false }))).toBe(false)
  })

  it('is false when the browser has no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(prefersDirectTap()).toBe(false)
  })
})
