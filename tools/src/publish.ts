#!/usr/bin/env npx tsx
/**
 * just publish --trip <id> [--from-archive]
 * just publish --atlas [--from-archive]
 *
 * Final-pass publisher CLI (PRD §9.2): thin wrapper over the same
 * `publishTrip` core the publisher λ and the live-publisher use. Graph
 * primary with S3-archive fallback — `--from-archive` skips the graph
 * entirely (publishing never requires it, §16.7 #5).
 *
 * `--atlas` (PRD §9.7) force-rebuilds the FULL homepage atlas — every
 * visible trip plus every untripped stray — for the one-time backfill of
 * data published before the atlas existed (per-trip publishes and the
 * live-publisher keep it current afterwards). A trip whose trip_start has not
 * arrived is left out until it has been published.
 *
 * Env: WOS_WEB_BUCKET, WOS_ASSETS_BUCKET, WOS_ZONES_TABLE (required);
 * WOS_GRAPH_URI/USER/PASSWORD or WOS_NEPTUNE_ENDPOINT (graph source);
 * WOS_ARCHIVE_BUCKET (fallback source); WOS_LEDGER_TABLE (hidden, held,
 * deleted and not yet started trips, edits and deletes; optional);
 * WOS_WEB_URL (pretty URL printing).
 */
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  createGraphClient,
  createLogger,
  graphConfigFromEnv,
  type GraphClient,
} from '@wos/shared'
import {
  GRAPH_WAIT_MS,
  createArchiveStraySource,
  createArchiveTripLister,
  createArchiveTripSource,
  createDdbTripStartedLoader,
  createDdbVisibilityLoader,
  createDdbZoneLoader,
  createFallbackStraySource,
  createFallbackTripLister,
  createFallbackTripSource,
  createGraphStraySource,
  createGraphTripLister,
  createGraphTripSource,
  createS3ArchiveReader,
  createS3AssetStore,
  createS3WebWriter,
  publishTrip,
  rebuildAtlas,
  tripPathFor,
  type HiddenTripResult,
  type StraySource,
  type TripLister,
  type TripSource,
} from '@wos/publisher'

const log = createLogger('publish-cli')

export interface PublishArgs {
  trip?: string
  fromArchive: boolean
  /** force-rebuild the full homepage atlas instead of publishing one trip */
  atlas: boolean
}

