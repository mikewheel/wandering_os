import { describe, expect, it } from 'vitest'
import { formatDuration } from './format'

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
