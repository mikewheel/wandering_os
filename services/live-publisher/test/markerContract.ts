import { beforeEach, describe, expect, it } from 'vitest'
import { ATLAS_MARKER, type MarkerKey, type MarkerStore } from '../src/markers.js'
import type { LiveStatsRecord } from '../src/stats.js'

export interface MarkerHarness {
  store: MarkerStore
  /** Write a `PUBLISH` row directly, as code that knew no `rev` and no pending index did. */
  seed(pk: string, fields: Record<string, unknown>): Promise<void>
}

const TRIP: MarkerKey = { tripId: 'test-marker-1' }
const OTHER: MarkerKey = { tripId: 'test-marker-2' }

const at = (sec: number): string =>
  new Date(Date.parse('2026-07-02T16:00:00.000Z') + sec * 1000).toISOString()

const stats = (windowEnd: string, km: number): LiveStatsRecord => ({
  schema: 'live_stats.v1',
  tripId: 'test-marker-1',
  windowEnd,
  km,
})

/**
 * What the handler relies on from a marker store. The DynamoDB store and the
 * in-memory store both run these cases, so handler tests on the in-memory
 * store describe production behaviour.
 */
export function describeMarkerStore(name: string, setup: () => Promise<MarkerHarness>): void {
  describe(`marker store: ${name}`, () => {
    let store: MarkerStore
    let seed: MarkerHarness['seed']

    beforeEach(async () => {
      ;({ store, seed } = await setup())
    })

    it('reads nothing for a row that was never written', async () => {
      expect(await store.get(TRIP)).toBeUndefined()
      expect(await store.get(ATLAS_MARKER)).toBeUndefined()
      expect(await store.listPending()).toEqual([])
    })

    it('markPending keeps the time of the first skip and raises rev on every call', async () => {
      await store.markPending(TRIP, at(0))
      expect(await store.get(TRIP)).toEqual({ pendingSince: at(0), rev: 1 })

      await store.markPending(TRIP, at(30))
      expect(await store.get(TRIP)).toEqual({ pendingSince: at(0), rev: 2 })
      expect(await store.listPending()).toEqual([TRIP])
    })

    it('markPending leaves the published state in place and can record the trip end', async () => {
      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0), headEventId: 'e1' }, 0)
      await store.markPending(TRIP, at(10), { endedAt: at(5) })
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        headEventId: 'e1',
        endedAt: at(5),
        pendingSince: at(10),
        rev: 2,
      })
    })

    it('putIfUnchanged stores the state, clears the pending mark and raises rev', async () => {
      await store.markPending(TRIP, at(0))
      const claimed = await store.claimFlush(TRIP, at(120), 1)
      expect(claimed).toBe(2)

      const stored = await store.putIfUnchanged(
        TRIP,
        { lastPublishedAt: at(60), headEventId: 'e2', endedAt: at(50), stats: stats(at(40), 3.2) },
        2,
      )
      expect(stored).toBe(true)
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(60),
        headEventId: 'e2',
        endedAt: at(50),
        stats: stats(at(40), 3.2),
        rev: 3,
      })
      expect(await store.listPending()).toEqual([])
    })

    it('putIfUnchanged writes nothing when the row changed after it was read', async () => {
      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0) }, 0)
      await store.markPending(TRIP, at(10)) // another writer: rev 1 → 2

      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(20) }, 1)).toBe(false)
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        pendingSince: at(10),
        rev: 2,
      })
      expect(await store.listPending()).toEqual([TRIP])
    })

    it('putIfUnchanged can store a page that is still behind, listed as pending', async () => {
      const mark = { pendingSince: at(-30) }
      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0), headEventId: 'e1' }, 0, mark)).toBe(true)
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        headEventId: 'e1',
        pendingSince: at(-30),
        rev: 1,
      })
      expect(await store.listPending()).toEqual([TRIP])

      // a later skip keeps the time of the mark, and a tick can claim the row
      await store.markPending(TRIP, at(10))
      expect(await store.claimFlush(TRIP, at(120), 2)).toBe(3)
      expect(await store.get(TRIP)).toMatchObject({ pendingSince: at(-30), retryAt: at(120) })
    })

    it('putIfUnchanged can keep the claim of the tick that stores it, until a later rebuild clears both', async () => {
      await store.markPending(ATLAS_MARKER, at(-30))
      await store.claimFlush(ATLAS_MARKER, at(120), 1)

      const mark = { pendingSince: at(-30), retryAt: at(120) }
      expect(await store.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: at(60) }, 2, mark)).toBe(true)
      expect(await store.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: at(60), ...mark, rev: 3 })
      expect(await store.listPending()).toEqual([ATLAS_MARKER])

      expect(await store.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: at(120) }, 3)).toBe(true)
      expect(await store.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: at(120), rev: 4 })
      expect(await store.listPending()).toEqual([])
    })

    it('keeps the note that a page is from the archive until a rebuild makes the page current', async () => {
      const mark = { pendingSince: at(0), fromArchive: true }
      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0) }, 0, mark)).toBe(true)
      expect(await store.get(TRIP)).toEqual({ lastPublishedAt: at(0), ...mark, rev: 1 })

      // a skipped batch and the claim of a tick leave it in place
      await store.markPending(TRIP, at(10), { releaseClaim: true })
      expect(await store.claimFlush(TRIP, at(120), 2)).toBe(3)
      expect(await store.get(TRIP)).toEqual({ lastPublishedAt: at(0), ...mark, retryAt: at(120), rev: 3 })

      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(60) }, 3)).toBe(true)
      expect(await store.get(TRIP)).toEqual({ lastPublishedAt: at(60), rev: 4 })
    })

    it('markPending can note that a page is from the archive, after a lost marker write', async () => {
      await store.markPending(TRIP, at(0))
      await store.markPending(TRIP, at(10), { fromArchive: true, endedAt: at(5), releaseClaim: true })
      expect(await store.get(TRIP)).toEqual({
        pendingSince: at(0),
        fromArchive: true,
        endedAt: at(5),
        rev: 2,
      })

      // the page of a later rebuild can be the one on the site or not, so its lost write keeps the note
      await store.markPending(TRIP, at(20), { fromArchive: false })
      expect(await store.get(TRIP)).toMatchObject({ fromArchive: true, rev: 3 })
    })

    it('putIfUnchanged that finds the row changed stores no mark either', async () => {
      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0) }, 0)
      const mark = { pendingSince: at(20), retryAt: at(120) }
      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(20) }, 0, mark)).toBe(false)
      expect(await store.get(TRIP)).toEqual({ lastPublishedAt: at(0), rev: 1 })
      expect(await store.listPending()).toEqual([])
    })

    it('putIfUnchanged creates a row once: a second writer that also read none loses', async () => {
      expect(await store.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: at(0) }, 0)).toBe(true)
      expect(await store.putIfUnchanged(ATLAS_MARKER, { lastPublishedAt: at(1) }, 0)).toBe(false)
      expect(await store.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: at(0), rev: 1 })
    })

    it('putIfUnchanged does not recreate a row that was deleted after it was read', async () => {
      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0) }, 4)).toBe(false)
      expect(await store.get(TRIP)).toBeUndefined()
    })

    it('claimFlush sets retryAt and keeps the mark; a stale rev claims nothing', async () => {
      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0), headEventId: 'e1' }, 0)
      await store.markPending(TRIP, at(10))

      expect(await store.claimFlush(TRIP, at(120), 1)).toBe(false)
      expect((await store.get(TRIP))?.retryAt).toBeUndefined()

      expect(await store.claimFlush(TRIP, at(120), 2)).toBe(3)
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        headEventId: 'e1',
        pendingSince: at(10),
        retryAt: at(120),
        rev: 3,
      })
      expect(await store.listPending()).toEqual([TRIP])
    })

    it('markPending can give up a claim: retryAt goes and the mark stays', async () => {
      await store.markPending(TRIP, at(10))
      await store.claimFlush(TRIP, at(120), 1)

      await store.markPending(TRIP, at(20)) // a writer that holds no claim leaves it in force
      expect((await store.get(TRIP))?.retryAt).toBe(at(120))

      await store.markPending(TRIP, at(30), { releaseClaim: true })
      expect(await store.get(TRIP)).toEqual({ pendingSince: at(10), rev: 4 })
      expect(await store.listPending()).toEqual([TRIP])

      // a row that carries no claim is marked all the same
      await store.markPending(ATLAS_MARKER, at(40), { releaseClaim: true })
      expect(await store.get(ATLAS_MARKER)).toEqual({ pendingSince: at(40), rev: 1 })
    })

    it('mergeStats keeps the newest window and raises rev only when it stores one', async () => {
      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(0) }, 0)

      await store.mergeStats('test-marker-1', stats(at(60), 1.5))
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        stats: stats(at(60), 1.5),
        rev: 2,
      })

      await store.mergeStats('test-marker-1', stats(at(30), 0.9)) // older window
      await store.mergeStats('test-marker-1', stats(at(60), 9.9)) // same window again
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(0),
        stats: stats(at(60), 1.5),
        rev: 2,
      })

      // a rebuild that read the row before the merge must not write over it
      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(70) }, 1)).toBe(false)
    })

    it('reads a row written before rev existed as revision zero', async () => {
      await seed('TRIP#test-marker-1', { lastPublishedAt: at(0), headEventId: 'e1' })
      expect(await store.get(TRIP)).toEqual({ lastPublishedAt: at(0), headEventId: 'e1' })

      expect(await store.putIfUnchanged(TRIP, { lastPublishedAt: at(60), headEventId: 'e2' }, 0)).toBe(
        true,
      )
      expect(await store.get(TRIP)).toEqual({
        lastPublishedAt: at(60),
        headEventId: 'e2',
        rev: 1,
      })
    })

    it('a row left pending without the index keys is not listed until it is marked again', async () => {
      await seed('ATLAS', { lastPublishedAt: at(0), pendingSince: at(10) })
      expect(await store.get(ATLAS_MARKER)).toEqual({ lastPublishedAt: at(0), pendingSince: at(10) })
      expect(await store.listPending()).toEqual([])

      await store.markPending(ATLAS_MARKER, at(20))
      expect(await store.get(ATLAS_MARKER)).toEqual({
        lastPublishedAt: at(0),
        pendingSince: at(10),
        rev: 1,
      })
      expect(await store.listPending()).toEqual([ATLAS_MARKER])
    })

    it('lists the homepage marker and every pending trip, and nothing that is not pending', async () => {
      await store.markPending(OTHER, at(0))
      await store.markPending(TRIP, at(1))
      await store.markPending(ATLAS_MARKER, at(2))
      await store.putIfUnchanged({ tripId: 'test-marker-3' }, { lastPublishedAt: at(3) }, 0)
      expect(await store.listPending()).toEqual([ATLAS_MARKER, TRIP, OTHER])

      await store.putIfUnchanged(TRIP, { lastPublishedAt: at(4) }, 1)
      expect(await store.listPending()).toEqual([ATLAS_MARKER, OTHER])
    })

    it('keeps a trip named like the homepage marker apart from it', async () => {
      const lookalike: MarkerKey = { tripId: 'ATLAS' }
      await store.markPending(lookalike, at(0))
      expect(await store.get(ATLAS_MARKER)).toBeUndefined()
      expect(await store.listPending()).toEqual([lookalike])
    })
  })
}
