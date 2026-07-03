import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { labelsFor, nodePropsFor } from '../src/labels.js'

const base: Envelope = {
  schema: 1,
  eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
  type: 'note',
  createdAt: '2026-06-03T18:24:07.412Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: null,
  text: 'hi',
  meta: {},
  seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  receivedAt: '2026-07-02T09:00:00.000Z',
}

describe('label taxonomy (PRD §3.3)', () => {
  it('every node gets :Event plus a modality label', () => {
    expect(labelsFor(base)).toEqual(['Event', 'Note'])
    expect(labelsFor({ ...base, type: 'photo' })).toEqual(['Event', 'Photo'])
    expect(labelsFor({ ...base, type: 'trip_start' })).toEqual(['Event', 'Marker'])
    expect(labelsFor({ ...base, type: 'trip_end' })).toEqual(['Event', 'Marker'])
    expect(labelsFor({ ...base, type: 'trip_summary' })).toEqual(['Event', 'Marker'])
    expect(labelsFor({ ...base, type: 'bot_reply' })).toEqual(['Event', 'Reply'])
    expect(labelsFor({ ...base, type: 'sensor_snapshot' })).toEqual(['Event', 'Sensor'])
    expect(labelsFor({ ...base, type: 'bluetooth' })).toEqual(['Event', 'Bluetooth'])
    expect(labelsFor({ ...base, type: 'audio' })).toEqual(['Event', 'Audio'])
    // shipped-app extras get their own modality labels (PRD omission, documented)
    expect(labelsFor({ ...base, type: 'video' })).toEqual(['Event', 'Video'])
    expect(labelsFor({ ...base, type: 'llm_exchange' })).toEqual(['Event', 'Llm'])
  })

  it('a live stream tick is :Event:Location:Geo', () => {
    const tick = { ...base, type: 'location_stream' as const, meta: { lat: 37.7, lon: -122.4 } }
    expect(labelsFor(tick)).toEqual(['Event', 'Location', 'Geo'])
  })

  it('a geotagged 2019 photo is :Event:Photo:Geo:Imported', () => {
    const imported = {
      ...base,
      type: 'photo' as const,
      meta: { latitude: 64.1, longitude: -21.9, importedAt: '2026-07-02T09:00:00.000Z' },
    }
    expect(labelsFor(imported)).toEqual(['Event', 'Photo', 'Geo', 'Imported'])
  })

  it('a backdated gap-fill note is :Imported via recalledAt', () => {
    const recalled = { ...base, meta: { recalledAt: '2026-07-02T09:00:00.000Z' } }
    expect(labelsFor(recalled)).toEqual(['Event', 'Note', 'Imported'])
  })

  it('a Flink dwell is :Event:Stay:Geo:Derived', () => {
    const stay = {
      ...base,
      type: 'stay' as const,
      meta: { lat: 37.7, lon: -122.4, start: 'x', end: 'y', durationMin: 15 },
    }
    expect(labelsFor(stay)).toEqual(['Event', 'Stay', 'Geo', 'Derived'])
  })

  it('WB-9 chapters are :Note:Derived', () => {
    expect(labelsFor({ ...base, meta: { chapter: true } })).toEqual(['Event', 'Note', 'Derived'])
  })
})

describe('node properties (PRD §6.1)', () => {
  it('carries identity, ordering, and content props — never device metadata', () => {
    const env = {
      ...base,
      meta: {
        lat: 37.7,
        lon: -122.4,
        alt: 16.2,
        hAcc: 5.4,
        s3Key: 'assets/x/attachment.jpg',
        mime: 'image/jpeg',
        device: { idfv: 'SECRET', batteryLevel: 0.5 },
      },
    }
    const props = nodePropsFor(env)
    expect(props).toMatchObject({
      eventId: env.eventId,
      seq: env.seq,
      type: 'note',
      createdAt: env.createdAt,
      t: Date.parse(env.createdAt),
      text: 'hi',
      lat: 37.7,
      lon: -122.4,
      alt: 16.2,
      hAcc: 5.4,
      s3Key: 'assets/x/attachment.jpg',
      mime: 'image/jpeg',
    })
    const serialized = JSON.stringify(props)
    expect(serialized).not.toContain('idfv')
    expect(serialized).not.toContain('battery')
    expect(serialized).not.toContain('SECRET')
  })

  it('reads legacy CoreLocation meta keys', () => {
    const env = {
      ...base,
      type: 'location' as const,
      meta: { latitude: 37.7, longitude: -122.4, horizontalAccuracy: 5.0, altitude: 10.0 },
    }
    expect(nodePropsFor(env)).toMatchObject({ lat: 37.7, lon: -122.4, hAcc: 5.0, alt: 10.0 })
  })

  it('omits absent optionals instead of writing nulls', () => {
    const props = nodePropsFor(base)
    expect('lat' in props).toBe(false)
    expect('s3Key' in props).toBe(false)
    expect('streamSessionId' in props).toBe(false)
  })

  it('interview replies carry their gap bounds (asked-gap discovery, §8.1)', () => {
    const reply = {
      ...base,
      type: 'bot_reply' as const,
      meta: {
        replyTo: 'x',
        gapStart: '2026-06-03T11:04:00.000Z',
        gapEnd: '2026-06-03T13:40:00.000Z',
      },
    }
    const props = nodePropsFor(reply)
    expect(props.gapStart).toBe('2026-06-03T11:04:00.000Z')
    expect(props.gapEnd).toBe('2026-06-03T13:40:00.000Z')
    expect('gapStart' in nodePropsFor(base)).toBe(false)
  })

  it('stay nodes carry durationMin', () => {
    const stay = {
      ...base,
      type: 'stay' as const,
      meta: { lat: 1, lon: 2, durationMin: 42 },
    }
    expect(nodePropsFor(stay).durationMin).toBe(42)
  })
})
