import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  resolveSecretEnv,
} from '@wos/shared'
import {
  createArchiveTripSource,
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createFallbackTripSource,
  createGraphTripSource,
  createS3ArchiveReader,
  createS3AssetStore,
  createS3WebWriter,
  type TripSource,
} from '@wos/publisher'
import { createDdbMarkerStore } from './markers.js'
import { createLivePublisherHandler, debounceSecFromEnv, type LivePublisherDeps } from './live.js'

const log = createLogger('live-publisher')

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

  const s3 = new S3Client({})
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  })

  const graphConfigured =
    env.WOS_GRAPH_URI !== undefined || env.WOS_NEPTUNE_ENDPOINT !== undefined
  let source: TripSource | undefined
  if (graphConfigured) {
    source = createGraphTripSource(createGraphClient(graphConfigFromEnv(env)))
  }
  if (env.WOS_ARCHIVE_BUCKET) {
    const archive = createArchiveTripSource(createS3ArchiveReader(s3, env.WOS_ARCHIVE_BUCKET))
    source = source ? createFallbackTripSource(source, archive, log) : archive
  }
  if (!source) {
    throw new Error('set WOS_GRAPH_URI (graph) and/or WOS_ARCHIVE_BUCKET (S3 fallback)')
  }

  return {
    publish: {
      source,
      loadZones: createDdbZoneLoader(ddb, zonesTable),
      assets: createS3AssetStore({ s3, assetsBucket, webBucket, skipExisting: true, log }),
      writer: createS3WebWriter(s3, webBucket),
      // Takedown overlay (UNPUBLISH plan): hidden trips must never regenerate,
      // even from replayed/duplicate Kafka batches.
      loadVisibility: createDdbVisibilityLoader(ddb, ledgerTable),
      log,
    },
    markers: createDdbMarkerStore(ddb, ledgerTable),
    debounceSec: debounceSecFromEnv(env),
    log,
  }
}

let cached: ReturnType<typeof createLivePublisherHandler> | undefined

export const handler = async (event: unknown): Promise<void> => {
  // WOS_GRAPH_SECRET_ARN materializes into WOS_GRAPH_URI/USER/PASSWORD at cold
  // start (resolveSecretEnv) — depsFromEnv itself stays sync and env-driven.
  cached ??= createLivePublisherHandler(depsFromEnv(await resolveSecretEnv()))
  return cached(event)
}
