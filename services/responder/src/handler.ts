import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  createGraphClient,
  createLogger,
  decodeKafkaEvent,
  graphConfigFromEnv,
  parseEnvelopeRecord,
  resolveSecretEnv,
} from '@wos/shared'
import { DEFAULT_DAILY_CAP, createDdbCapNotice, createDdbDailyCap } from './cap.js'
import { createInboxAskedGaps, createReplyEmitter } from './emit.js'
import { createS3ImageFetcher } from './images.js'
import { createAnthropicProvider } from './provider.js'
import { respond, type ResponderPorts } from './respond.js'
import { createSignInGate } from './signin.js'
import { createDdbZoneLoader } from './zones.js'

const log = createLogger('responder')

/**
 * ESM consumer on wos.bot.jobs.v1, group wos-responder (PRD §5.3/§8). The job
 * payload is the asking envelope, §3.2 canonical. Poison records and any
 * mid-flight failure throw → ESM retry → DLT, with no partial reply emitted
 * (§8.2/§8.3: an Anthropic outage stalls nothing else).
 *
 * `confirmSignIn` runs first, on every invocation, an empty batch included. It
 * resolves once the container has confirmed its sign-in to Anthropic, and it
 * throws while the sign-in fails, so those invocations reserve no reply slot.
 */
export function createResponderHandler(ports: ResponderPorts, confirmSignIn: () => Promise<void>) {
  return async (event: unknown): Promise<void> => {
    await confirmSignIn()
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

interface Container {
  ports: ResponderPorts
  confirmSignIn: () => Promise<void>
}

let cached: Container | undefined

// Cold-start seam: the graph and owner-token secret ARNs resolve here, not at
// deploy time (resolveSecretEnv). A failed resolve leaves `cached` unset so the
// next invocation retries instead of caching a broken container. The provider
// is built first because it throws when a federation ID is missing, and
// nothing that holds a connection exists yet at that point.
const defaultContainer = async (): Promise<Container> => {
  if (!cached) {
    const env = await resolveSecretEnv()
    const provider = createAnthropicProvider(env)
    const graph = createGraphClient(graphConfigFromEnv(env))
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    })
    const inboxTable = env.WOS_INBOX_TABLE ?? ''
    const cap = Number(env.WOS_BOT_DAILY_CAP ?? DEFAULT_DAILY_CAP)
    cached = {
      confirmSignIn: createSignInGate(provider, log),
      ports: {
        graphRead: graph.read,
        provider,
        fetchImage: createS3ImageFetcher(new S3Client({}), env.WOS_ASSETS_BUCKET ?? ''),
        reserveDailySlot: createDdbDailyCap(ddb, inboxTable, cap),
        claimCapNotice: createDdbCapNotice(ddb, inboxTable),
        listInboxAskedGaps: createInboxAskedGaps(ddb, inboxTable),
        emitReply: createReplyEmitter(ddb, {
          produceUrl: env.WOS_PRODUCE_URL ?? '',
          ownerToken: env.WOS_OWNER_TOKEN ?? '',
          inboxTable,
        }),
        loadZones: createDdbZoneLoader(ddb, env.WOS_ZONES_TABLE ?? ''),
      },
    }
  }
  return cached
}

export const handler = async (event: unknown): Promise<void> => {
  const { ports, confirmSignIn } = await defaultContainer()
  return createResponderHandler(ports, confirmSignIn)(event)
}
