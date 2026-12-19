import { beforeEach, describe, expect, it } from 'vitest'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { DEFAULT_DAILY_CAP, createDdbCapNotice, createDdbDailyCap } from '../src/cap.js'

const ddbMock = mockClient(DynamoDBDocumentClient)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

class ConditionalCheckFailedException extends Error {
  override name = 'ConditionalCheckFailedException'
}

describe('daily cap — atomic counter item (PRD §8.2: 30 replies/day)', () => {
  beforeEach(() => ddbMock.reset())

  it('reserves a slot with a conditional atomic increment', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    const reserve = createDdbDailyCap(ddb, 'wos-inbox')
    await expect(reserve('2026-07-02')).resolves.toBe(true)

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(input.TableName).toBe('wos-inbox')
    expect(input.Key).toEqual({ pk: 'BOTCAP', sk: '2026-07-02' })
    expect(input.ConditionExpression).toContain('< :cap')
    expect(input.ExpressionAttributeValues).toMatchObject({ ':one': 1, ':cap': DEFAULT_DAILY_CAP })
    expect(input.UpdateExpression).toContain('ADD')
  })

  it('returns false once the day is at the cap (condition fails)', async () => {
    ddbMock.on(UpdateCommand).rejects(new ConditionalCheckFailedException('cap'))
    const reserve = createDdbDailyCap(ddb, 'wos-inbox')
    await expect(reserve('2026-07-02')).resolves.toBe(false)
  })

  it('rethrows non-conditional failures (→ retry → DLT)', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('throttled'))
    const reserve = createDdbDailyCap(ddb, 'wos-inbox')
    await expect(reserve('2026-07-02')).rejects.toThrow('throttled')
  })

  it('honors a custom cap', async () => {
    ddbMock.on(UpdateCommand).resolves({})
    const reserve = createDdbDailyCap(ddb, 'wos-inbox', 5)
    await reserve('2026-07-02')
    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(input.ExpressionAttributeValues).toMatchObject({ ':cap': 5 })
  })
})

describe('cap notice: one reply per day', () => {
  beforeEach(() => ddbMock.reset())

  it('goes to the first question past the cap, and again to a retry of that question', async () => {
    ddbMock.on(UpdateCommand).resolves({ Attributes: { noticeFor: 'question-1' } })
    const claim = createDdbCapNotice(ddb, 'wos-inbox')
    await expect(claim('2026-07-02', 'question-1')).resolves.toBe(true)
    await expect(claim('2026-07-02', 'question-2')).resolves.toBe(false)

    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(input.Key).toEqual({ pk: 'BOTCAP', sk: '2026-07-02' })
    expect(input.UpdateExpression).toBe('SET noticeFor = if_not_exists(noticeFor, :eventId)')
    expect(input.ReturnValues).toBe('ALL_NEW')
  })
})
