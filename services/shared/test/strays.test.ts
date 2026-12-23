import { describe, expect, it } from 'vitest'
import { CANONICAL_TYPES, isPublishedType, PUBLISHED_EVENT_TYPES, strayExcerpt } from '../src/index.js'

describe('what the public sees of an event outside every trip', () => {
  it('a type is private until it is put on the published list', () => {
    expect(CANONICAL_TYPES.filter((type) => !isPublishedType(type))).toEqual([
      'location',
      'location_stream',
      'sensor_snapshot',
      'bluetooth',
      'llm_exchange',
      'stay',
      'event_edit',
      'event_delete',
      'trip_delete',
    ])
    expect(CANONICAL_TYPES.filter(isPublishedType).sort()).toEqual([...PUBLISHED_EVENT_TYPES].sort())
  })

  it.each([undefined, null, '', 'toString', 7])('%j is no published type', (type) => {
    expect(isPublishedType(type)).toBe(false)
  })

  it('shows the first 200 characters of a stray’s text', () => {
    expect(strayExcerpt('Sea lions on K dock.')).toBe('Sea lions on K dock.')
    expect(strayExcerpt('x'.repeat(200))).toBe('x'.repeat(200))
    expect(strayExcerpt(`${'x'.repeat(200)} and the rest`)).toBe('x'.repeat(200))
    expect(strayExcerpt(null)).toBeNull()
  })
})
