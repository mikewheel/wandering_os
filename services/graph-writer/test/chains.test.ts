import { describe, expect, it } from 'vitest'
import type { RunFn } from '@wos/shared'
import { unlinkNode } from '../src/chains.js'
import { chainNodeOf, includeEvent } from '../src/writer.js'
import { eid, makeEnvelope, standInAnswers } from './harness.js'

describe('an event taken out of the chains', () => {
  const TRIP = 'test-chains'
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 3, 18, minute)).toISOString()
  const fix = (n: number) =>
    makeEnvelope({ eventId: eid(n), type: 'location', tripId: TRIP, createdAt: at(n), meta: { lat: 37.7, lon: -122.4 + n / 1000 } })
  const note = (n: number) => makeEnvelope({ eventId: eid(n), tripId: TRIP, createdAt: at(n), text: 'n' })

  it.each([
    ['with a place: its neighbours by time are linked in NEXT and in TRACK', fix(4), [['NEXT', 3, 5], ['TRACK', 2, 6]]],
    ['without one: they are linked in NEXT', note(4), [['NEXT', 3, 5]]],
    ['the last one: nothing is linked', fix(9), []],
  ])('%s', async (_, taken, links) => {
    const rowsFor = standInAnswers()
    const linked: unknown[] = []
    const unlinked: unknown[] = []
    const run: RunFn = async (cypher, params) => {
      const link = /MERGE \(p\)-\[r:(NEXT|TRACK)\]->\(n\)/.exec(cypher)?.[1]
      if (link) linked.push([link, params!.predId, params!.newId])
      const own = /\(:Event \{eventId:\$eventId\}\)-\[r:(NEXT|TRACK)\]-\(:Event\) DELETE r/.exec(cypher)?.[1]
      if (own) unlinked.push([own, params!.eventId])
      return rowsFor(cypher, params)
    }
    for (const env of [fix(2), note(3), taken, note(5), fix(6)]) includeEvent(run, TRIP, env)
    await unlinkNode(run, TRIP, chainNodeOf(taken))
    expect(unlinked).toEqual([['NEXT', taken.eventId], ['TRACK', taken.eventId]])
    expect(linked).toEqual(links.map(([edge, from, to]) => [edge, eid(from as number), eid(to as number)]))
  })
})
