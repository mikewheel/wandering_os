import { describe, expect, it } from 'vitest'
import type { Envelope } from '@wos/shared'
import { inScope, parseArgs, sortForReplay } from '../src/replay.js'

const env = (partial: Partial<Envelope>): Envelope => ({
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000001',
  type: 'note',
  createdAt: '2026-06-03T18:00:00.000Z',
  tzOffsetMin: null,
  tripId: 'trip-1',
  streamSessionId: null,
  text: null,
  meta: {},
  ...partial,
})

describe('replay scope + ordering (PRD §6.3)', () => {
  it('filters by trip and since', () => {
    expect(inScope(env({}), {})).toBe(true)
    expect(inScope(env({}), { trip: 'trip-1' })).toBe(true)
    expect(inScope(env({}), { trip: 'trip-2' })).toBe(false)
    expect(inScope(env({}), { since: '2026-06-03T00:00:00Z' })).toBe(true)
    expect(inScope(env({}), { since: '2026-06-04T00:00:00Z' })).toBe(false)
  })

  it('sorts by seq — the order the bus originally saw', () => {
    const a = env({ eventId: 'a'.padEnd(36, '0'), seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })
    const b = env({ eventId: 'b'.padEnd(36, '0'), seq: '01ARZ3NDEKTSV4RRFFQ69G5FB0' })
    expect(sortForReplay([b, a]).map((e) => e.seq)).toEqual([a.seq, b.seq])
  })

  it('parses flags and rejects unknown ones', () => {
    expect(parseArgs(['--trip', 't1', '--reset', '--dry-run'])).toEqual({
      trip: 't1',
      reset: true,
      dryRun: true,
    })
    expect(() => parseArgs(['--nope'])).toThrow(/unknown argument/)
  })
})
