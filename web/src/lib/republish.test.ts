import { describe, expect, it } from 'vitest'
import { readConfig } from '../config'
import { tripIdFromPath } from './republish'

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
