import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  EnvelopeError,
  normalizeEnvelope,
  geoOf,
  isBotTrigger,
  isBotEvent,
  isImported,
  localDayOf,
  holdsPage,
  isHeld,
  withheldReason,
  tripStartStored,
  TRIP_VISIBILITY_FIELDS,
  type CanonicalType,
  type Envelope,
  type JsonValue,
  type TripVisibilityState,
} from '../src/index.js'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const fixture = (name: string): { raw: string; json: unknown } => {
  const raw = readFileSync(join(fixturesDir, name), 'utf8')
  return { raw, json: JSON.parse(raw) }
}

const receivedAt = new Date('2026-07-02T09:00:00.000Z')

describe('v0.1.0 golden fixtures (back-compat, PRD §3.2 — hard requirement)', () => {
  it('normalizes a legacy note', () => {
    const { raw, json } = fixture('legacy-note.json')
    const { envelope, blob, legacy } = normalizeEnvelope(json, { rawEventJson: raw, receivedAt })
    expect(legacy).toBe(true)
    expect(blob).toBeUndefined()
    expect(envelope.schema).toBe(1)
    expect(envelope.type).toBe('note')
    // client UUID is preserved (lowercased) as the idempotency key
    expect(envelope.eventId).toBe('e3b7a0f2-8c4d-4e5a-9b1c-2d3e4f5a6b7c')
    expect(envelope.createdAt).toBe('2026-06-03T18:24:07.412Z')
    expect(envelope.tzOffsetMin).toBeNull()
    expect(envelope.tripId).toBeNull()
    expect(envelope.text).toContain('Moscone West')
    // metadata rides through verbatim (device context reaches S3, never the graph)
    expect((envelope.meta.device as Record<string, unknown>).model).toBe('iPhone13,3')
  })

  it('maps legacy type names to canonical ones', () => {
    const { raw, json } = fixture('legacy-location-stream.json')
    const { envelope } = normalizeEnvelope(json, { rawEventJson: raw, receivedAt })
    expect(envelope.type).toBe('location_stream')
  })

  it('normalizes a legacy location with coordinates intact', () => {
    const { raw, json } = fixture('legacy-location.json')
    const { envelope } = normalizeEnvelope(json, { rawEventJson: raw, receivedAt })
    expect(envelope.type).toBe('location')
    const geo = geoOf(envelope)
    expect(geo).not.toBeNull()
    expect(geo!.lat).toBeCloseTo(37.78392406041985, 10)
    expect(geo!.lon).toBeCloseTo(-122.40103469417318, 10)
    expect(geo!.alt).toBeCloseTo(16.234519958496094, 6)
    expect(geo!.hAcc).toBeCloseTo(5.376028060913086, 6)
  })

  it('normalizes a legacy photo and surfaces the blob descriptor', () => {
    const { raw, json } = fixture('legacy-photo.json')
    const { envelope, blob } = normalizeEnvelope(json, { rawEventJson: raw, receivedAt })
    expect(envelope.type).toBe('photo')
    expect(blob).toEqual({
      field: 'blob',
      filename: '5B6C7D8E-9F0A-4B1C-8D2E-3F4A5B6C7D8E.jpg',
      mimeType: 'image/jpeg',
      byteCount: 2148377,
    })
    // photo without EXIF coords is not a Geo event
    expect(geoOf(envelope)).toBeNull()
  })

  it('stamps the ledger active trip onto legacy events', () => {
    const { raw, json } = fixture('legacy-note.json')
    const tripId = '0197d2a6-1111-7222-8333-444455556666'
    const { envelope } = normalizeEnvelope(json, { rawEventJson: raw, receivedAt, activeTripId: tripId })
    expect(envelope.tripId).toBe(tripId)
  })
})

