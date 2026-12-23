import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { firstWords, formatDuration, formatTripDates } from './format'

describe('formatDuration', () => {
  it.each([
    [3, '0:03'],
    [10.7, '0:11'],
    [59.4, '0:59'],
    [59.6, '1:00'],
    [61, '1:01'],
    [600, '10:00'],
    [3599, '59:59'],
    [3600, '1:00:00'],
    [3725, '1:02:05'],
  ])('%s s reads %s', (sec, text) => {
    expect(formatDuration(sec)).toBe(text)
  })

  it('reads at least one second, so a short clip never shows 0:00', () => {
    expect(formatDuration(0.3)).toBe('0:01')
  })
})

describe('formatTripDates', () => {
  // Dates read in the reader's zone; these tests read as New York.
  const zone = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'America/New_York'
  })
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it('gives the days of a trip that took several, or has not ended', () => {
    expect(formatTripDates('2026-07-01T16:00:00.000Z', '2026-07-03T02:00:00.000Z')).toBe('Jul 1 – Jul 2, 2026')
    expect(formatTripDates('2026-12-30T16:00:00.000Z', '2027-01-02T16:00:00.000Z')).toBe('Dec 30, 2026 – Jan 2, 2027')
    expect(formatTripDates('2026-12-18T09:00:00.000Z', null)).toBe('since Dec 18, 2026')
  })

  it('adds the hours of a trip that took one day, so two trips of a day read apart', () => {
    expect(formatTripDates('2026-07-02T16:00:00.000Z', '2026-07-02T17:30:00.000Z')).toBe(
      'Jul 2, 2026, 12:00 PM – 1:30 PM',
    )
    expect(formatTripDates('2026-07-02T20:05:00.000Z', '2026-07-02T21:00:00.000Z')).toBe(
      'Jul 2, 2026, 4:05 PM – 5:00 PM',
    )
  })
})

describe('firstWords', () => {
  it('keeps a text that fits, on one line', () => {
    expect(firstWords('Low tide at noon', 60)).toBe('Low tide at noon')
    expect(firstWords('  Low tide\n\nat   noon ', 60)).toBe('Low tide at noon')
    expect(firstWords('Low tide', 8)).toBe('Low tide')
    expect(firstWords('', 60)).toBe('')
    expect(firstWords(' \n ', 60)).toBe('')
  })

  it('cuts a longer text after a whole word', () => {
    expect(firstWords('Low tide at noon', 15)).toBe('Low tide at…')
    expect(firstWords('Low tide at noon', 12)).toBe('Low tide at…')
    expect(firstWords('Low tide at noon', 11)).toBe('Low tide…')
  })

  it('cuts a word longer than the limit by character, so an emoji stays whole', () => {
    expect(firstWords('Rindfleischetikettierung', 10)).toBe('Rindfleis…')
    expect(firstWords('🌊'.repeat(12), 10)).toBe(`${'🌊'.repeat(9)}…`)
  })
})
