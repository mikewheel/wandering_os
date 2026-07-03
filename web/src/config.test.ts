import { describe, expect, it } from 'vitest'
import { DEFAULT_TRIP, LIBERTY_STYLE_URL, readConfig, sanitizeTripPath } from './config'

describe('sanitizeTripPath', () => {
  it('defaults to the archived fixture', () => {
    expect(sanitizeTripPath(null)).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('')).toBe(DEFAULT_TRIP)
  })

  it('accepts relative trip paths and trims slashes', () => {
    expect(sanitizeTripPath('fixtures/sf-live')).toBe('fixtures/sf-live')
    expect(sanitizeTripPath('/trips/iceland/')).toBe('trips/iceland')
  })

  it('rejects traversal and absolute URLs', () => {
    expect(sanitizeTripPath('../../etc')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('https://evil.example/x')).toBe(DEFAULT_TRIP)
    expect(sanitizeTripPath('//evil.example/x')).toBe(DEFAULT_TRIP)
  })
})

describe('readConfig', () => {
  it('defaults: liberty style, no api base, archived fixture', () => {
    const c = readConfig('')
    expect(c.styleUrl).toBe(LIBERTY_STYLE_URL)
    expect(c.apiBase).toBe('')
    expect(c.tripPath).toBe(DEFAULT_TRIP)
  })

  it('is fully swappable from the URL', () => {
    const c = readConfig('?style=osm&api=https://api.example.com&trip=fixtures/sf-live')
    expect(c.styleUrl).toBe('osm')
    expect(c.apiBase).toBe('https://api.example.com')
    expect(c.tripPath).toBe('fixtures/sf-live')
  })

  it('accepts a custom style URL', () => {
    expect(readConfig('?style=https://tiles.example/style.json').styleUrl).toBe(
      'https://tiles.example/style.json',
    )
  })
})
