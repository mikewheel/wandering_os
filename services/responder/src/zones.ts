import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { zoneListSchema, type PrivacyZone } from '@wos/shared'

/** The owner's privacy zones. Malformed data throws: no reply is better than one built without the scrub. */
export function createDdbZoneLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): () => Promise<PrivacyZone[]> {
  return async () => {
    const result = await ddb.send(
      new GetCommand({ TableName: table, Key: { pk: 'OWNER', sk: 'ZONES' } }),
    )
    return zoneListSchema.parse({ zones: result.Item?.zones ?? [] }).zones
  }
}
