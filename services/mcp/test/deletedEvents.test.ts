import { afterEach, describe, expect, it, vi } from 'vitest'
import { botReplyIdFor, type DeletedEvent } from '@wos/shared'
import { createDeletedEventSource } from '../src/deletedEvents.js'
import type { LedgerScan } from '../src/ledgerScan.js'
import { ledgerOf } from './ledger.js'

/**
 * How often the lookup of deleted events reads the graph, and what it does
 * when a read fails. Which nodes it finds runs against Neo4j in
 * server-deleted-events.int.test.ts.
 */

const TRIP = 'test-lookup-1'
const NOTE = '0197d2a6-0000-4000-8000-00000000000a'
const T = Date.parse('2026-08-20T15:00:00.000Z')

const deletedNote: DeletedEvent = { eventId: NOTE, tripId: TRIP }
const noteRow = { properties: { eventId: NOTE, type: 'note', t: T, text: 'gone' }, tripId: TRIP }
const noteNode = { eventId: NOTE, tripId: TRIP, properties: noteRow.properties }

const scanOf = (...deletedEvents: DeletedEvent[]): LedgerScan => ({ trips: new Map(), deletedEvents })

afterEach(() => vi.useRealTimers())

describe('createDeletedEventSource', () => {
  it('reads nothing from the graph while the ledger has no delete', async () => {
    const read = vi.fn()
    await expect(createDeletedEventSource({ read }, ledgerOf([[TRIP, null]])).load()).resolves.toEqual([])
    expect(read).not.toHaveBeenCalled()
  })

  it('looks each scan up once, however many calls use it', async () => {
    const read = vi.fn().mockResolvedValue([noteRow])
    let scan = scanOf(deletedNote)
    const source = createDeletedEventSource({ read }, { load: async () => scan })
    await expect(source.load()).resolves.toEqual([noteNode])
    await expect(source.load()).resolves.toEqual([noteNode])
    expect(read).toHaveBeenCalledTimes(1)

    // the next scan has the same deletes, and the graph-writer has applied them since
    scan = scanOf(deletedNote)
    read.mockResolvedValue([])
    await expect(source.load()).resolves.toEqual([])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('shares one lookup between calls that overlap', async () => {
    const pending: ((rows: Record<string, unknown>[]) => void)[] = []
    const read = vi.fn(() => new Promise<Record<string, unknown>[]>((resolve) => pending.push(resolve)))
    const source = createDeletedEventSource({ read }, ledgerOf([], [deletedNote]))
    const both = Promise.all([source.load(), source.load()])
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    pending[0]!([noteRow])
    await expect(both).resolves.toEqual([[noteNode], [noteNode]])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('fails with a failing lookup and keeps none of it: the next call looks again', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('no connection')).mockResolvedValue([noteRow])
    const source = createDeletedEventSource({ read }, ledgerOf([], [deletedNote]))
    await expect(source.load()).rejects.toThrow('no connection')
    await expect(source.load()).resolves.toEqual([noteNode])
  })

  it('fails with a failing ledger scan', async () => {
    const ledger = { load: async () => Promise.reject(new Error('throttled')) }
    const read = vi.fn()
    await expect(createDeletedEventSource({ read }, ledger).load()).rejects.toThrow('throttled')
    expect(read).not.toHaveBeenCalled()
  })

  it('gives up on a lookup that takes longer than 10 s, like every other query', async () => {
    vi.useFakeTimers()
    const read = vi.fn(() => new Promise<never>(() => {}))
    const load = createDeletedEventSource({ read }, ledgerOf([], [deletedNote])).load()
    const failed = expect(load).rejects.toThrow('graph query timed out after 10 s')
    await vi.advanceTimersByTimeAsync(10_000)
    await failed
  })

  it('looks for the replies to a deleted event, and for an id that an older archive object holds in capitals', async () => {
    const read = vi.fn().mockResolvedValue([])
    await createDeletedEventSource({ read }, ledgerOf([], [deletedNote])).load()
    const [, params] = read.mock.calls[0]! as [string, { deleted: string[]; ids: string[] }]
    expect(params.deleted).toEqual([NOTE, NOTE.toUpperCase()])
    expect(params.ids).toEqual([
      NOTE,
      NOTE.toUpperCase(),
      botReplyIdFor(NOTE),
      botReplyIdFor(NOTE.toUpperCase()),
    ])
  })

  it('asks for the stays only when a deleted event was a fix', async () => {
    const queriesFor = async (fields: Partial<DeletedEvent>, ...rows: Record<string, unknown>[]) => {
      const read = vi.fn().mockResolvedValueOnce(rows).mockResolvedValue([])
      await createDeletedEventSource({ read }, ledgerOf([], [{ ...deletedNote, ...fields }])).load()
      return read.mock.calls
    }
    const locatedRow = { ...noteRow, properties: { ...noteRow.properties, lat: 1, lon: 2 } }
    expect(await queriesFor({})).toHaveLength(1)
    expect(await queriesFor({ fixT: null }, locatedRow)).toHaveLength(1)
    expect(await queriesFor({ captureT: T }, noteRow)).toHaveLength(1)
    for (const calls of [await queriesFor({ fixT: T }), await queriesFor({ captureT: T }, locatedRow)]) {
      expect(calls).toHaveLength(2)
      expect(calls[1]![1]).toEqual({ trips: [TRIP] })
    }
  })
})