/** Pure argv parsing — unit-tested. */
export function parseArgs(argv: string[]): PublishArgs {
  const result: PublishArgs = { fromArchive: false, atlas: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--trip') result.trip = argv[++i]
    else if (arg === '--from-archive') result.fromArchive = true
    else if (arg === '--atlas') result.atlas = true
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

/** What the CLI prints when the ledger withholds the trip (UNPUBLISH plan, PRD §9.3). */
export function withheldMessage(
  result: Pick<HiddenTripResult, 'tripId' | 'reason' | 'deletedObjects'>,
): string {
  const { tripId, deletedObjects } = result
  const removed = `Removed ${deletedObjects} residual object(s).`
  switch (result.reason) {
    case 'held':
      return (
        `NOT published: ${tripId} is held until it ends, because it started with ` +
        `"Publish while live" off. ${removed} trip_end publishes it; ` +
        `POST /v1/trips/${tripId}/publish releases it now and it then publishes live.`
      )
    case 'hidden':
      return (
        `NOT published: ${tripId} is hidden (unpublished). ${removed} ` +
        `Re-publish from the phone (POST /v1/trips/${tripId}/publish) to un-hide.`
      )
    case 'deleted':
      return (
        `NOT published: ${tripId} was deleted by a trip_delete. ${removed} ` +
        'A deleted trip cannot be published again.'
      )
    default: {
      // A reason added to the shared rule fails to compile here until it has
      // its own message.
      const reason: never = result.reason
      return `NOT published: ${tripId} is withheld (${String(reason)}). ${removed}`
    }
  }
}

/** The atlas homepage URL — the site root renders it (PRD §9.7). */
export function atlasUrl(env: Record<string, string | undefined>): string {
  const base = env.WOS_WEB_URL?.replace(/\/+$/, '')
  return base
    ? `${base}/`
    : `s3://${env.WOS_WEB_BUCKET}/atlas/data.json (set WOS_WEB_URL for the public URL)`
}

export async function publish(argv: string[]): Promise<void> {
  const args = parseArgs(argv)
  if (!args.trip && !args.atlas) {
    throw new Error('usage: just publish --trip <id> [--from-archive] | just publish --atlas')
  }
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
  let strays: StraySource | undefined
  let trips: TripLister | undefined
  if (graphConfigured) {
    // With no archive to read instead, the graph gets the driver's full wait.
    const limits = env.WOS_ARCHIVE_BUCKET ? { giveUpAfterMs: GRAPH_WAIT_MS } : {}
    graph = createGraphClient(graphConfigFromEnv(env), limits)
    source = createGraphTripSource(graph)
    strays = createGraphStraySource(graph)
    trips = createGraphTripLister(graph)
  }
  if (env.WOS_ARCHIVE_BUCKET) {
    const reader = createS3ArchiveReader(s3, env.WOS_ARCHIVE_BUCKET)
    const archive = createArchiveTripSource(reader)
    const archiveStrays = createArchiveStraySource(reader)
    const archiveTrips = createArchiveTripLister(reader)
    source = source ? createFallbackTripSource(source, archive, log) : archive
    strays = strays ? createFallbackStraySource(strays, archiveStrays, log) : archiveStrays
    trips = trips ? createFallbackTripLister(trips, archiveTrips, log) : archiveTrips
  }
  if (!source || !strays || !trips) {
    throw new Error(
      args.fromArchive
        ? 'WOS_ARCHIVE_BUCKET is not set (required with --from-archive)'
        : 'set WOS_GRAPH_URI (graph) and/or WOS_ARCHIVE_BUCKET (S3 fallback)',
    )
  }

  const loadZones = createDdbZoneLoader(ddb, zonesTable)
  const writer = createS3WebWriter(s3, webBucket)
  // hidden, held and deleted trips (ledger visibility overlay) stay off the
  // atlas; no ledger table configured (or not created yet) means everything
  // is visible, but a FAILING read aborts the publish (fail closed — rerun
  // the command)
  const withheldReason = env.WOS_LEDGER_TABLE
    ? createDdbVisibilityLoader(ddb, env.WOS_LEDGER_TABLE)
    : undefined
  const tripStarted = env.WOS_LEDGER_TABLE
    ? createDdbTripStartedLoader(ddb, env.WOS_LEDGER_TABLE)
    : undefined
  const loadRevisions = env.WOS_LEDGER_TABLE
    ? createDdbRevisionStore(ddb, env.WOS_LEDGER_TABLE).list
    : undefined

  try {
    if (args.atlas) {
      const result = await rebuildAtlas({
        trips,
        source,
        strays,
        loadZones,
        // backfill re-encodes only strays that are missing — trip pages own
        // their photos and the atlas trip entries carry no asset references
        assets: createS3AssetStore({ s3, assetsBucket, webBucket, skipExisting: true, log }),
        writer,
        withheldReason,
        tripStarted,
        ...(loadRevisions ? { loadRevisions } : {}),
        log,
      })
      console.log(`atlas rebuilt: ${result.trips} trip(s) · ${result.strays} stray(s)`)
      console.log(`→ ${atlasUrl(env)}`)
      return
    }

    const result = await publishTrip(args.trip!, {
      source,
      loadZones,
      // final pass re-encodes everything — re-publishing overwrites (§9.2)
      assets: createS3AssetStore({ s3, assetsBucket, webBucket, log }),
      writer,
      // Takedown overlay (UNPUBLISH plan): a stray CLI publish of a hidden,
      // held or deleted trip re-hides (and removes it from the atlas) instead of
      // re-exposing. Optional so ledger-less local setups keep working — the
      // deployed λs always wire it.
      withheldReason,
      ...(loadRevisions ? { loadRevisions } : {}),
      log,
    })
    if (result.status === 'hidden') {
      console.log(withheldMessage(result))
      return
    }
    console.log(
      `published ${result.tripId} (${result.status}): ` +
        `${result.stats.km} km · ${result.stats.days} day(s) · ${result.stats.events} events · ` +
        `${result.routePoints} route pts · ${result.assetsPublished} assets · ` +
        `${result.mediaPublished} voice notes and videos`,
    )
    console.log(`→ ${tripUrl(result.tripId, env)}`)
  } finally {
    await graph?.close()
  }
}

const invokedDirectly = process.argv[1]?.endsWith('publish.ts')
if (invokedDirectly) {
  publish(process.argv.slice(2))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err)
      process.exitCode = 1
    })
    // The driver leaves the connection of a graph that never answered open, which keeps the process alive.
    .finally(() => setTimeout(() => process.exit(), 1_000).unref())
}
