import { describe, expect, it } from 'vitest'
import { liveStatsRecordSchema, newestStats } from '../src/stats.js'

describe('live_stats.v1 — the ACTUAL Flink emission shape (Envelopes.buildLiveStatsJson)', () => {
  it('parses kmSoFar + per-type counts + explicit null pace and normalizes them', () => {
    // byte-for-byte the shape flink/src/main/java/dev/wanderingos/flink/Envelopes.java emits
    const flinkRecord = {
      schema: 'live_stats.v1',
      tripId: 'trip-1',
      windowEnd: '2026-07-04T16:01:00.000Z',
      kmSoFar: 3.412,
      paceMinPerKm: null,
      counts: { location_stream: 18, photo: 2, note: 1 },
    }
    const parsed = liveStatsRecordSchema.parse(flinkRecord)
    expect(parsed.km).toBe(3.412)
    expect(parsed.paceMinPerKm).toBeUndefined() // stationary window → no pace, not a parse failure
    expect(parsed.events).toBe(21)
  })

  it('parses a moving window with a real pace', () => {
    const parsed = liveStatsRecordSchema.parse({
      schema: 'live_stats.v1',
      tripId: 'trip-1',
      windowEnd: '2026-07-04T16:02:00.000Z',
      kmSoFar: 3.9,
      paceMinPerKm: 12.4,
      counts: { location_stream: 9 },
    })
    expect(parsed.paceMinPerKm).toBe(12.4)
  })

  it('stays lenient to the viewer-vocabulary shape (km/events)', () => {
    const parsed = liveStatsRecordSchema.parse({
      schema: 'live_stats.v1',
      tripId: 'trip-1',
      windowEnd: '2026-07-04T16:03:00.000Z',
      km: 1.1,
      events: 4,
    })
    expect(parsed.km).toBe(1.1)
    expect(parsed.events).toBe(4)
  })

  it('newest window wins the merge', () => {
    const older = liveStatsRecordSchema.parse({
      schema: 'live_stats.v1',
      tripId: 't',
      windowEnd: '2026-07-04T16:00:00.000Z',
      kmSoFar: 1,
    })
    const newer = liveStatsRecordSchema.parse({
      schema: 'live_stats.v1',
      tripId: 't',
      windowEnd: '2026-07-04T16:01:00.000Z',
      kmSoFar: 2,
    })
    expect(newestStats(older, newer)?.km).toBe(2)
    expect(newestStats(newer, older)?.km).toBe(2)
  })
})
