#!/usr/bin/env npx tsx
/**
 * just publish --trip <id> [--from-archive]
 *
 * Final-pass publisher CLI (PRD §9.2): thin wrapper over the same
 * `publishTrip` core the publisher λ and the live-publisher use. Graph
 * primary with S3-archive fallback — `--from-archive` skips the graph
 * entirely (publishing never requires it, §16.7 #5).
 *
 * Env: WOS_WEB_BUCKET, WOS_ASSETS_BUCKET, WOS_ZONES_TABLE (required);
 * WOS_GRAPH_URI/USER/PASSWORD or WOS_NEPTUNE_ENDPOINT (graph source);
 * WOS_ARCHIVE_BUCKET (fallback source); WOS_WEB_URL (pretty URL printing).
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  type GraphClient,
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
  publishTrip,
  tripPathFor,
  type TripSource,
} from '@wos/publisher'

const log = createLogger('publish-cli')

export interface PublishArgs {
  trip?: string
  fromArchive: boolean
}

/** Pure argv parsing — unit-tested. */
export function parseArgs(argv: string[]): PublishArgs {
  const result: PublishArgs = { fromArchive: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--trip') result.trip = argv[++i]
    else if (arg === '--from-archive') result.fromArchive = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

/** The published page URL — WOS_WEB_URL (CloudFront domain) when known. */
export function tripUrl(tripId: string, env: Record<string, string | undefined>): string {
  const base = env.WOS_WEB_URL?.replace(/\/+$/, '')
  return base
    ? `${base}/${tripPathFor(tripId)}`
    : `s3://${env.WOS_WEB_BUCKET}/${tripPathFor(tripId)} (set WOS_WEB_URL for the public URL)`
}

export async function publish(argv: string[]): Promise<void> {
  const args = parseArgs(argv)
  if (!args.trip) throw new Error('usage: just publish --trip <id> [--from-archive]')
  const env = process.env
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
    !args.fromArchive &&
    (env.WOS_GRAPH_URI !== undefined || env.WOS_NEPTUNE_ENDPOINT !== undefined)
  let graph: GraphClient | undefined
  let source: TripSource | undefined
  if (graphConfigured) {
    graph = createGraphClient(graphConfigFromEnv(env))
    source = createGraphTripSource(graph)
  }
  if (env.WOS_ARCHIVE_BUCKET) {
    const archive = createArchiveTripSource(createS3ArchiveReader(s3, env.WOS_ARCHIVE_BUCKET))
    source = source ? createFallbackTripSource(source, archive, log) : archive
  }
  if (!source) {
    throw new Error(
      args.fromArchive
        ? 'WOS_ARCHIVE_BUCKET is not set (required with --from-archive)'
        : 'set WOS_GRAPH_URI (graph) and/or WOS_ARCHIVE_BUCKET (S3 fallback)',
    )
  }

  try {
    const result = await publishTrip(args.trip, {
      source,
      loadZones: createDdbZoneLoader(ddb, zonesTable),
      // final pass re-encodes everything — re-publishing overwrites (§9.2)
      assets: createS3AssetStore({ s3, assetsBucket, webBucket, log }),
      writer: createS3WebWriter(s3, webBucket),
      // Takedown overlay (UNPUBLISH plan): a stray CLI publish of a hidden
      // trip re-hides instead of re-exposing. Optional so ledger-less local
      // setups keep working — the deployed λs always wire it.
      ...(env.WOS_LEDGER_TABLE
        ? { loadVisibility: createDdbVisibilityLoader(ddb, env.WOS_LEDGER_TABLE) }
        : {}),
      log,
    })
    if (result.status === 'hidden') {
      console.log(
        `NOT published: ${result.tripId} is hidden (unpublished). ` +
          `Removed ${result.deletedObjects} residual object(s). ` +
          `Re-publish from the phone (POST /v1/trips/${result.tripId}/publish) to un-hide.`,
      )
      return
    }
    console.log(
      `published ${result.tripId} (${result.status}): ` +
        `${result.stats.km} km · ${result.stats.days} day(s) · ${result.stats.events} events · ` +
        `${result.routePoints} route pts · ${result.assetsPublished} assets`,
    )
    console.log(`→ ${tripUrl(result.tripId, env)}`)
  } finally {
    await graph?.close()
  }
}

const invokedDirectly = process.argv[1]?.endsWith('publish.ts')
if (invokedDirectly) {
  publish(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
