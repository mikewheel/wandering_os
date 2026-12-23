import {
  tripStartStored,
  withheldReason,
  type TripVisibilityState,
  type WithheldReason,
} from '@wos/shared'
import type { LedgerScanSource } from './ledgerScan.js'
import type { WosRole } from './server.js'

/**
 * Port for the takedown overlay (UNPUBLISH plan step 4): the set of tripIds
 * this caller may not see. Injected — like ZoneSource — so scrub/tool tests
 * never need DDB. The ledger is authoritative on purpose: a graph property
 * would not survive `just replay`. It covers whole trips; the deleted events
 * of the trips a caller may see come from the same scan of the ledger, through
 * `DeletedEventSource` (deletedEvents.ts).
 */
export interface HiddenTripSource {
  load(): Promise<Set<string>>
  /**
   * Friends and anonymous callers: the only trips they may see, those whose
   * STATE row the cached scan shows as visible. A trip outside the set, such
   * as one whose row the scan does not have yet, is withheld. Absent for the
   * owner. `createWosMcpServer` treats it as empty for any other role, an
   * absent role included, so a source without it withholds every trip.
   */
  visible?(): Promise<Set<string>>
}

/**
 * Why the MCP server withholds a trip, from a STATE row: the shared
 * `withheldReason`, and a trip whose `trip_start` is not stored yet counts as
 * held. Its events can reach the graph first, as when the outbox sends a
 * trip's fixes before its `trip_start`, and that `trip_start` can hold the
 * trip.
 */
export function mcpWithheldReason(state: TripVisibilityState): WithheldReason | null {
  return withheldReason(state) ?? (tripStartStored(state) ? null : 'held')
}

/**
 * The trips one caller may not see. A held trip is withheld from friends and
 * anonymous callers only, so the owner's own AI client keeps working during
 * the trip. Every other reason, `deleted`, `hidden` and any reason the shared
 * rule gains later, withholds the trip from every tier, the owner included.
 * Friends and anonymous callers see only the trips whose STATE row the scan
 * shows as visible, so a trip with no row in the cached scan is withheld from
 * them too. An absent role counts as the least-privileged tier.
 */
export function hiddenTripsFor(
  role: WosRole | undefined,
  ledger: LedgerScanSource,
): HiddenTripSource {
  const hidden: HiddenTripSource = {
    async load() {
      const ids = new Set<string>()
      for (const [tripId, reason] of (await ledger.load()).trips) {
        if (reason !== null && (reason !== 'held' || role !== 'owner')) ids.add(tripId)
      }
      return ids
    },
  }
  if (role === 'owner') return hidden
  return {
    ...hidden,
    async visible() {
      const ids = new Set<string>()
      for (const [tripId, reason] of (await ledger.load()).trips) {
        if (reason === null) ids.add(tripId)
      }
      return ids
    },
  }
}
