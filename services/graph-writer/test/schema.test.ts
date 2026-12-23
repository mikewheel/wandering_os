import { describe, expect, it, vi } from 'vitest'
import type { GraphClient } from '@wos/shared'
import { ensureGraphRules } from '../src/schema.js'

const neo4jError = (code: string) => Object.assign(new Error(code), { code })

const fakeGraph = (run: (cypher: string) => Promise<[]>): GraphClient => ({
  read: run,
  transaction: async (fn) => fn(run),
  close: async () => {},
})

describe('ensureGraphRules', () => {
  it('asks for one unique id per event, trip and day, and can run again', async () => {
    const run = vi.fn(async (_cypher: string): Promise<[]> => [])
    await ensureGraphRules(fakeGraph(run), 'aura')
    const statements = run.mock.calls.map(([cypher]) => cypher)
    expect(statements).toHaveLength(3)
    for (const target of ['(n:Event) REQUIRE n.eventId', '(n:Trip) REQUIRE n.tripId', '(n:Day) REQUIRE n.key']) {
      expect(statements.some((s) => s.includes(target))).toBe(true)
    }
    for (const s of statements) expect(s).toMatch(/IF NOT EXISTS .* IS UNIQUE$/)
  })

  it('does nothing on Neptune, which has no constraints', async () => {
    const run = vi.fn(async (_cypher: string): Promise<[]> => [])
    await ensureGraphRules(fakeGraph(run), 'neptune')
    expect(run).not.toHaveBeenCalled()
  })

  it('reports a refused rule and still tries the others, so writes go on', async () => {
    const run = vi.fn(async (cypher: string): Promise<[]> => {
      if (cypher.includes(':Event')) throw neo4jError('Neo.DatabaseError.Schema.ConstraintCreationFailed')
      return []
    })
    const onError = vi.fn()
    await ensureGraphRules(fakeGraph(run), 'aura', onError)
    expect(run).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenCalledExactlyOnceWith('Event', expect.any(Error))
  })

  // the codes the driver gives a failed discovery, a lost connection and one it never got
  it.each(['ServiceUnavailable', 'SessionExpired', 'N/A'])('stops at the first rule when no server answers (%s)', async (code) => {
    const run = vi.fn(async (_cypher: string): Promise<[]> => {
      throw neo4jError(code)
    })
    const onError = vi.fn()
    await ensureGraphRules(fakeGraph(run), 'aura', onError)
    expect(run).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledExactlyOnceWith('Event', expect.objectContaining({ code }))
  })
})
