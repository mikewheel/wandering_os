import { describe, expect, it } from 'vitest'
import { hashToken, mintToken, verifyToken, bearerFrom, type TokenEntry } from '../src/index.js'

describe('bearer tokens (PRD §16.8: 32-byte random, stored as SHA-256 hashes)', () => {
  const owner = mintToken()
  const friend = mintToken()
  const entries: TokenEntry[] = [
    { hash: hashToken(owner), role: 'owner', label: 'mike' },
    { hash: hashToken(friend), role: 'friend', label: 'pal' },
  ]

  it('mints urlsafe tokens with ≥ 32 bytes of entropy', () => {
    expect(owner).toMatch(/^[A-Za-z0-9_-]{43,}$/)
    expect(owner).not.toBe(friend)
  })

  it('verifies the right token to the right role', () => {
    expect(verifyToken(owner, entries)?.role).toBe('owner')
    expect(verifyToken(friend, entries)?.role).toBe('friend')
  })

  it('rejects wrong, empty, and missing tokens', () => {
    expect(verifyToken('nope', entries)).toBeNull()
    expect(verifyToken('', entries)).toBeNull()
    expect(verifyToken(undefined, entries)).toBeNull()
    expect(verifyToken(owner, [])).toBeNull()
  })

  it('survives malformed stored hashes without throwing', () => {
    expect(verifyToken(owner, [{ hash: 'zz-not-hex', role: 'friend' }])).toBeNull()
  })

  it('hashes are stable hex sha256', () => {
    expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('bearerFrom — header or ?token= fallback (PRD §7.1)', () => {
  it('extracts Authorization: Bearer', () => {
    expect(bearerFrom({ authorization: 'Bearer tok123' })).toBe('tok123')
    expect(bearerFrom({ Authorization: 'bearer tok123' })).toBe('tok123')
  })
  it('falls back to the token query param', () => {
    expect(bearerFrom({}, { token: 'q-tok' })).toBe('q-tok')
  })
  it('returns undefined when absent or malformed', () => {
    expect(bearerFrom({})).toBeUndefined()
    expect(bearerFrom({ authorization: 'Basic xyz' })).toBeUndefined()
  })
})