describe('legacy synthesis edge cases', () => {
  it('derives a stable eventId from the raw body when id is missing', () => {
    const { raw, json } = fixture('legacy-note.json')
    const noId = { ...(json as Record<string, unknown>) }
    delete noId.id
    const a = normalizeEnvelope(noId, { rawEventJson: raw, receivedAt })
    const b = normalizeEnvelope(noId, { rawEventJson: raw, receivedAt })
    expect(a.envelope.eventId).toBe(b.envelope.eventId)
    expect(a.envelope.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('derives a stable eventId when id is not a UUID', () => {
    const { raw, json } = fixture('legacy-note.json')
    const badId = { ...(json as Record<string, unknown>), id: 'not-a-uuid' }
    const a = normalizeEnvelope(badId, { rawEventJson: raw, receivedAt })
    expect(a.envelope.eventId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('falls back to metadata.timestamp, then receipt time, for createdAt', () => {
    const { raw, json } = fixture('legacy-location.json')
    const noCreatedAt = { ...(json as Record<string, unknown>) }
    delete noCreatedAt.createdAt
    const a = normalizeEnvelope(noCreatedAt, { rawEventJson: raw, receivedAt })
    expect(a.envelope.createdAt).toBe('2026-06-03T18:31:43.998Z')

    const noteRaw = fixture('legacy-note.json')
    const bare = { ...(noteRaw.json as Record<string, unknown>) }
    delete bare.createdAt
    const b = normalizeEnvelope(bare, { rawEventJson: noteRaw.raw, receivedAt })
    expect(b.envelope.createdAt).toBe('2026-07-02T09:00:00.000Z')
  })

  it('rejects payloads that are neither canonical nor legacy', () => {
    expect(() => normalizeEnvelope({ hello: 'world' }, { rawEventJson: '{}', receivedAt })).toThrow(/envelope/i)
    expect(() => normalizeEnvelope(null, { rawEventJson: 'null', receivedAt })).toThrow()
    expect(() => normalizeEnvelope({ id: 'x', type: 'teleport' }, { rawEventJson: '{}', receivedAt })).toThrow()
  })

  it('rejects a canonical-shaped envelope with invalid fields', () => {
    expect(() =>
      normalizeEnvelope(
        { schema: 1, eventId: 'not-a-uuid', type: 'note', createdAt: '2026-07-02T09:00:00.000Z' },
        { rawEventJson: '{}', receivedAt },
      ),
    ).toThrow(/invalid envelope/i)
  })

  it('normalizes the minimal legacy shape (no text, no metadata, no blob)', () => {
    const minimal = {
      id: 'A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D',
      type: 'sensorSnapshot',
      createdAt: '2026-06-03T19:00:00.000Z',
    }
    const { envelope, blob } = normalizeEnvelope(minimal, {
      rawEventJson: JSON.stringify(minimal),
      receivedAt,
    })
    expect(envelope.type).toBe('sensor_snapshot')
    expect(envelope.text).toBeNull()
    expect(envelope.meta).toEqual({})
    expect(blob).toBeUndefined()
  })

  it('ignores an unparseable metadata.timestamp', () => {
    const { raw, json } = fixture('legacy-note.json')
    const mangled: Record<string, unknown> = {
      ...(json as Record<string, unknown>),
      metadata: { timestamp: 'around lunchtime' },
    }
    delete mangled.createdAt
    const { envelope } = normalizeEnvelope(mangled, { rawEventJson: raw, receivedAt })
    expect(envelope.createdAt).toBe('2026-07-02T09:00:00.000Z')
  })
})

describe('canonical envelopes', () => {
  const canonical: Envelope = {
    schema: 1,
    eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
    type: 'trip_start',
    createdAt: '2026-07-04T16:00:00.000Z',
    tzOffsetMin: -420,
    tripId: '0197d2a6-1111-7222-8333-444455556666',
    streamSessionId: null,
    text: 'SF · Jul 2026',
    meta: {},
  }

  it('accepts and returns the canonical shape', () => {
    const { envelope, legacy } = normalizeEnvelope(canonical, { rawEventJson: JSON.stringify(canonical), receivedAt })
    expect(legacy).toBe(false)
    expect(envelope).toEqual(canonical)
  })

  describe('spell every event id in lower case', () => {
    const upper = canonical.eventId.toUpperCase()
    const TARGET = '0197d2a6-aaaa-4bbb-8ccc-0123456789ab'
    const normalized = (over: Partial<Envelope>) =>
      normalizeEnvelope({ ...canonical, ...over }, { rawEventJson: '', receivedAt }).envelope

    it('the id of the event itself', () => {
      expect(normalized({ eventId: upper })).toEqual(canonical)
    })

    it.each([
      ['the target of an event_edit', 'event_edit', 'targetEventId'],
      ['the target of an event_delete', 'event_delete', 'targetEventId'],
      ['the question of a bot_reply', 'bot_reply', 'replyTo'],
    ] as const)('%s', (_, type, key) => {
      const meta = { [key]: TARGET.toUpperCase(), note: 'KEPT AS SENT' }
      expect(normalized({ type, meta }).meta).toEqual({ [key]: TARGET, note: 'KEPT AS SENT' })
    })

    it('leaves a replyTo that is no UUID as it was sent', () => {
      expect(normalized({ type: 'bot_reply', meta: { replyTo: 'Q-17' } }).meta).toEqual({ replyTo: 'Q-17' })
    })

    it('leaves the payload it was given as it was', () => {
      const sent = { ...canonical, eventId: upper, type: 'event_delete', meta: { targetEventId: TARGET.toUpperCase() } }
      const before = structuredClone(sent)
      normalizeEnvelope(sent, { rawEventJson: '', receivedAt })
      expect(sent).toEqual(before)
    })
  })

  it('does not override an explicit null tripId with the active trip', () => {
    const { envelope } = normalizeEnvelope(
      { ...canonical, tripId: null },
      { rawEventJson: '', receivedAt, activeTripId: 'active-trip' },
    )
    expect(envelope.tripId).toBeNull()
  })

  it('reads canonical lat/lon meta through geoOf', () => {
    const withGeo = { ...canonical, type: 'location' as const, meta: { lat: 37.7, lon: -122.4, hAcc: 5 } }
    const { envelope } = normalizeEnvelope(withGeo, { rawEventJson: '', receivedAt })
    expect(geoOf(envelope)).toEqual({ lat: 37.7, lon: -122.4, alt: undefined, hAcc: 5 })
  })

  it('reads a self-located note through geoOf — canonical meta keys', () => {
    // Content events may carry their own fix ("Include Location", PRD §3.3):
    // geoOf is type-agnostic, so a note with coords is a :Geo like a workout.
    const note = {
      ...canonical,
      type: 'note' as const,
      text: 'geotagged note',
      meta: { characterCount: 14, lat: 37.7, lon: -122.4, hAcc: 5 },
    }
    const { envelope } = normalizeEnvelope(note, { rawEventJson: '', receivedAt })
    expect(geoOf(envelope)).toEqual({ lat: 37.7, lon: -122.4, alt: undefined, hAcc: 5 })
  })

  it('reads a self-located note through geoOf — legacy CoreLocation meta keys (what the app writes)', () => {
    const note = {
      ...canonical,
      type: 'note' as const,
      text: 'geotagged note',
      meta: {
        characterCount: 14,
        latitude: 37.7,
        longitude: -122.4,
        horizontalAccuracy: 5,
        altitude: 16.2,
      },
    }
    const { envelope } = normalizeEnvelope(note, { rawEventJson: '', receivedAt })
    expect(geoOf(envelope)).toEqual({ lat: 37.7, lon: -122.4, alt: 16.2, hAcc: 5 })
  })
})

describe('attachment.uploadKey: a file already uploaded through POST /v1/uploads', () => {
  const video: Envelope = {
    schema: 1,
    eventId: '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
    type: 'video',
    createdAt: '2026-12-22T08:10:00.000Z',
    tzOffsetMin: -300,
    tripId: '0197d2a6-1111-7222-8333-444455556666',
    streamSessionId: null,
    text: 'Harbor at dusk',
    meta: { durationSeconds: 21.4 },
  }
  const uploadKey = `uploads/${video.eventId}/attachment.mp4`

  it('returns the reference beside the envelope and keeps it out of the envelope', () => {
    const { envelope, upload, legacy } = normalizeEnvelope(
      { ...video, attachment: { uploadKey } },
      { rawEventJson: '', receivedAt },
    )
    expect(legacy).toBe(false)
    expect(upload).toEqual({ uploadKey })
    // what reaches Kafka and the archive is the envelope alone
    expect(envelope).toEqual(video)
    expect(envelope).not.toHaveProperty('attachment')
  })

  it('returns no reference when the envelope has none', () => {
    const { upload } = normalizeEnvelope(video, { rawEventJson: '', receivedAt })
    expect(upload).toBeUndefined()
  })

  it('reads a null attachment as no reference', () => {
    const { envelope, upload } = normalizeEnvelope(
      { ...video, attachment: null },
      { rawEventJson: '', receivedAt },
    )
    expect(upload).toBeUndefined()
    expect(envelope).toEqual(video)
  })

  it.each([
    ['a string', 'uploads/x/attachment.mp4'],
    ['an object without uploadKey', {}],
    ['an empty uploadKey', { uploadKey: '' }],
    ['a non-string uploadKey', { uploadKey: 42 }],
    ['an uploadKey over 256 characters', { uploadKey: `uploads/${'a'.repeat(260)}` }],
  ])('rejects %s', (_label, attachment) => {
    const attempt = () =>
      normalizeEnvelope({ ...video, attachment }, { rawEventJson: '', receivedAt })
    expect(attempt).toThrow(EnvelopeError)
    expect(attempt).toThrow(/^invalid envelope: attachment/)
  })

  it('reports an invalid envelope before its attachment', () => {
    expect(() =>
      normalizeEnvelope(
        { ...video, eventId: 'not-a-uuid', attachment: {} },
        { rawEventJson: '', receivedAt },
      ),
    ).toThrow(/^invalid envelope: eventId/)
  })

  it('ignores an attachment member on a v0.1.0 payload', () => {
    const { raw, json } = fixture('legacy-photo.json')
    const before = normalizeEnvelope(json, { rawEventJson: raw, receivedAt })
    const after = normalizeEnvelope(
      { ...(json as Record<string, unknown>), attachment: { uploadKey } },
      { rawEventJson: raw, receivedAt },
    )
    expect(after.upload).toBeUndefined()
    expect(after).toEqual(before)
  })
})

describe('bot trigger (PRD §3.4)', () => {
  it.each([
    ['@bot what is this?', true],
    ['@BOT LOUD ASK', true],
    ['  @bot leading whitespace', true],
    ['email @bot mid-text', false],
    ['plain note', false],
    ['', false],
  ])('%j → %s', (text, expected) => {
    expect(isBotTrigger(text)).toBe(expected)
  })

  it('never fires for bot_reply events', () => {
    const reply: Envelope = {
      schema: 1,
      eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
      type: 'bot_reply',
      createdAt: '2026-07-04T16:00:00.000Z',
      tzOffsetMin: null,
      tripId: null,
      streamSessionId: null,
      text: '@bot yes I am recursive',
      meta: {},
    }
    expect(isBotEvent(reply)).toBe(false)
    expect(isBotEvent({ ...reply, type: 'note' })).toBe(true)
    expect(isBotEvent({ ...reply, type: 'event_edit' })).toBe(false)
  })
})

describe('imported events', () => {
  const { envelope } = normalizeEnvelope(fixture('legacy-note.json').json, {
    rawEventJson: fixture('legacy-note.json').raw,
    receivedAt,
  })
  it.each([
    [{}, false],
    [{ importedAt: '2026-07-02T09:00:00.000Z' }, true],
    [{ recalledAt: '2026-07-02T09:00:00.000Z' }, true],
  ])('%o → %s', (meta, expected) => {
    expect(isImported({ ...envelope, meta })).toBe(expected)
  })
})

describe('publish while live (PRD §9.3)', () => {
  const start: Envelope = {
    schema: 1,
    eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000001',
    type: 'trip_start',
    createdAt: '2026-07-04T16:00:00.000Z',
    tzOffsetMin: null,
    tripId: '0197d2a6-aaaa-4bbb-8ccc-0000000000aa',
    streamSessionId: null,
    text: 'Coast run',
    meta: {},
  }

  it.each<[CanonicalType, Record<string, JsonValue>, boolean]>([
    ['trip_start', { publishWhileLive: false }, true],
    ['trip_start', {}, false],
    ['trip_start', { publishWhileLive: true }, false],
    ['trip_start', { publishWhileLive: 'false' }, false],
    ['trip_start', { publishWhileLive: null }, false],
    ['trip_start', { publishWhileLive: 0 }, false],
    ['note', { publishWhileLive: false }, false],
    ['trip_end', { publishWhileLive: false }, false],
  ])('a %s with meta %o holds its page: %s', (type, meta, expected) => {
    expect(holdsPage({ ...start, type, meta })).toBe(expected)
  })

  const ended = { endedAt: '2026-07-05T16:00:00.000Z' }
  const released = { holdReleasedAt: '2026-07-04T18:00:00.000Z' }
  const deleted = { deletedAt: '2026-07-06T10:00:00.000Z' }
  it.each([
    [{ publishWhileLive: false }, true],
    [{ publishWhileLive: false, ...ended }, false],
    [{ publishWhileLive: false, ...released }, false],
    [{ publishWhileLive: false, ...ended, ...released }, false],
    [{}, false],
    [{ ...ended }, false],
    [{ ...released }, false],
    [{ ...ended, ...released }, false],
  ])('STATE %o is held: %s', (state, expected) => {
    expect(isHeld(state)).toBe(expected)
  })

  it('reads a stored null as an absent field, so the trip stays held', () => {
    expect(isHeld({ publishWhileLive: false, endedAt: null, holdReleasedAt: null })).toBe(true)
  })

  it.each([
    [undefined, null],
    [{}, null],
    [{ visibility: 'visible' }, null],
    [{ visibility: 'hidden' }, 'hidden'],
    [{ publishWhileLive: false }, 'held'],
    [{ publishWhileLive: false, ...ended }, null],
    [{ visibility: 'hidden', publishWhileLive: false }, 'hidden'],
    [{ visibility: 'hidden', publishWhileLive: false, ...ended }, 'hidden'],
    [{ ...deleted }, 'deleted'],
    [{ ...deleted, visibility: 'hidden' }, 'deleted'],
    [{ ...deleted, visibility: 'visible' }, 'deleted'],
    [{ ...deleted, publishWhileLive: false }, 'deleted'],
    [{ ...deleted, publishWhileLive: false, ...ended, ...released }, 'deleted'],
    [{ deletedAt: null }, 'deleted'],
  ])('STATE %o is withheld from friends as %s', (state, expected) => {
    expect(withheldReason(state)).toBe(expected)
  })

  it('reads only the fields in TRIP_VISIBILITY_FIELDS, which readers project', () => {
    const read = new Set<string>()
    const recorded = (state: TripVisibilityState): TripVisibilityState =>
      new Proxy(state, {
        get(target, field) {
          read.add(String(field))
          return Reflect.get(target, field)
        },
      })
    for (const state of [
      {},
      { ...deleted },
      { visibility: 'hidden' },
      { publishWhileLive: false },
      { publishWhileLive: false, ...ended },
      { publishWhileLive: false, ...released },
    ]) {
      withheldReason(recorded(state))
      isHeld(recorded(state))
      tripStartStored(recorded(state))
    }
    expect([...read].sort()).toEqual([...TRIP_VISIBILITY_FIELDS].sort())
  })

  it.each([
    [undefined, false],
    [{}, false],
    [{ startedAt: null }, false],
    [{ ...ended }, false],
    [{ startedAt: '2026-07-04T16:00:00.000Z' }, true],
  ])('STATE %o has its trip_start stored: %s', (state, expected) => {
    expect(tripStartStored(state)).toBe(expected)
  })
})

describe('Day bucketing in trip-local time (PRD §6.1, acceptance §6.5)', () => {
  it('lands a late-evening PDT event on the local day', () => {
    // 05:30Z on the 4th is 22:30 PDT on the 3rd
    expect(localDayOf('2026-06-04T05:30:00.000Z', -420)).toBe('2026-06-03')
  })
  it('uses UTC when no offset is known', () => {
    expect(localDayOf('2026-06-04T05:30:00.000Z', null)).toBe('2026-06-04')
  })
  it('uses the fallback (trip) offset when the event has none', () => {
    expect(localDayOf('2026-06-04T05:30:00.000Z', null, -420)).toBe('2026-06-03')
  })
  it('handles positive offsets across midnight', () => {
    // 23:30Z on the 3rd is 01:00 on the 4th at UTC+1:30
    expect(localDayOf('2026-06-03T23:30:00.000Z', 90)).toBe('2026-06-04')
  })
})
