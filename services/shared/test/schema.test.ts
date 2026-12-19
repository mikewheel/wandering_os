import { describe, expect, it } from 'vitest'
import { envelopeSchema, legacyEnvelopeSchema, CANONICAL_TYPES } from '../src/index.js'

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

  it('covers every PRD type plus the shipped-app extras', () => {
    for (const type of CANONICAL_TYPES) {
      // event_edit and event_delete need a target; revisions.test.ts covers the rest of their rules
      const meta = { targetEventId: base.eventId }
      expect(envelopeSchema.parse({ ...base, type, meta })).toBeTruthy()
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
