import type { DeletedEvent, WithheldReason } from '@wos/shared'
import type { DeletedEventSource } from '../src/deletedEvents.js'
import type { LedgerScanSource } from '../src/ledgerScan.js'

/** A ledger whose scan finds these trips, each with the reason it is withheld, and these deleted events. */
export const ledgerOf = (
  trips: [string, WithheldReason | null][],
  deletedEvents: DeletedEvent[] = [],
): LedgerScanSource => {
  const scan = { trips: new Map(trips), deletedEvents }
  return { load: async () => scan }
}

/** A graph that holds nothing the ledger has a delete for. */
export const noDeletes: DeletedEventSource = { load: async () => [] }
