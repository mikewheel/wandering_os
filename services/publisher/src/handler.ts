import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  resolveSecretEnv,
} from '@wos/shared'
import {
  GRAPH_WAIT_MS,
  createArchiveTripSource,
  createFallbackTripSource,
  createGraphTripSource,
  type TripSource,
} from './source.js'
import { createS3AssetStore } from './assets.js'
import {
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createS3ArchiveReader,
  createS3WebWriter,
} from './aws.js'
import { publishTrip, type PublishOutcome, type PublishPorts } from './core.js'

const log = createLogger('publisher')

/**
 * The final-pass publisher λ (PRD §9.2): manual invoke with `{tripId}` — the
 * `just publish --trip <id>` CLI calls the same core directly. Graph primary,
 * S3-archive fallback, so publishing works with the graph paused (§16.7 #5).
 */
export function portsFromEnv(env: Record<string, string | undefined> = process.env): PublishPorts {
  const webBucket = env.WOS_WEB_BUCKET
  const assetsBucket = env.WOS_ASSETS_BUCKET
  const zonesTable = env.WOS_ZONES_TABLE
  if (!webBucket) throw new Error('WOS_WEB_BUCKET is not set')
  if (!assetsBucket) throw new Error('WOS_ASSETS_BUCKET is not set')
  // The zone scrub is a privacy layer — refuse to publish without the server copy.
  if (!zonesTable) throw new Error('WOS_ZONES_TABLE is not set (zone scrub is mandatory, PRD §4.6)')

  const s3 = new S3Client({})
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))

  const graphConfigured =
    env.WOS_GRAPH_URI !== undefined || env.WOS_NEPTUNE_ENDPOINT !== undefined
  const archiveBucket = env.WOS_ARCHIVE_BUCKET
  let source: TripSource | undefined
  if (graphConfigured) {
    const graph = createGraphClient(graphConfigFromEnv(env), { giveUpAfterMs: GRAPH_WAIT_MS })
    source = createGraphTripSource(graph)
  }
  if (archiveBucket) {
    const archive = createArchiveTripSource(createS3ArchiveReader(s3, archiveBucket))
    source = source ? createFallbackTripSource(source, archive, log) : archive
  }
  if (!source) {
    throw new Error('set WOS_GRAPH_URI (graph) and/or WOS_ARCHIVE_BUCKET (S3 fallback)')
  }

  return {
    source,
    loadZones: createDdbZoneLoader(ddb, zonesTable),
    assets: createS3AssetStore({ s3, assetsBucket, webBucket, log }),
    writer: createS3WebWriter(s3, webBucket),
    // Takedown overlay (UNPUBLISH plan): a hidden, held or deleted trip must
    // never publish, and stays off the homepage atlas (§9.7). The stack always
    // sets WOS_LEDGER_TABLE; the guard is optional only so ledger-less CLI
    // environments keep working.
    ...(env.WOS_LEDGER_TABLE
      ? {
          withheldReason: createDdbVisibilityLoader(ddb, env.WOS_LEDGER_TABLE),
          loadRevisions: createDdbRevisionStore(ddb, env.WOS_LEDGER_TABLE).list,
        }
      : {}),
    log,
  }
}

let cached: PublishPorts | undefined

export const handler = async (event: { tripId?: string }): Promise<PublishOutcome> => {
  const tripId = event.tripId
  if (!tripId) throw new Error('invoke with {"tripId": "<id>"}')
  // WOS_GRAPH_SECRET_ARN materializes into WOS_GRAPH_URI/USER/PASSWORD at cold
  // start (resolveSecretEnv) — portsFromEnv itself stays sync and env-driven.
  cached ??= portsFromEnv(await resolveSecretEnv())
  return publishTrip(tripId, cached)
}
