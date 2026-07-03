import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

/** 30 replies/day (PRD §8.2). Overridable per-deploy via WOS_BOT_DAILY_CAP. */
export const DEFAULT_DAILY_CAP = 30

/** Counter items self-clean via the inbox table's TTL attribute. */
const COUNTER_TTL_DAYS = 2

/**
 * Reserve one reply slot for the (UTC) day via a conditional atomic counter —
 * the slot is taken *before* the model call so a crash-retry loop can never
 * exceed the spend cap. Returns false once the day is exhausted.
 */
export function createDdbDailyCap(
  ddb: DynamoDBDocumentClient,
  table: string,
  cap: number = DEFAULT_DAILY_CAP,
  now: () => Date = () => new Date(),
): (day: string) => Promise<boolean> {
  return async (day) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { pk: 'BOTCAP', sk: day },
          UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
          ConditionExpression: 'attribute_not_exists(#n) OR #n < :cap',
          ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':one': 1,
            ':cap': cap,
            ':ttl': Math.floor(now().getTime() / 1000) + COUNTER_TTL_DAYS * 86_400,
          },
        }),
      )
      return true
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false
      throw err
    }
  }
}
