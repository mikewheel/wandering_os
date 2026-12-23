import { describe, expect, it } from 'vitest'
import { reviseSnapshot, reviseStrays } from '../src/revisions.js'
import { buildSnapshotFromEnvelopes, strayEventsFromEnvelopes } from '../src/source.js'
import { comparable, ledgerOf, randomTrip } from './randomTrips.js'

/**
 * The publishers read a trip from a source that may be behind the ledger, and
 * lay the ledger's edits and deletes over what it gives. Whatever the source
 * has applied, the result is what it gives once it has applied all of them.
 * golden.int.test.ts checks the same against Neo4j.
 */

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1)

describe('edits and deletes laid over what a source gives', () => {
  it('give the trip as if captured that way, however many of them the source has applied', async () => {
    for (const seed of SEEDS) {
      const trip = randomTrip(seed, { tripId: `test-random-${seed}`, idBase: 0, archived: true })
      const { events, revisions } = trip
      const ledger = await ledgerOf(trip)
      const snapshotAfter = (applied: number) =>
        buildSnapshotFromEnvelopes(trip.tripId!, [...events, ...revisions.slice(0, applied)])
      const expected = snapshotAfter(revisions.length)
      for (let applied = 0; applied <= revisions.length; applied += 1) {
        const got = reviseSnapshot(snapshotAfter(applied), ledger)
        const run = `seed ${seed}, ${applied} of ${revisions.length} applied`
        expect(comparable(got), run).toEqual(comparable(expected))
        expect(got.trackMeters, run).toBeCloseTo(expected.trackMeters, 6)
      }
      expect(reviseSnapshot(expected, ledger), `seed ${seed}`).toEqual(expected)
    }
  })

  it('give the strays as if captured that way', async () => {
    for (const seed of SEEDS) {
      const strays = randomTrip(seed, { tripId: null, idBase: 0, archived: true })
      const { events, revisions } = strays
      const ledger = await ledgerOf(strays)
      const straysAfter = (applied: number) =>
        strayEventsFromEnvelopes([...events, ...revisions.slice(0, applied)])
      const expected = straysAfter(revisions.length)
      for (let applied = 0; applied <= revisions.length; applied += 1) {
        const run = `seed ${seed}, ${applied} of ${revisions.length} applied`
        expect(reviseStrays(straysAfter(applied), ledger), run).toEqual(expected)
      }
    }
  })
})
