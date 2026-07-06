import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { createDdbWriterLedger } from '../src/ledger.js'

const ddbMock = mockClient(DynamoDBDocumentClient)

const makeLedger = () =>
  createDdbWriterLedger(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'wos-ledger')

beforeEach(() => {
  ddbMock.reset()
  ddbMock.on(UpdateCommand).resolves({})
})

/**
 * Same zombie-row hazard as the archiver's archivedAt stamp: the CI smoke
 * test deletes its fixture row the moment graphedAt appears, so a duplicate
 * Kafka delivery after that sees hasGraphed() === false, re-graphs the event,
 * and an unconditioned markGraphed would resurrect the row as a partial
 * pk/sk/graphedAt item.
 *
 * Dropping the stamp when the row is gone is replay-safe (§6.3):
 * `replay --reset` clears graphedAt with an unconditioned UpdateItem, which
 * (re)creates a missing row, so the conditioned stamp still lands on the
 * replay path. A row-less event replayed WITHOUT --reset is re-graphed every
 * pass, which is harmless — all graph writes are MERGEs (§6.2, splice
 * included) so node/edge state converges, and the only real row-deletion
 * path (the smoke fixture) is untripped: no spine, pointer, or count writes.
 */
describe('markGraphed zombie-row guard', () => {
  const conditionalCheckFailed = () =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it('conditions the stamp on the row still existing, so it never re-creates a deleted item', async () => {
    await makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001')
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.Key).toEqual({ pk: 'EV#0197d2a6-0000-4000-8000-000000000001', sk: 'META' })
    expect(update.ConditionExpression).toBe('attribute_exists(pk)')
  })

  it('drops the stamp when the row was already deleted', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionalCheckFailed())
    await expect(
      makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001'),
    ).resolves.toBeUndefined()
  })

  it('still throws on other ledger errors so the ESM retries the batch', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('provisioned throughput exceeded'))
    await expect(
      makeLedger().markGraphed('0197d2a6-0000-4000-8000-000000000001'),
    ).rejects.toThrow('provisioned throughput exceeded')
  })
})
