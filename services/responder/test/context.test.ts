import { describe, expect, it } from 'vitest'
import {
  MAX_CONTEXT_CHARS,
  renderContext,
  renderEventLine,
  type ContextEvent,
  type ContextTrip,
} from '../src/context.js'

const T = Date.parse('2026-06-28T20:26:00.000Z') // 13:26 in PDT (-420)

const trip: ContextTrip = {
  name: 'SF · Jun–Jul 2026',
  startedAt: '2026-06-27T17:00:00.000Z',
  status: 'live',
  tz: -420,
}

const photo: ContextEvent = {
  type: 'photo',
  t: T,
  tzOffsetMin: -420,
  text: 'Tiny shop with a long line snaking around the corner, everyone holding pink boxes of something',
  lat: 37.7621,
  lon: -122.4352,
}

describe('renderEventLine (PRD §8.1 compact render)', () => {
  it('renders the golden line: local time, type, ~80-char text, 3-decimal coords', () => {
    expect(renderEventLine(photo, null)).toBe(
      '[13:26 photo] "Tiny shop with a long line snaking around the corner, everyone holding pink box…" @ 37.762,-122.435',
    )
  })

  it('falls back to the trip tz offset, then UTC, for local time', () => {
    const note: ContextEvent = { type: 'note', t: T, text: 'hi' }
    expect(renderEventLine(note, -420)).toBe('[13:26 note] "hi"')
    expect(renderEventLine(note, null)).toBe('[20:26 note] "hi"')
  })

  it('omits the quote when there is no text and the coords when there is no fix', () => {
    expect(renderEventLine({ type: 'location', t: T, tzOffsetMin: -420, lat: 37.76, lon: -122.43 }, null)).toBe(
      '[13:26 location] @ 37.760,-122.430',
    )
    expect(renderEventLine({ type: 'sensor_snapshot', t: T, tzOffsetMin: -420 }, null)).toBe(
      '[13:26 sensor_snapshot]',
    )
  })

  it('does not truncate text at or under the cap', () => {
    const text = 'x'.repeat(80)
    expect(renderEventLine({ type: 'note', t: T, tzOffsetMin: 0, text }, null)).toBe(
      `[20:26 note] "${text}"`,
    )
  })
})

describe('renderContext (PRD §8.1 context assembly)', () => {
  const asking: ContextEvent = {
    type: 'photo',
    t: T + 29 * 60_000,
    tzOffsetMin: -420,
    text: '@bot what do you think of this place?',
    lat: 37.7604,
    lon: -122.4311,
  }

  it('renders trip header + recent events oldest-first + the asking event last (golden)', () => {
    const note: ContextEvent = { type: 'note', t: T + 14 * 60_000, tzOffsetMin: -420, text: 'Ramen was worth it' }
    expect(renderContext(trip, [photo, note], asking)).toBe(
      [
        'Trip: SF · Jun–Jul 2026 (live) — started 2026-06-27',
        '',
        'Recent captures (oldest first):',
        '[13:26 photo] "Tiny shop with a long line snaking around the corner, everyone holding pink box…" @ 37.762,-122.435',
        '[13:40 note] "Ramen was worth it"',
        '',
        'Latest message from Mike:',
        '[13:55 photo] "@bot what do you think of this place?" @ 37.760,-122.431',
      ].join('\n'),
    )
  })

  it('handles no trip and no recent events (untripped ask)', () => {
    const rendered = renderContext(null, [], asking)
    expect(rendered).toContain('No trip context')
    expect(rendered).toContain('(none yet)')
    expect(rendered).toContain('Latest message from Mike:')
  })

  it('keeps the asking text un-truncated at recent-line lengths', () => {
    const longAsk = `@bot ${'why '.repeat(40)}?` // ~165 chars — over the 80-char recent cap
    const rendered = renderContext(trip, [photo], { ...asking, text: longAsk })
    expect(rendered).toContain(longAsk)
  })

  it('includes the trip summary and end date when present', () => {
    const rendered = renderContext(
      { ...trip, status: 'archived', endedAt: '2026-07-01T05:00:00.000Z', summary: 'A week of fog and ramen.' },
      [],
      asking,
    )
    expect(rendered).toContain('ended 2026-07-01')
    expect(rendered).toContain('Summary: A week of fog and ramen.')
  })

  it('hard-trims to the char budget by dropping oldest recent lines first, keeping the asking event', () => {
    const flood: ContextEvent[] = Array.from({ length: 500 }, (_, i) => ({
      type: 'note',
      t: T + i * 1000,
      tzOffsetMin: -420,
      text: `note number ${i} ${'padding '.repeat(8)}`,
    }))
    const rendered = renderContext(trip, flood, asking, 2_000)
    expect(rendered.length).toBeLessThanOrEqual(2_000)
    expect(rendered).toContain('Latest message from Mike:')
    expect(rendered).toContain('@bot what do you think of this place?')
    // the oldest lines went first
    expect(rendered).not.toContain('note number 0 ')
    expect(rendered).toContain('note number 499')
  })

  it('defaults to the ~4k-token budget (PRD §8.2 context cap)', () => {
    const flood: ContextEvent[] = Array.from({ length: 2_000 }, (_, i) => ({
      type: 'note',
      t: T + i * 1000,
      text: 'x'.repeat(80),
    }))
    expect(renderContext(trip, flood, asking).length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS)
  })
})
