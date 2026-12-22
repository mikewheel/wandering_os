import { describe, expect, it } from 'vitest'
import { PUBLISHED_EVENT_TYPES } from '../../../services/publisher/src/schema'
import { TYPE_COLORS, typeColor, typeLabel } from './colors'

/**
 * The viewer's type contract mirrors the publisher's whitelist (PRD §9.2) —
 * adding a published type without viewer presentation ships friends a
 * generic gray card (JULY4 branch review finding).
 */
describe('published-type presentation coverage', () => {
  it('every published event type has a color and a human label', () => {
    for (const type of PUBLISHED_EVENT_TYPES) {
      expect(TYPE_COLORS[type], `color for ${type}`).toBeDefined()
      expect(typeColor(type)).toMatch(/^#[0-9A-Fa-f]{6}$/)
      const label = typeLabel(type)
      expect(label, `label for ${type}`).not.toBe(type) // humanized, not the raw enum
      expect(label.length).toBeGreaterThan(0)
    }
  })

  it('pause/resume read as intentional quiet, workout as capture', () => {
    expect(typeLabel('trip_pause')).toBe('Paused')
    expect(typeLabel('trip_resume')).toBe('Resumed')
    expect(typeLabel('workout')).toBe('Workout')
  })

  it('a video has its own color, apart from photos', () => {
    expect(typeColor('video')).toBe('#B8C94A')
    expect(typeColor('video')).not.toBe(typeColor('photo'))
    expect(typeLabel('video')).toBe('Video')
  })
})
