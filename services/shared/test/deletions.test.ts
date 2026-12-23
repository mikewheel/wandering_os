import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbDeletionCheck } from '../src/index.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const isDeleted = createDdbDeletionCheck(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'wos-ledger')

const NOTE = '0197D2A6-AAAA-4BBB-8CCC-DDDDEEEEFFFF'
const REPLY = '0197d2a6-bbbb-4bbb-8ccc-ddddeeeeffff'

/** Stores one row of the ledger. */
const store = (pk: string, sk: string, row: Record<string, unknown>) =>
  ddbMock.on(GetCommand, { TableName: 'wos-ledger', Key: { pk, sk } }).resolves({ Item: { pk, sk, ...row } })

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(GetCommand).resolves({})
})

describe('createDdbDeletionCheck', () => {
  it('finds nothing deleted in an empty ledger, with consistent reads', async () => {
    expect(await isDeleted('trip-1', NOTE, REPLY)).toBe(false)
    const reads = ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input)
    expect(reads.map((read) => [read.Key?.pk, read.Key?.sk])).toEqual([
      ['TRIP#trip-1', 'STATE'],
      ['REV#trip-1', NOTE.toLowerCase()],
      ['REV#trip-1', REPLY],
    ])
    expect(reads.every((read) => read.ConsistentRead)).toBe(true)
  })

  it('finds an event deleted by itself, whichever of the given ones it is', async () => {
    store('REV#trip-1', NOTE.toLowerCase(), { deletedAt: '2026-07-02T12:00:00.000Z' })
    expect(await isDeleted('trip-1', NOTE)).toBe(true)
    expect(await isDeleted('trip-1', REPLY, NOTE)).toBe(true)
    expect(await isDeleted('trip-1', REPLY)).toBe(false)
  })

  it('finds an event deleted with its whole trip', async () => {
    store('TRIP#trip-1', 'STATE', { deletedAt: '2026-07-02T12:00:00.000Z', visibility: 'hidden' })
    expect(await isDeleted('trip-1', NOTE)).toBe(true)
    expect(await isDeleted('trip-2', NOTE)).toBe(false)
  })

  it('takes an edited event and a hidden trip for what they are', async () => {
    store('REV#trip-1', NOTE.toLowerCase(), { text: 'new', editedAt: '2026-07-02T12:00:00.000Z' })
    store('TRIP#trip-1', 'STATE', { visibility: 'hidden' })
    expect(await isDeleted('trip-1', NOTE)).toBe(false)
  })

  it('looks for an event outside every trip among the untripped ones, and for no trip', async () => {
    store('REV#UNTRIPPED', NOTE.toLowerCase(), { deletedAt: '2026-07-02T12:00:00.000Z' })
    expect(await isDeleted(null, NOTE)).toBe(true)
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1)
  })
})
