import { describe, expect, it } from 'vitest'
import type { Ev } from '../types'
import { appendedCount, mappedActiveIndex } from './liveFeed'

const ev = (id: string): Ev => ({
  id,
  type: 'note',
  t: '2026-07-02T18:00:00.000Z',
  text: null,
  coords: null,
  asset: null,
  replyTo: null,
})

const abc = ['a', 'b', 'c'].map(ev)

describe('mappedActiveIndex', () => {
  it('finds the active event in the replaced list', () => {
    expect(mappedActiveIndex(abc, ['a', 'x', 'b', 'c'].map(ev), 1)).toBe(2)
  })

  it('returns null when the event vanished', () => {
    expect(mappedActiveIndex(abc, ['a', 'c'].map(ev), 1)).toBeNull()
  })

  it('returns null for an empty old list', () => {
    expect(mappedActiveIndex([], abc, 0)).toBeNull()
  })
})

describe('appendedCount', () => {
  it('counts unseen events regardless of position', () => {
    expect(appendedCount(abc, ['a', 'x', 'b', 'c', 'd'].map(ev))).toBe(2)
  })

  it('is zero when nothing changed', () => {
    expect(appendedCount(abc, abc)).toBe(0)
  })
})
