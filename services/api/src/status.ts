import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

/** What the last check found. `/v1/health` returns it as is, so it holds no error text. */
export interface DependencyStatus {
  checkedAt: string
  kafka: boolean
  graph: boolean
  /** every Lambda that reads Kafka is enabled and polling */
  triggers: boolean
}

const STATUS_KEY = { pk: 'HEALTH', sk: 'DEPENDENCIES' }

export function createStatusStore(ddb: DynamoDBDocumentClient, table: string) {
  return {
    async save(status: DependencyStatus): Promise<void> {
      await ddb.send(new PutCommand({ TableName: table, Item: { ...STATUS_KEY, ...status } }))
    },
    async load(): Promise<DependencyStatus | null> {
      const { Item } = await ddb.send(new GetCommand({ TableName: table, Key: STATUS_KEY }))
      if (!Item) return null
      const { pk: _pk, sk: _sk, ...status } = Item
      return status as DependencyStatus
    },
  }
}
