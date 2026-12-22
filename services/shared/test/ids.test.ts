import { describe, expect, it } from 'vitest'
import { botReplyIdFor, uuidFromSha256, newSeq, isSeq } from '../src/index.js'

describe('botReplyIdFor', () => {
  it('never drifts: a delete of a question finds the replies already stored by this id', () => {
    expect(botReplyIdFor('0197d2a6-0000-4000-8000-000000000042')).toBe(
      'f57dd78c-df3f-817f-bdc9-cf42c211e80a',
    )
  })
})

describe('uuidFromSha256 (deterministic idempotency keys, PRD §3.2/§10.1)', () => {
  it('is deterministic and input-sensitive', () => {
    expect(uuidFromSha256('hello')).toBe(uuidFromSha256('hello'))
    expect(uuidFromSha256('hello')).not.toBe(uuidFromSha256('hello!'))
    expect(uuidFromSha256(new TextEncoder().encode('hello'))).toBe(uuidFromSha256('hello'))
  })

  it('emits RFC 9562 v8 shape with a valid variant', () => {
    expect(uuidFromSha256('anything')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })

  it('never drifts (golden pin — replays and photo re-imports depend on this)', () => {
    expect(uuidFromSha256('wandering-os')).toBe('78b1f89e-e9d8-81fe-b37e-1a561e6c4e02')
  })
})

describe('seq ULIDs (PRD §3.4)', () => {
  it('emits 26-char Crockford base32', () => {
    const seq = newSeq()
    expect(seq).toHaveLength(26)
    expect(isSeq(seq)).toBe(true)
  })

  it('sorts by time', () => {
    const early = newSeq(1_000_000_000_000)
    const late = newSeq(2_000_000_000_000)
    expect(late > early).toBe(true)
  })

  it('validates cursors defensively', () => {
    expect(isSeq('not a ulid')).toBe(false)
    expect(isSeq('')).toBe(false)
    expect(isSeq('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true)
    // I, L, O, U are excluded from Crockford base32
    expect(isSeq('01ARZ3NDEKTSV4RRFFQ69G5FAI')).toBe(false)
  })
})
