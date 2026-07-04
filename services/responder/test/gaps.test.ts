import { describe, expect, it } from 'vitest'
import { findGaps, interviewQuestion, pickGap, type GapEvent } from '../src/gaps.js'

const at = (iso: string): number => Date.parse(iso)

/**
 * Fixture trip (acceptance §8.3): a day in SF with, by design,
 *  - one 2 h 36 min quiet stretch (ferry photo 11:04 → ramen note 13:40 local) — the largest gap
 *  - one 95-min quiet stretch in the evening — the second gap
 *  - one ~5.6 km TRACK jump with no content events between — the third gap
 *  - two >2 km geo hops WITH content events between them (never gaps)
 * Everything else is ≤ 90 min and ≤ 2 km apart.
 */
const fixtureTrip: GapEvent[] = [
  { eventId: 'e01', type: 'trip_start', t: at('2026-06-28T15:00:00Z'), text: 'SF · Jun–Jul 2026' },
  { eventId: 'e02', type: 'location', t: at('2026-06-28T15:05:00Z'), lat: 37.795, lon: -122.394 },
  { eventId: 'e03', type: 'note', t: at('2026-06-28T16:30:00Z'), text: 'Coffee and a croissant' },
  { eventId: 'e04', type: 'location', t: at('2026-06-28T17:30:00Z'), lat: 37.7952, lon: -122.3939 },
  { eventId: 'e05', type: 'photo', t: at('2026-06-28T18:04:00Z'), text: 'Ferry building', lat: 37.7955, lon: -122.3937 },
  // ── temporal gap #1: 11:04 → 13:40 local (2 h 36 min). Also a >2 km geo hop
  //    e05→e07, but the ramen note (e06) sits between → never a jump gap.
  { eventId: 'e06', type: 'note', t: at('2026-06-28T20:40:00Z'), text: 'Ramen was worth it' },
  { eventId: 'e07', type: 'location', t: at('2026-06-28T20:45:00Z'), lat: 37.7621, lon: -122.4348 },
  // ── track jump: ~5.6 km in 30 min, nothing captured between ──
  { eventId: 'e08', type: 'location', t: at('2026-06-28T21:15:00Z'), lat: 37.8087, lon: -122.4098 },
  { eventId: 'e09', type: 'photo', t: at('2026-06-28T21:20:00Z'), text: 'Sea lions', lat: 37.8087, lon: -122.41 },
  // ── ~8 km geo hop e09→e11 with a (non-geo) photo captured between → NOT a jump gap ──
  { eventId: 'e10', type: 'photo', t: at('2026-06-28T21:40:00Z'), text: 'From the bus window' },
  { eventId: 'e11', type: 'location', t: at('2026-06-28T22:00:00Z'), lat: 37.7694, lon: -122.4862 },
  // ── temporal gap #2: 95 min ──
  { eventId: 'e12', type: 'note', t: at('2026-06-28T23:35:00Z'), text: 'Sunset over the windmill' },
]

describe('findGaps (PRD §8.1 interview mode, acceptance §8.3)', () => {
  it('finds temporal gaps > 90 min and ranks the largest first', () => {
    const gaps = findGaps(fixtureTrip)
    expect(gaps).toHaveLength(3)
    expect(gaps[0]).toMatchObject({
      kind: 'temporal',
      gapStart: '2026-06-28T18:04:00.000Z',
      gapEnd: '2026-06-28T20:40:00.000Z',
      durationMs: 156 * 60_000,
    })
    expect(gaps[0]!.start.eventId).toBe('e05')
    expect(gaps[0]!.end.eventId).toBe('e06')
    expect(gaps[1]!.durationMs).toBe(95 * 60_000)
  })

  it('finds TRACK jumps > 2 km with no content events between', () => {
    const jump = findGaps(fixtureTrip).find((g) => g.kind === 'jump')
    expect(jump).toMatchObject({
      gapStart: '2026-06-28T20:45:00.000Z',
      gapEnd: '2026-06-28T21:15:00.000Z',
    })
    expect(jump!.start.eventId).toBe('e07')
    expect(jump!.end.eventId).toBe('e08')
    expect(jump!.meters).toBeGreaterThan(2_000)
  })

  it('does not flag a jump when a content event was captured between the fixes', () => {
    const gaps = findGaps(fixtureTrip)
    // e05→e07 (~5 km, ramen note between) and e09→e11 (~8 km, bus photo between)
    expect(gaps.some((g) => g.kind === 'jump' && g.start.eventId === 'e05')).toBe(false)
    expect(gaps.some((g) => g.kind === 'jump' && g.start.eventId === 'e09')).toBe(false)
  })

  it('a pair that is both a long silence and a long jump is reported once, with meters', () => {
    const events: GapEvent[] = [
      { eventId: 'a', type: 'location', t: 0, lat: 37.7, lon: -122.4 },
      { eventId: 'b', type: 'location', t: 2 * 3_600_000, lat: 37.8, lon: -122.5 },
    ]
    const gaps = findGaps(events)
    expect(gaps).toHaveLength(1)
    expect(gaps[0]!.kind).toBe('temporal')
    expect(gaps[0]!.meters).toBeGreaterThan(2_000)
  })

  it('returns no gaps for a dense trail', () => {
    const dense: GapEvent[] = Array.from({ length: 10 }, (_, i) => ({
      eventId: `d${i}`,
      type: 'location',
      t: i * 10 * 60_000,
      lat: 37.7 + i * 0.001,
      lon: -122.4,
    }))
    expect(findGaps(dense)).toEqual([])
  })
})

