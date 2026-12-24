import { describe, expect, it } from 'vitest'
import {
  envelopeSchema,
  legacyEnvelopeSchema,
  uploadedAttachmentSchema,
  uploadRequestSchema,
  CANONICAL_TYPES,
} from '../src/index.js'

const base = {
  schema: 1,
  eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
  type: 'note',
  createdAt: '2026-07-02T12:00:00.000Z',
  tzOffsetMin: -420,
  tripId: null,
  streamSessionId: null,
  text: 'hello',
  meta: {},
}

describe('canonical envelope schema (PRD §3.2)', () => {
  it('parses a full envelope', () => {
    expect(envelopeSchema.parse(base)).toMatchObject({ type: 'note' })
  })

  it('keeps the spelling of an archived event id, which names its archive object, graph node and ledger row', () => {
    const eventId = base.eventId.toUpperCase()
    expect(envelopeSchema.parse({ ...base, eventId }).eventId).toBe(eventId)
  })

  it('covers every PRD type plus the shipped-app extras', () => {
    for (const type of CANONICAL_TYPES) {
      // event_edit and event_delete need a target; revisions.test.ts covers the rest of their rules
      const meta = { targetEventId: base.eventId }
      const envelope =
        type === 'trip_delete'
          ? { ...base, type, tripId: 'trip-1', text: null, meta: {} }
          : { ...base, type, meta }
      expect(envelopeSchema.parse(envelope)).toBeTruthy()
    }
    // the v0.1.0 app ships video + llm captures — back-compat keeps them first-class
    expect(CANONICAL_TYPES).toContain('video')
    expect(CANONICAL_TYPES).toContain('llm_exchange')
    expect(CANONICAL_TYPES).toContain('stay')
  })

  it('rejects unknown types, bad ids, bad schema versions', () => {
    expect(() => envelopeSchema.parse({ ...base, type: 'teleport' })).toThrow()
    expect(() => envelopeSchema.parse({ ...base, eventId: 'nope' })).toThrow()
    expect(() => envelopeSchema.parse({ ...base, schema: 2 })).toThrow()
    expect(() => envelopeSchema.parse({ ...base, createdAt: 'yesterday' })).toThrow()
  })

  it('accepts the version-8 ids derived with uuidFromSha256, as the app sends for workouts', () => {
    const workout = { ...base, type: 'workout', eventId: '99562b2c-918f-8728-9fba-32a6a0747d05' }
    expect(envelopeSchema.parse(workout).eventId).toBe(workout.eventId)
  })

  it('accepts nested meta values and optional server fields', () => {
    const parsed = envelopeSchema.parse({
      ...base,
      meta: { device: { model: 'iPhone13,3', nested: { deep: [1, 2, null] } }, lat: 1.5 },
      seq: '01J0000000000000000000000A'.slice(0, 26),
      receivedAt: '2026-07-02T12:00:01.000Z',
    })
    expect(parsed.meta.lat).toBe(1.5)
  })

  it('constrains tzOffsetMin to plausible UTC offsets', () => {
    expect(() => envelopeSchema.parse({ ...base, tzOffsetMin: -1000 })).toThrow()
    expect(() => envelopeSchema.parse({ ...base, tzOffsetMin: 3.5 })).toThrow()
    expect(envelopeSchema.parse({ ...base, tzOffsetMin: 840 })).toBeTruthy()
  })
})

describe('trip_delete', () => {
  const tripDelete = { ...base, type: 'trip_delete', tripId: 'trip-1', text: null, meta: {} }

  it('names its trip and carries nothing else', () => {
    expect(envelopeSchema.parse(tripDelete)).toMatchObject({ type: 'trip_delete', tripId: 'trip-1' })
    // text and meta may be left out, as for any event
    const { text: _text, meta: _meta, ...bare } = tripDelete
    expect(envelopeSchema.parse(bare)).toMatchObject({ text: null, meta: {} })
  })

  it.each([
    ['without a trip', { tripId: null }, /tripId: trip_delete needs tripId/],
    ['with text', { text: 'gone' }, /text: trip_delete carries no text/],
    ['with an empty text', { text: '' }, /text: trip_delete carries no text/],
    ['with meta', { meta: { device: { model: 'iPhone' } } }, /meta: trip_delete carries an empty meta/],
  ])('is refused %s', (_label, over, message) => {
    const result = envelopeSchema.safeParse({ ...tripDelete, ...over })
    expect(result.success).toBe(false)
    const issues = result.error!.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    expect(issues).toMatch(message)
  })
})

describe('uploaded attachment reference', () => {
  it('parses an upload key and drops other members', () => {
    expect(
      uploadedAttachmentSchema.parse({ uploadKey: 'uploads/x/attachment.mp4', bytes: 12 }),
    ).toEqual({ uploadKey: 'uploads/x/attachment.mp4' })
  })

  it('rejects an empty or missing upload key', () => {
    expect(() => uploadedAttachmentSchema.parse({ uploadKey: '' })).toThrow()
    expect(() => uploadedAttachmentSchema.parse({})).toThrow()
  })

  it('is not part of the envelope: envelopeSchema drops the attachment member', () => {
    const parsed = envelopeSchema.parse({ ...base, attachment: { uploadKey: 'uploads/x/attachment.mp4' } })
    expect(parsed).not.toHaveProperty('attachment')
  })
})

describe('upload request (the body of POST /v1/uploads)', () => {
  const request = { eventId: base.eventId, contentType: 'video/mp4', bytes: 48_211_234 }

  it('parses an event id, a content type and a size', () => {
    expect(uploadRequestSchema.parse(request)).toEqual(request)
  })

  it('spells the event id in lower case, as the event is stored', () => {
    expect(uploadRequestSchema.parse({ ...request, eventId: request.eventId.toUpperCase() })).toEqual(request)
  })

  it.each([
    ['an eventId that is not a UUID', { ...request, eventId: '../assets/x' }],
    ['an empty contentType', { ...request, contentType: '' }],
    ['bytes of 0', { ...request, bytes: 0 }],
    ['negative bytes', { ...request, bytes: -1 }],
    ['fractional bytes', { ...request, bytes: 1.5 }],
    ['bytes as a string', { ...request, bytes: '10' }],
  ])('rejects %s', (_label, body) => {
    expect(uploadRequestSchema.safeParse(body).success).toBe(false)
  })
})

describe('legacy envelope schema (v0.1.0 wire shape)', () => {
  it('parses the minimal legacy shape', () => {
    const parsed = legacyEnvelopeSchema.parse({
      id: 'E3B7A0F2-8C4D-4E5A-9B1C-2D3E4F5A6B7C',
      type: 'sensorSnapshot',
      createdAt: '2026-06-03T18:24:07.412Z',
    })
    expect(parsed.type).toBe('sensorSnapshot')
  })

  it('rejects unknown legacy types', () => {
    expect(() => legacyEnvelopeSchema.parse({ id: 'x', type: 'teleport' })).toThrow()
  })
})
