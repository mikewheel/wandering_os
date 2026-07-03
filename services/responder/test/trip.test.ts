import { describe, expect, it } from 'vitest'
import type { RunFn } from '@wos/shared'
import {
  fetchGraphAskedGaps,
  fetchRecentEvents,
  fetchTripEvents,
  fetchTripHeader,
} from '../src/trip.js'

/** A fake GraphClient read that records the query and returns canned rows. */
const fakeRead = (rows: Record<string, unknown>[]) => {
  const calls: { cypher: string; params?: Record<string, unknown> }[] = []
  const read: RunFn = async (cypher, params) => {
    calls.push({ cypher, params })
    return rows
  }
  return { read, calls }
}

describe('trip graph reads (PRD §8.1 context assembly)', () => {
  it('fetchTripHeader maps the Trip node row', async () => {
    const { read, calls } = fakeRead([
      { name: 'SF · Jun–Jul 2026', startedAt: '2026-06-27T17:00:00.000Z', endedAt: null, status: 'live', summary: null, tz: -420 },
    ])
    await expect(fetchTripHeader(read, 'trip-1')).resolves.toEqual({
      name: 'SF · Jun–Jul 2026',
      startedAt: '2026-06-27T17:00:00.000Z',
      endedAt: undefined,
      status: 'live',
      summary: undefined,
      tz: -420,
    })
    expect(calls[0]!.cypher).toContain('MATCH (t:Trip {tripId:$tripId})')
    expect(calls[0]!.params).toEqual({ tripId: 'trip-1' })
  })

  it('fetchTripHeader returns null for an unknown trip', async () => {
    const { read } = fakeRead([])
    await expect(fetchTripHeader(read, 'nope')).resolves.toBeNull()
  })

  it('fetchRecentEvents excludes the asking event, coalesces AT-anchor coords, and returns ascending', async () => {
    const { read, calls } = fakeRead([
      { type: 'note', t: 2000, text: 'later', lat: null, lon: 1 },
      { type: 'photo', t: 1000, text: 'earlier', lat: 37.76, lon: -122.43 },
    ])
    const events = await fetchRecentEvents(read, 'trip-1', 'asking-id')
    expect(events.map((e) => e.t)).toEqual([1000, 2000]) // reversed to oldest-first
    expect(calls[0]!.cypher).toContain('e.eventId <> $excludeEventId')
    expect(calls[0]!.cypher).toContain('NOT e:Stay')
    expect(calls[0]!.cypher).toContain('coalesce(e.lat, g.lat)')
    expect(calls[0]!.cypher).toContain('LIMIT 20')
    expect(calls[0]!.params).toEqual({ tripId: 'trip-1', excludeEventId: 'asking-id' })
  })

  it('fetchTripEvents returns spine-ordered gap-finder input', async () => {
    const { read, calls } = fakeRead([
      { eventId: 'e1', type: 'location', t: 1, text: null, lat: 37.7, lon: -122.4 },
    ])
    await expect(fetchTripEvents(read, 'trip-1')).resolves.toEqual([
      { eventId: 'e1', type: 'location', t: 1, text: null, lat: 37.7, lon: -122.4 },
    ])
    expect(calls[0]!.cypher).toContain('ORDER BY e.t ASC, e.seq ASC')
  })

  it('fetchGraphAskedGaps reads gapStart/gapEnd off the trip’s Reply nodes', async () => {
    const { read, calls } = fakeRead([
      { gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' },
      { gapStart: null, gapEnd: null }, // defensive: half-written node is skipped
    ])
    await expect(fetchGraphAskedGaps(read, 'trip-1')).resolves.toEqual([
      { gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' },
    ])
    expect(calls[0]!.cypher).toContain('(r:Reply)')
    expect(calls[0]!.cypher).toContain('r.gapStart IS NOT NULL')
  })
})
