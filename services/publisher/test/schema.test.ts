import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  PUBLISHED_EVENT_TYPES,
  dataJsonSchema,
  liveJsonSchema,
  publishedEventSchema,
} from '../src/schema.js'
import { buildPublishedTrip } from '../src/core.js'
import { buildSnapshotFromEnvelopes } from '../src/source.js'
import { at, eid, makeEnvelope } from './helpers.js'

/**
 * The viewer's data contract is already shipped as committed fixtures
 * (web/public/fixtures). The publisher's zod schema mirrors PRD §9.2/§9.3 and
 * the fixtures must validate against it — so the two can never drift.
 */
const fixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', 'web', 'public', 'fixtures',
)

const readJson = (slug: string, file: string): unknown =>
  JSON.parse(readFileSync(join(fixturesDir, slug, file), 'utf8'))

describe('published contract (PRD §9.2/§9.3) vs the committed viewer fixtures', () => {
  for (const slug of ['sf-archived', 'sf-live'] as const) {
    it(`${slug}/data.json validates`, () => {
      const data = dataJsonSchema.parse(readJson(slug, 'data.json'))
      expect(data.route.type).toBe('LineString')
      expect(data.route.coordinates.length).toBeGreaterThan(100)
      expect(data.events.length).toBeGreaterThan(10)
      // archived trips end; live trips don't
      if (data.trip.status === 'archived') {
        expect(data.trip.endedAt).not.toBeNull()
        expect(data.events.at(-1)?.type).toBe('trip_end')
      } else {
        expect(data.trip.endedAt).toBeNull()
      }
      // photo events carry assets, notes never do
      for (const event of data.events) {
        if (event.type === 'photo') expect(event.asset).not.toBeNull()
        if (event.type === 'note') expect(event.asset).toBeNull()
      }
      // every bot_reply points at a published event
      const ids = new Set(data.events.map((e) => e.id))
      for (const event of data.events) {
        if (event.replyTo !== null) expect(ids.has(event.replyTo)).toBe(true)
      }
    })

    it(`${slug}/live.json validates and agrees with data.json`, () => {
      const live = liveJsonSchema.parse(readJson(slug, 'live.json'))
      const data = dataJsonSchema.parse(readJson(slug, 'data.json'))
      expect(live.status).toBe(data.trip.status)
      expect(live.stats).toEqual(data.trip.stats)
      expect(live.headEventId).toBe(data.events.at(-1)?.id)
    })
  }

  it('rejects out-of-range coordinates and unknown keys (strict contract)', () => {
    const good = dataJsonSchema.parse(readJson('sf-archived', 'data.json'))
    expect(() =>
      dataJsonSchema.parse({
        ...good,
        route: { type: 'LineString', coordinates: [[200, 95]] },
      }),
    ).toThrow()
    expect(() =>
      liveJsonSchema.parse({
        status: 'live',
        lastEventAt: '2026-07-02T00:00:00.000Z',
        headEventId: 'x',
        stats: { km: 1, days: 1, events: 1 },
        deviceId: 'leak', // friend-facing surfaces never expose device metadata
      }),
    ).toThrow()
  })
})

describe('pause/resume + workout publish (JULY4 report S6/S9)', () => {
  it('trip_pause, trip_resume and workout are published event types', () => {
    for (const type of ['trip_pause', 'trip_resume', 'workout']) {
      expect(PUBLISHED_EVENT_TYPES).toContain(type)
      expect(() =>
        publishedEventSchema.parse({
          id: 'e1',
          type,
          t: '2026-07-04T14:05:00.000Z',
          text: null,
          coords: null,
          asset: null,
          replyTo: null,
        }),
      ).not.toThrow()
    }
  })
})

describe("the trip's UTC offset", () => {
  it('is published in data.json, for the time editor, and null when unknown', async () => {
    const trip = 'test-tz-offset'
    for (const tzOffsetMin of [345, null]) {
      const snapshot = buildSnapshotFromEnvelopes(trip, [
        makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: trip, text: 'Pokhara', createdAt: at(0), tzOffsetMin }),
        makeEnvelope({ eventId: eid(2), type: 'note', tripId: trip, text: 'tea', createdAt: at(60), tzOffsetMin }),
      ])
      const { data } = await buildPublishedTrip(snapshot, [], async () => null)
      expect(dataJsonSchema.parse(data).trip.tzOffsetMin).toBe(tzOffsetMin)
    }
  })
})
