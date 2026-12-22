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

  it('a self-located note ("Include Location" capture) is :Event:Note:Geo with coord props', () => {
    // The app writes CoreLocation key names into meta; geoOf reads both spellings.
    const note = {
      ...base,
      meta: {
        characterCount: 12,
        latitude: 37.7,
        longitude: -122.4,
        horizontalAccuracy: 5.4,
        altitude: 16.2,
      },
    }
    expect(labelsFor(note)).toEqual(['Event', 'Note', 'Geo'])
    expect(nodePropsFor(note)).toMatchObject({ lat: 37.7, lon: -122.4, hAcc: 5.4, alt: 16.2 })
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

  it('a synthetic (smoke) event gets the :Synthetic label; a normal note does not', () => {
    // The post-deploy smoke's `meta.smoke:true` is the ONLY marker that a node
    // is synthetic — labelling it here is what lets every friend-facing query
    // exclude it with `AND NOT e:Synthetic` (openCypher common subset).
    expect(labelsFor({ ...base, meta: { smoke: true } })).toEqual(['Event', 'Note', 'Synthetic'])
    expect(labelsFor(base)).not.toContain('Synthetic')
    // `smoke:false` / non-boolean truthies must NOT mark it synthetic.
    expect(labelsFor({ ...base, meta: { smoke: false } })).not.toContain('Synthetic')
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
    expect('tzOffsetMin' in nodePropsFor({ ...base, tzOffsetMin: null })).toBe(false)
  })

  it("keeps the event's own UTC offset, which files a moved event under its local day", () => {
    expect(nodePropsFor(base).tzOffsetMin).toBe(-420)
    expect(nodePropsFor({ ...base, tzOffsetMin: 0 }).tzOffsetMin).toBe(0)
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

  it('a bot reply names its question, lowercased as revisions are keyed', () => {
    const reply = { ...base, type: 'bot_reply' as const, meta: { replyTo: '0197D2A6-0000-4000-8000-00000000000A' } }
    expect(nodePropsFor(reply).replyTo).toBe('0197d2a6-0000-4000-8000-00000000000a')
    expect('replyTo' in nodePropsFor({ ...reply, meta: { replyTo: 42 } })).toBe(false)
    expect('replyTo' in nodePropsFor({ ...base, meta: { replyTo: reply.meta.replyTo } })).toBe(false)
  })

  it('stay nodes carry durationMin', () => {
    const stay = {
      ...base,
      type: 'stay' as const,
      meta: { lat: 1, lon: 2, durationMin: 42 },
    }
    expect(nodePropsFor(stay).durationMin).toBe(42)
  })

  it('a stay keeps its exact end as endT, in epoch ms', () => {
    const stay = {
      ...base,
      type: 'stay' as const,
      createdAt: '2026-07-11T16:50:12.000Z',
      meta: {
        lat: 1,
        lon: 2,
        start: '2026-07-11T16:50:12.000Z',
        end: '2026-07-11T17:34:48.000Z',
        durationMin: 45,
      },
    }
    const props = nodePropsFor(stay)
    expect(props.endT).toBe(Date.parse('2026-07-11T17:34:48.000Z'))
    expect(props.t).toBe(Date.parse('2026-07-11T16:50:12.000Z'))
    expect(props.durationMin).toBe(45)
  })

  it('a stay without a readable end has no endT', () => {
    const stay = { ...base, type: 'stay' as const, meta: { lat: 1, lon: 2, durationMin: 42 } }
    expect('endT' in nodePropsFor(stay)).toBe(false)
    expect('endT' in nodePropsFor({ ...stay, meta: { ...stay.meta, end: 'y' } })).toBe(false)
  })

  it('only a stay gets endT', () => {
    const workout = {
      ...base,
      type: 'workout' as const,
      meta: { activityType: 'run', end: '2026-07-11T17:34:48.000Z', durationMin: 45 },
    }
    expect('endT' in nodePropsFor(workout)).toBe(false)
    expect('endT' in nodePropsFor(base)).toBe(false)
  })
})

describe('pause/resume markers + workout (JULY4 report S6/S9)', () => {
  it('trip_pause and trip_resume are :Event:Marker', () => {
    expect(labelsFor({ ...base, type: 'trip_pause' as never })).toEqual(['Event', 'Marker'])
    expect(labelsFor({ ...base, type: 'trip_resume' as never })).toEqual(['Event', 'Marker'])
  })

  it('a workout with coordinates is :Event:Workout:Geo', () => {
    const swim = {
      ...base,
      type: 'workout' as never,
      meta: { lat: 41.55, lon: -70.61, activityType: 'swim', durationMin: 24 },
    }
    expect(labelsFor(swim)).toEqual(['Event', 'Workout', 'Geo'])
  })

  it('a workout without coordinates is :Event:Workout (anchors via AT like a note)', () => {
    const gym = { ...base, type: 'workout' as never, meta: { activityType: 'run' } }
    expect(labelsFor(gym)).toEqual(['Event', 'Workout'])
  })

  it('workout nodes carry activityType and durationMin, never health metrics', () => {
    const swim = {
      ...base,
      type: 'workout' as never,
      meta: {
        lat: 41.55, lon: -70.61, activityType: 'swim', durationMin: 24,
        // HealthKit-ish payload that must NOT reach the graph (§6.1)
        avgHeartRate: 132, kcal: 310,
      },
    }
    const props = nodePropsFor(swim)
    expect(props.activityType).toBe('swim')
    expect(props.durationMin).toBe(24)
    expect('avgHeartRate' in props).toBe(false)
    expect('kcal' in props).toBe(false)
  })
})

describe('stream session props (S11 branch-gate backfill)', () => {
  it('stream ticks carry their streamSessionId; others omit it', () => {
    const tick = {
      ...base,
      type: 'location_stream' as const,
      streamSessionId: 's1',
      meta: { lat: 37.7, lon: -122.4 },
    }
    expect(nodePropsFor(tick).streamSessionId).toBe('s1')
    expect('streamSessionId' in nodePropsFor(base)).toBe(false)
  })
})

describe('voice note and video transcripts (PRD §9.2)', () => {
  const withTranscript = (type: Envelope['type'], transcript: string | number) =>
    nodePropsFor({ ...base, type, text: 'Sound of rain', meta: { s3Key: 'assets/a.m4a', transcript } })

  it('a voice note and a video keep the transcript the app made', () => {
    expect(withTranscript('audio', 'rain on the tent').transcript).toBe('rain on the tent')
    expect(withTranscript('video', 'waves').transcript).toBe('waves')
  })

  it('other types, empty transcripts and other values are left out', () => {
    expect('transcript' in withTranscript('note', 'rain on the tent')).toBe(false)
    expect('transcript' in withTranscript('audio', '')).toBe(false)
    expect('transcript' in withTranscript('audio', 42)).toBe(false)
  })
})