describe('pickGap — repeat invocations walk down the list (PRD §8.1)', () => {
  it('picks the largest gap first, then the next once the first was asked about', () => {
    const gaps = findGaps(fixtureTrip)
    const first = pickGap(gaps, [])
    expect(first!.gapStart).toBe('2026-06-28T18:04:00.000Z')

    const second = pickGap(gaps, [{ gapStart: first!.gapStart, gapEnd: first!.gapEnd }])
    expect(second!.gapStart).toBe('2026-06-28T22:00:00.000Z') // the 95-min evening gap

    const third = pickGap(gaps, [
      { gapStart: first!.gapStart, gapEnd: first!.gapEnd },
      { gapStart: second!.gapStart, gapEnd: second!.gapEnd },
    ])
    expect(third!.kind).toBe('jump')

    const done = pickGap(gaps, [
      { gapStart: first!.gapStart, gapEnd: first!.gapEnd },
      { gapStart: second!.gapStart, gapEnd: second!.gapEnd },
      { gapStart: third!.gapStart, gapEnd: third!.gapEnd },
    ])
    expect(done).toBeUndefined()
  })
})

describe('interviewQuestion — one concrete question naming the gap timestamps', () => {
  it('names both bounding events with local times and the duration', () => {
    const gap = pickGap(findGaps(fixtureTrip), [])!
    const question = interviewQuestion(gap, -420) // PDT
    expect(question).toContain('11:04') // ferry photo, local time
    expect(question).toContain('13:40') // ramen note, local time
    expect(question).toContain('Ferry building')
    expect(question).toContain('Ramen was worth it')
    expect(question).toContain('2 h 36 min')
    expect(question.trim().endsWith('?')).toBe(true)
  })

  it('describes a jump gap with the distance', () => {
    const jump = findGaps(fixtureTrip).find((g) => g.kind === 'jump')!
    const question = interviewQuestion(jump, -420)
    expect(question).toContain('13:45')
    expect(question).toContain('14:15')
    expect(question).toMatch(/\d+(\.\d+)? km/)
    expect(question.trim().endsWith('?')).toBe(true)
  })

  it('spells out the date when a gap crosses local midnight', () => {
    const gap = findGaps([
      { eventId: 'n1', type: 'note', t: at('2026-06-29T05:30:00Z'), text: 'nightcap' }, // 22:30 local
      { eventId: 'n2', type: 'note', t: at('2026-06-29T16:00:00Z'), text: 'coffee' }, // 09:00 next day
    ])[0]!
    const question = interviewQuestion(gap, -420)
    expect(question).toContain('2026-06-28 22:30')
    expect(question).toContain('2026-06-29 09:00')
  })
})

describe('paused spans are intentional silence (JULY4 report S6)', () => {
  const pausedTrip: GapEvent[] = [
    { eventId: 'p01', type: 'note', t: at('2026-07-04T14:00:00Z'), text: 'pie in the sky', lat: 41.5265, lon: -70.6712 },
    { eventId: 'p02', type: 'trip_pause', t: at('2026-07-04T14:05:00Z') },
    // 2 h of deliberate coffee-shop stillness — NOT a gap
    { eventId: 'p03', type: 'trip_resume', t: at('2026-07-04T16:05:00Z') },
    { eventId: 'p04', type: 'note', t: at('2026-07-04T16:10:00Z'), text: 'back on the path', lat: 41.5301, lon: -70.6689 },
  ]

  it('a 2 h pause→resume silence is not a temporal gap', () => {
    expect(findGaps(pausedTrip)).toHaveLength(0)
  })

  it('silence following a pause is intentional even if resume never came', () => {
    const noResume: GapEvent[] = [
      { eventId: 'q1', type: 'trip_pause', t: at('2026-07-04T14:05:00Z') },
      { eventId: 'q2', type: 'note', t: at('2026-07-04T17:00:00Z'), text: 'oops, forgot to resume' },
    ]
    expect(findGaps(noResume)).toHaveLength(0)
  })

  it('a >2 km jump across a paused span is not a jump gap', () => {
    const pausedJump: GapEvent[] = [
      { eventId: 'r1', type: 'location', t: at('2026-07-04T14:00:00Z'), lat: 41.5265, lon: -70.6712 },
      { eventId: 'r2', type: 'trip_pause', t: at('2026-07-04T14:05:00Z') },
      { eventId: 'r3', type: 'trip_resume', t: at('2026-07-04T14:50:00Z') },
      { eventId: 'r4', type: 'location', t: at('2026-07-04T15:00:00Z'), lat: 41.5741, lon: -70.6255 }, // ~6.6 km away
    ]
    expect(findGaps(pausedJump).filter((g) => g.kind === 'jump')).toHaveLength(0)
  })

  it('an unpaused 2 h silence still gapes (control)', () => {
    const control: GapEvent[] = [
      { eventId: 's1', type: 'note', t: at('2026-07-04T14:00:00Z'), text: 'a' },
      { eventId: 's2', type: 'note', t: at('2026-07-04T16:05:00Z'), text: 'b' },
    ]
    expect(findGaps(control)).toHaveLength(1)
  })
})

describe('workout counts as capture (JULY4 report S9)', () => {
  it('a >2 km hop with a workout between the fixes is not a jump gap', () => {
    const bikePath: GapEvent[] = [
      { eventId: 'w1', type: 'location', t: at('2026-07-04T15:00:00Z'), lat: 41.5741, lon: -70.6255 },
      { eventId: 'w2', type: 'workout', t: at('2026-07-04T15:20:00Z'), text: 'Shining Sea ride' },
      { eventId: 'w3', type: 'location', t: at('2026-07-04T15:40:00Z'), lat: 41.5265, lon: -70.6712 }, // ~6.6 km
    ]
    expect(findGaps(bikePath).filter((g) => g.kind === 'jump')).toHaveLength(0)
  })
})
