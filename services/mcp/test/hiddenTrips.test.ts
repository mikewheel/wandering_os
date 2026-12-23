import { describe, expect, it } from 'vitest'
import type { WithheldReason } from '@wos/shared'
import { hiddenTripsFor, mcpWithheldReason } from '../src/hiddenTrips.js'
import { ledgerOf } from './ledger.js'

const started = { startedAt: '2026-07-04T09:00:00.000Z' }
const ended = { endedAt: '2026-07-08T16:00:00.000Z' }
const deleted = { deletedAt: '2026-07-06T10:00:00.000Z' }

// STATE rows as the scan returns them, other attributes included
describe('mcpWithheldReason: why the server withholds a trip', () => {
  it.each<[Record<string, unknown>, WithheldReason | null]>([
    [{ ...started }, null],
    [{}, 'held'],
    [{ lastEventId: 'e1', count_Note: 1 }, 'held'],
    [{ publishWhileLive: false, ...started }, 'held'],
    [{ publishWhileLive: false, ...started, ...ended }, null],
    [{ visibility: 'hidden' }, 'hidden'],
    [{ visibility: 'hidden', ...started }, 'hidden'],
    [{ ...deleted }, 'deleted'],
    [{ ...deleted, visibility: 'hidden', ...started, ...ended }, 'deleted'],
  ])('%o is %s', (state, expected) => {
    expect(mcpWithheldReason(state)).toBe(expected)
  })
})

describe('hiddenTripsFor: who may see a withheld trip', () => {
  const ledger = ledgerOf([
    ['test-deleted-1', 'deleted'],
    ['test-hidden-1', 'hidden'],
    ['test-held-1', 'held'],
    ['test-open-1', null],
  ])

  it('the owner sees a held trip; hidden and deleted trips stay withheld from the owner too', async () => {
    await expect(hiddenTripsFor('owner', ledger).load()).resolves.toEqual(
      new Set(['test-deleted-1', 'test-hidden-1']),
    )
  })

  it.each(['friend', 'public', undefined] as const)(
    'role %s gets deleted, hidden and held trips withheld',
    async (role) => {
      await expect(hiddenTripsFor(role, ledger).load()).resolves.toEqual(
        new Set(['test-deleted-1', 'test-hidden-1', 'test-held-1']),
      )
    },
  )

  it.each(['friend', 'public', undefined] as const)(
    'role %s may see only the trips whose STATE row the rule shows as visible',
    async (role) => {
      // a trip with no row in the scan, such as one newer than the cached scan, is not among them
      await expect(hiddenTripsFor(role, ledger).visible?.()).resolves.toEqual(new Set(['test-open-1']))
    },
  )

  it('the owner may see a trip the scan does not know', () => {
    expect(hiddenTripsFor('owner', ledger).visible).toBeUndefined()
  })

  it.each(['owner', 'friend', 'public'] as const)(
    'role %s gets a reason added to the shared rule later withheld',
    async (role) => {
      // a reason this module does not know yet
      const later = ledgerOf([['test-later-1', 'expired' as WithheldReason]])
      await expect(hiddenTripsFor(role, later).load()).resolves.toEqual(new Set(['test-later-1']))
    },
  )
})
