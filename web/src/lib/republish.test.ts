import { describe, expect, it } from 'vitest'
import { readConfig } from '../config'
import {
  REPUBLISH_GIVE_UP_MS,
  REPUBLISH_LOOK_TIMES_MS,
  REPUBLISH_WAIT_MS,
  tripIdFromPath,
} from './republish'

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

describe('the looks for a trip after Re-publish', () => {
  const times = REPUBLISH_LOOK_TIMES_MS
  /** The time from one look to the next, and to the first from the accepted Re-publish. */
  const gaps = times.map((at, i) => at - (times[i - 1] ?? 0))

  it('looks within 5 s at first, since a trip with few photos publishes in seconds', () => {
    expect(times[0]).toBeGreaterThan(0)
    expect(times[0]).toBeLessThanOrEqual(5_000)
  })

  it('spreads the looks out as time goes on, never more than 20 s apart', () => {
    gaps.forEach((gap) => expect(gap).toBeGreaterThan(0))
    gaps.slice(1).forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(gaps[i]!))
    expect(Math.max(...gaps)).toBeLessThanOrEqual(20_000)
  })

  it('looks for two minutes after the accepted Re-publish', () => {
    expect(REPUBLISH_WAIT_MS).toBe(120_000)
    expect(times[times.length - 1]).toBe(REPUBLISH_WAIT_MS)
  })

  it('gives up a few seconds after the last look, whether or not it has answered', () => {
    expect(REPUBLISH_GIVE_UP_MS).toBeGreaterThan(REPUBLISH_WAIT_MS)
    expect(REPUBLISH_GIVE_UP_MS).toBeLessThanOrEqual(REPUBLISH_WAIT_MS + 15_000)
  })
})
