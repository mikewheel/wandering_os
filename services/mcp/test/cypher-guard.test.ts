import { describe, expect, it, vi } from 'vitest'
import { guardCypher, timedRead, withTimeout } from '../src/cypher-guard.js'

describe('guardCypher denylist (§7.1)', () => {
  it.each([
    'CREATE (n:Evil)',
    'MATCH (n) merge (n)-[:X]->(n)',
    'MATCH (n) DELETE n',
    'MATCH (n) DeTaCh DELETE n',
    'MATCH (n) SET n.x = 1',
    'MATCH (n) REMOVE n.x',
    "CALL db.labels()",
    "LOAD CSV FROM 'file:///x' AS row RETURN row",
    'DROP INDEX foo',
  ])('rejects %s', (cypher) => {
    const result = guardCypher(cypher)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/read-only/i)
    }
  })

  it('names the offending verb in the friendly error', () => {
    const result = guardCypher('MATCH (n) SET n.x = 1')
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('SET') })
  })

  it.each([
    "MATCH (e:Event) WHERE e.text CONTAINS 'reset' RETURN e.text", // SET inside a word
    'MATCH (e:Event) RETURN e.createdAt', // CREATE inside a word
    'MATCH (n:Merged) RETURN n', // MERGE inside a word
    'MATCH (d:Day) WHERE d.recalled = true RETURN d', // CALL inside a word
    'MATCH (n) RETURN n.payload', // LOAD inside a word
    'MATCH (n:Dropped) RETURN n', // DROP inside a word
  ])('does not false-positive on %s', (cypher) => {
    expect(guardCypher(cypher).ok).toBe(true)
  })
})

describe('guardCypher LIMIT injection (§7.1)', () => {
  it('appends LIMIT 200 when absent', () => {
    const result = guardCypher('MATCH (n:Event) RETURN n.eventId')
    expect(result).toMatchObject({ ok: true, cypher: 'MATCH (n:Event) RETURN n.eventId LIMIT 200' })
  })

  it('strips a trailing semicolon before appending', () => {
    const result = guardCypher('MATCH (n:Event) RETURN n.eventId;')
    expect(result).toMatchObject({ ok: true, cypher: 'MATCH (n:Event) RETURN n.eventId LIMIT 200' })
  })

  it('leaves an existing LIMIT untouched (any case)', () => {
    for (const cypher of [
      'MATCH (n) RETURN n.eventId LIMIT 5',
      'MATCH (n) RETURN n.eventId limit 5',
      'MATCH (n) RETURN n.eventId LIMIT $n',
    ]) {
      expect(guardCypher(cypher)).toMatchObject({ ok: true, cypher })
    }
  })

  it('is naively satisfied by a mid-query LIMIT (documented, acceptable)', () => {
    const cypher = 'MATCH (n) WITH n LIMIT 5 RETURN n.eventId'
    expect(guardCypher(cypher)).toMatchObject({ ok: true, cypher })
  })
})

describe('withTimeout', () => {
  it('passes through resolution', async () => {
    await expect(withTimeout(Promise.resolve(7), 1000, 'nope')).resolves.toBe(7)
  })

  it('passes through rejection', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'nope')).rejects.toThrow('boom')
  })

  it('rejects with the friendly message when time runs out', async () => {
    vi.useFakeTimers()
    try {
      const pending = withTimeout(new Promise(() => {}), 10_000, 'query timed out after 10 s')
      const assertion = expect(pending).rejects.toThrow('query timed out after 10 s')
      await vi.advanceTimersByTimeAsync(10_001)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('timedRead', () => {
  it('passes the statement and its parameters to the graph, and the rows back', async () => {
    const read = vi.fn().mockResolvedValue([{ n: 1 }])
    await expect(timedRead({ read })('RETURN $n AS n', { n: 1 })).resolves.toEqual([{ n: 1 }])
    expect(read).toHaveBeenCalledWith('RETURN $n AS n', { n: 1 })
  })

  it('gives a query 10 s', async () => {
    vi.useFakeTimers()
    try {
      const pending = timedRead({ read: () => new Promise(() => {}) })('MATCH (n) RETURN n')
      const assertion = expect(pending).rejects.toThrow('graph query timed out after 10 s')
      await vi.advanceTimersByTimeAsync(10_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })
})
