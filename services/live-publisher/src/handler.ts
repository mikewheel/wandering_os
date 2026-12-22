import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  resolveSecretEnv,
  tripStartStored,
} from '@wos/shared'
import {
  createArchiveStraySource,
  createArchiveTripSource,
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createFallbackStraySource,
  createFallbackTripSource,
  createGraphStraySource,
  createGraphTripSource,
  createS3ArchiveReader,
  createS3AssetStore,
  createS3WebWriter,
  type StraySource,
  type TripSource,
} from '@wos/publisher'
import { createDdbMarkerStore } from './markers.js'
import {
  createLivePublisherHandler,
  debounceSecFromEnv,
  type InvocationContext,
  type LivePublisherDeps,
} from './live.js'

const log = createLogger('live-publisher')

/**
 * Whether a trip's `trip_start` is stored, by the shared `tripStartStored`
 * rule over its `TRIP#<id>/STATE` row. The produce function writes
 * `startedAt` before `trip_start` reaches Kafka, and a replay rebuilds it in
 * the graph-writer. A missing table counts as started, as in the visibility
 * loader; any other read failure throws.
 */
export function createDdbTripStartedLoader(
  ddb: DynamoDBDocumentClient,
  table: string,
): (tripId: string) => Promise<boolean> {
  return async (tripId) => {
    try {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `TRIP#${tripId}`, sk: 'STATE' },
          ConsistentRead: true,
          ProjectionExpression: 'startedAt',
        }),
      )
      return tripStartStored(Item)
    } catch (error) {
      if ((error as Error).name === 'ResourceNotFoundException') return true
      throw error
    }
  }
}

/**
 * ESM wiring (PRD §5.5/§9.3): same source composition as the final-pass
 * publisher — graph primary, S3 archive fallback — with `skipExisting` assets
 * (a live page re-renders every 45 s; re-encoding every photo every time
 * would be pure waste, and asset keys are eventId-addressed so existing
 * variants are already correct).
 */
export function depsFromEnv(
  env: Record<string, string | undefined> = process.env,
): LivePublisherDeps {
  const webBucket = env.WOS_WEB_BUCKET
  const assetsBucket = env.WOS_ASSETS_BUCKET
  const zonesTable = env.WOS_ZONES_TABLE
  const ledgerTable = env.WOS_LEDGER_TABLE
  if (!webBucket) throw new Error('WOS_WEB_BUCKET is not set')
  if (!assetsBucket) throw new Error('WOS_ASSETS_BUCKET is not set')
  if (!zonesTable) throw new Error('WOS_ZONES_TABLE is not set (zone scrub is mandatory, PRD §4.6)')
  if (!ledgerTable) throw new Error('WOS_LEDGER_TABLE is not set (debounce marker)')
  const distributionId = env.WOS_DISTRIBUTION_ID
  if (!distributionId) throw new Error('WOS_DISTRIBUTION_ID is not set (removing the files of deleted events from the CDN)')

  const s3 = new S3Client({})
  const cloudFront = new CloudFrontClient({})
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  })

  const graphConfigured =
    env.WOS_GRAPH_URI !== undefined || env.WOS_NEPTUNE_ENDPOINT !== undefined
  let source: TripSource | undefined
  let strays: StraySource | undefined
  if (graphConfigured) {
    const graph = createGraphClient(graphConfigFromEnv(env))
    source = createGraphTripSource(graph)
    strays = createGraphStraySource(graph)
  }
  if (env.WOS_ARCHIVE_BUCKET) {
    const reader = createS3ArchiveReader(s3, env.WOS_ARCHIVE_BUCKET)
    const archive = createArchiveTripSource(reader)
    const archiveStrays = createArchiveStraySource(reader)
    source = source ? createFallbackTripSource(source, archive, log) : archive
    strays = strays ? createFallbackStraySource(strays, archiveStrays, log) : archiveStrays
  }
  if (!source || !strays) {
    throw new Error('set WOS_GRAPH_URI (graph) and/or WOS_ARCHIVE_BUCKET (S3 fallback)')
  }

  return {
    publish: {
      source,
      loadZones: createDdbZoneLoader(ddb, zonesTable),
      assets: createS3AssetStore({ s3, assetsBucket, webBucket, skipExisting: true, log }),
      writer: createS3WebWriter(s3, webBucket),
      // Takedown overlay (UNPUBLISH plan): hidden, held and deleted trips
      // must never regenerate (even from replayed/duplicate Kafka batches) and
      // leave the atlas — absent fields/table = visible; a failing read throws
      // (fail closed).
      withheldReason: createDdbVisibilityLoader(ddb, ledgerTable),
      loadRevisions: createDdbRevisionStore(ddb, ledgerTable).list,
      log,
    },
    strays,
    markers: createDdbMarkerStore(ddb, ledgerTable),
    invalidate: async (path, reference) => {
      await cloudFront.send(
        new CreateInvalidationCommand({
          DistributionId: distributionId,
          InvalidationBatch: {
            CallerReference: reference,
            Paths: { Quantity: 1, Items: [path] },
          },
        }),
      )
    },
    debounceSec: debounceSecFromEnv(env),
    log,
    tripStarted: createDdbTripStartedLoader(ddb, ledgerTable),
  }
}

let cached: ReturnType<typeof createLivePublisherHandler> | undefined

/** Lambda entry point for both triggers: a Kafka batch and a tick of the schedule. */
export const handler = async (event: unknown, context?: InvocationContext): Promise<void> => {
  // WOS_GRAPH_SECRET_ARN materializes into WOS_GRAPH_URI/USER/PASSWORD at cold
  // start (resolveSecretEnv) — depsFromEnv itself stays sync and env-driven.
  cached ??= createLivePublisherHandler(depsFromEnv(await resolveSecretEnv()))
  return cached(event, context)
}
