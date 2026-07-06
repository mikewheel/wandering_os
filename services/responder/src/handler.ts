import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import {
  createGraphClient,
  createLogger,
  decodeKafkaEvent,
  graphConfigFromEnv,
  parseEnvelopeRecord,
  resolveSecretEnv,
} from '@wos/shared'
import { DEFAULT_DAILY_CAP, createDdbDailyCap } from './cap.js'
import { createInboxAskedGaps, createReplyEmitter } from './emit.js'
import { createS3ImageFetcher } from './images.js'
import { createAnthropicProvider } from './provider.js'
import { respond, type ResponderPorts } from './respond.js'

const log = createLogger('responder')

/**
 * ESM consumer on wos.bot.jobs.v1, group wos-responder (PRD §5.3/§8). The job
 * payload is the asking envelope, §3.2 canonical. Poison records and any
 * mid-flight failure throw → ESM retry → DLT, with no partial reply emitted
 * (§8.2/§8.3: an Anthropic outage stalls nothing else).
 */
export function createResponderHandler(ports: ResponderPorts) {
  return async (event: unknown): Promise<void> => {
    const records = decodeKafkaEvent(event as Parameters<typeof decodeKafkaEvent>[0])
    for (const record of records) {
      const asking = parseEnvelopeRecord(record)
      const outcome = await respond(asking, ports)
      log.info('job processed', {
        eventId: asking.eventId,
        type: asking.type,
        tripId: asking.tripId,
        outcome,
        topic: record.topic,
        offset: record.offset,
      })
    }
  }
}

let cached: ResponderPorts | undefined

// Cold-start seam: the graph/Anthropic/owner-token secret ARNs resolve here,
// not at deploy time (resolveSecretEnv). A failed resolve leaves `cached`
// unset so the next invocation retries instead of caching a broken container.
const defaultPorts = async (): Promise<ResponderPorts> => {
  if (!cached) {
    const env = await resolveSecretEnv()
    const graph = createGraphClient(graphConfigFromEnv(env))
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    })
    const inboxTable = env.WOS_INBOX_TABLE ?? ''
    const cap = Number(env.WOS_BOT_DAILY_CAP ?? DEFAULT_DAILY_CAP)
    cached = {
      graphRead: graph.read,
      provider: createAnthropicProvider(env),
      fetchImage: createS3ImageFetcher(new S3Client({}), env.WOS_ASSETS_BUCKET ?? ''),
      reserveDailySlot: createDdbDailyCap(ddb, inboxTable, cap),
      listInboxAskedGaps: createInboxAskedGaps(ddb, inboxTable),
      emitReply: createReplyEmitter(ddb, {
        produceUrl: env.WOS_PRODUCE_URL ?? '',
        ownerToken: env.WOS_OWNER_TOKEN ?? '',
        inboxTable,
      }),
      loadZones: async () => {
        const table = env.WOS_ZONES_TABLE ?? ''
        const result = await ddb.send(
          new GetCommand({ TableName: table, Key: { pk: 'OWNER', sk: 'ZONES' } }),
        )
        return (result.Item?.zones ?? []) as import('@wos/shared').PrivacyZone[]
      },
    }
  }
  return cached
}

export const handler = async (event: unknown): Promise<void> =>
  createResponderHandler(await defaultPorts())(event)
