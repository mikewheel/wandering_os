import { describe, expect, it } from 'vitest'
import { readConfig } from '../config'
import { REPUBLISH_RETRY_DELAYS_MS, REPUBLISH_WAIT_MS, retryDelayMs, tripIdFromPath } from './republish'

const ID = '0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b'

describe('tripIdFromPath', () => {
  it('reads the id from the path of a published trip', () => {
    expect(tripIdFromPath(`trips/${ID}`)).toBe(ID)
    expect(tripIdFromPath('trips/sf-jul-2026')).toBe('sf-jul-2026')
  })

  it('reads it from every address of a trip page, as readConfig gives the path', () => {
    const pathOf = (search: string, pathname = '/') => readConfig(search, {}, pathname).tripPath
    expect(tripIdFromPath(pathOf(`?trip=trips/${ID}`))).toBe(ID) // the app's Blog tab
    expect(tripIdFromPath(pathOf(`?trip=/trips/${ID}/`))).toBe(ID)
    expect(tripIdFromPath(pathOf('', `/trips/${ID}/`))).toBe(ID) // links from the atlas
  })

  it('names no trip for the fixtures', () => {
    expect(tripIdFromPath('fixtures/sf-archived')).toBeNull()
    expect(tripIdFromPath('fixtures/sf-live')).toBeNull()
  })

  it('names no trip for the trips folder itself or a folder inside a trip', () => {
    expect(tripIdFromPath('trips')).toBeNull()
    expect(tripIdFromPath('trips/')).toBeNull()
    expect(tripIdFromPath(`trips/${ID}/assets`)).toBeNull()
  })

  it('names no trip for a folder that only looks like one', () => {
    expect(tripIdFromPath(`old/trips/${ID}`)).toBeNull()
    expect(tripIdFromPath(`trips${ID}`)).toBeNull()
    expect(tripIdFromPath(`Trips/${ID}`)).toBeNull()
  })
})

describe('the wait for a trip after Re-publish', () => {
  /** Every wait the schedule gives, by asking for one attempt after another until it gives none. */
  const allDelays = () => {
    const delays: number[] = []
    for (let attempt = 0; ; attempt += 1) {
      const delay = retryDelayMs(attempt)
      if (delay === null) return delays
      delays.push(delay)
    }
  }

  it('gives each wait in turn, then none', () => {
    expect(allDelays()).toEqual(REPUBLISH_RETRY_DELAYS_MS)
    expect(retryDelayMs(REPUBLISH_RETRY_DELAYS_MS.length)).toBeNull()
    expect(retryDelayMs(-1)).toBeNull()
  })

  it('looks within 5 s at first, since a trip with few photos publishes in seconds', () => {
    expect(retryDelayMs(0)).toBeGreaterThan(0)
    expect(retryDelayMs(0)).toBeLessThanOrEqual(5_000)
  })

  it('waits longer as time goes on, and never more than 20 s between looks', () => {
    const delays = allDelays()
    delays.slice(1).forEach((delay, i) => expect(delay).toBeGreaterThanOrEqual(delays[i]!))
    expect(Math.max(...delays)).toBeLessThanOrEqual(20_000)
  })

  it('gives up after two minutes in all', () => {
    const total = allDelays().reduce((sum, delay) => sum + delay, 0)
    expect(total).toBe(120_000)
    expect(REPUBLISH_WAIT_MS).toBe(total)
  })
})
