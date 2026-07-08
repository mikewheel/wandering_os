#!/usr/bin/env npx tsx
/**
 * Post-deploy smoke (PRD §15): POST a fixture event → poll the ledger until it
 * is BOTH `graphed` AND `archived` → optionally assert it via MCP get_event →
 * clean up ALL of its writes (ledger row + graph node + S3 archive object).
 * Run from CI's deploy job (has AWS creds) or locally:
 *
 *   WOS_API_URL=https://… WOS_OWNER_TOKEN=… WOS_LEDGER_TABLE=… \
 *   WOS_ARCHIVE_BUCKET=… \
 *   [WOS_MCP_URL=… WOS_GRAPH_URI/USER/PASSWORD=…] npm run smoke -w tools
 */
import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DeleteCommand, DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { createGraphClient, graphConfigFromEnv, type Envelope } from '@wos/shared'

const need = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fallback archive key when the ledger row is missing `s3EventKey` (e.g. the
 * archiver stamped the row after we already read it). Source of truth:
 * services/archiver/src/handler.ts `archiveKeyFor` — keep these in lockstep:
 * events/{yyyy}/{mm}/{dd}/{eventId}/event.json, bucketed by the UTC capture date.
 */
export function archiveKeyFor(eventId: string, createdAt: string): string {
  const [yyyy, mm, dd] = createdAt.slice(0, 10).split('-')
  return `events/${yyyy}/${mm}/${dd}/${eventId}/event.json`
}

export interface LedgerMarkers {
  graphedAt?: string
  archivedAt?: string
  status?: string
  s3EventKey?: string
}

/**
 * Poll the ledger until the event is BOTH graphed AND archived, or the deadline
 * passes. Field ownership (PRD §5.7): the produce pipeline owns `status` (stays
 * 'produced'), the archiver owns `archivedAt`/`s3EventKey`, the graph-writer
 * owns `graphedAt`. Success = presence of BOTH graphedAt and archivedAt — the
 * archiver is a real assertion of the smoke, not an afterthought.
 */
export async function pollLedger(
  ddb: DynamoDBDocumentClient,
  ledgerTable: string,
  key: { pk: string; sk: string },
  opts: { timeoutMs?: number; intervalMs?: number; now?: () => number } = {},
): Promise<LedgerMarkers> {
  const now = opts.now ?? Date.now
  const timeoutMs = opts.timeoutMs ?? 90_000
  const intervalMs = opts.intervalMs ?? 3000
  const deadline = now() + timeoutMs
  let markers: LedgerMarkers = {}
  while (now() < deadline) {
    const { Item } = await ddb.send(new GetCommand({ TableName: ledgerTable, Key: key }))
    markers = {
      graphedAt: Item?.graphedAt as string | undefined,
      archivedAt: Item?.archivedAt as string | undefined,
      status: Item?.status as string | undefined,
      s3EventKey: Item?.s3EventKey as string | undefined,
    }
    if (markers.graphedAt && markers.archivedAt) return markers
    await sleep(intervalMs)
  }
  return markers
}

/**
 * Symmetric cleanup of every write the smoke made: ledger row + graph node + S3
 * archive object. Each step is best-effort — a cleanup failure logs but never
 * fails the smoke (matching the pre-existing graph-delete behaviour). The S3
 * delete keeps the permanent archive from silently accumulating smoke strays
 * that `just publish --atlas --from-archive` would otherwise dredge onto the
 * public homepage.
 */
export async function cleanup(
  deps: {
    ddb: DynamoDBDocumentClient
    s3: S3Client
    ledgerTable: string
    archiveBucket: string
    eventId: string
    createdAt: string
    s3EventKey?: string
  },
  log: { info: (m: string) => void; warn: (m: string) => void } = {
    info: (m) => console.log(m),
    warn: (m) => console.log(m),
  },
): Promise<void> {
  const key = { pk: `EV#${deps.eventId}`, sk: 'META' }
  await deps.ddb.send(new DeleteCommand({ TableName: deps.ledgerTable, Key: key }))

  if (process.env.WOS_GRAPH_URI) {
    const graph = createGraphClient(graphConfigFromEnv())
    await graph.transaction(async (run) => {
      await run(`MATCH (e:Event {eventId:$id}) DETACH DELETE e`, { id: deps.eventId })
    })
    await graph.close()
  } else if (process.env.WOS_MCP_URL) {
    // The MCP assertion just confirmed the node EXISTS in the graph, but with
    // no graph creds the DETACH DELETE above is skipped — the smoke node
    // persists (2026-07-08 incident: leaked `note` strays reached the public
    // atlas + MCP). A skipped delete must be loud, not silent.
    log.warn(
      '! graph node NOT deleted (WOS_GRAPH_URI unset) — smoke node persists in ' +
        'the graph; wire graph creds into the smoke env (WOS_GRAPH_SECRET_ARN or ' +
        'WOS_GRAPH_URI/USER/PASSWORD) so cleanup can DETACH DELETE it',
    )
  }

  // Delete our own archive object (falling back to the archiver's key scheme
  // when the ledger row never carried s3EventKey).
  const archiveKey = deps.s3EventKey ?? archiveKeyFor(deps.eventId, deps.createdAt)
  try {
    await deps.s3.send(
      new DeleteObjectCommand({ Bucket: deps.archiveBucket, Key: archiveKey }),
    )
    log.info('✓ cleaned up ledger + graph + archive object')
  } catch (err) {
    log.warn(
      `· archive object cleanup failed (best-effort) for ${archiveKey}: ` +
        `${err instanceof Error ? err.message : err}`,
    )
  }
}

async function main(): Promise<void> {
  // Until the operator wires WOS_API_URL/WOS_OWNER_TOKEN/WOS_LEDGER_TABLE/
  // WOS_ARCHIVE_BUCKET into the repo's Actions vars/secrets, the post-deploy
  // smoke can only skip — loudly, so nobody mistakes a skip for a pass.
  const missing = [
    'WOS_API_URL',
    'WOS_OWNER_TOKEN',
    'WOS_LEDGER_TABLE',
    'WOS_ARCHIVE_BUCKET',
  ].filter((name) => !process.env[name])
  if (missing.length > 0) {
    console.log(`SMOKE SKIPPED — not wired yet (missing: ${missing.join(', ')}). See docs/GETTING_STARTED.md §9.`)
    return
  }
  const apiUrl = need('WOS_API_URL').replace(/\/$/, '')
  const token = need('WOS_OWNER_TOKEN')
  const ledgerTable = need('WOS_LEDGER_TABLE')
  const archiveBucket = need('WOS_ARCHIVE_BUCKET')

  const envelope: Envelope = {
    schema: 1,
    eventId: randomUUID(),
    type: 'note',
    createdAt: new Date().toISOString(),
    tzOffsetMin: null,
    tripId: null,
    streamSessionId: null,
    text: 'wos smoke test — safe to delete',
    meta: { smoke: true },
  }

  // 1. produce
  const boundary = `Boundary-${randomUUID()}`
  const body = [
    `--${boundary}\r\n`,
    'Content-Disposition: form-data; name="event"\r\n',
    'Content-Type: application/json\r\n\r\n',
    JSON.stringify(envelope),
    `\r\n--${boundary}--\r\n`,
  ].join('')
  const produce = await fetch(`${apiUrl}/v1/produce`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  })
  if (produce.status !== 202) {
    throw new Error(`produce returned ${produce.status}: ${await produce.text()}`)
  }
  console.log(`✓ produced ${envelope.eventId}`)

  // 2. poll the ledger until the graph-writer has marked it graphed AND the
  //    archiver has marked it archived. Both are real end-to-end assertions —
  //    archival keeps the archiver covered by the smoke (PRD §15).
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const s3 = new S3Client({})
  const key = { pk: `EV#${envelope.eventId}`, sk: 'META' }
  const markers = await pollLedger(ddb, ledgerTable, key)
  if (!markers.graphedAt || !markers.archivedAt) {
    const missingMarkers = [
      markers.graphedAt ? null : 'graphedAt',
      markers.archivedAt ? null : 'archivedAt',
    ]
      .filter(Boolean)
      .join(' + ')
    throw new Error(
      `ledger not ready after 90 s — missing ${missingMarkers} ` +
        `(status=${markers.status ?? 'missing'}, graphedAt=${markers.graphedAt ?? 'none'}, ` +
        `archivedAt=${markers.archivedAt ?? 'none'}) — check consumer lag/DLT`,
    )
  }
  console.log('✓ ledger reached graphed + archived')

  // 3. optional MCP assertion
  const mcpUrl = process.env.WOS_MCP_URL
  if (mcpUrl) {
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_event', arguments: { eventId: envelope.eventId } },
      }),
    })
    const text = await response.text()
    if (!response.ok || !text.includes(envelope.eventId)) {
      throw new Error(`MCP get_event failed (${response.status}): ${text.slice(0, 300)}`)
    }
    console.log('✓ MCP get_event sees the node')
  } else {
    console.log('· WOS_MCP_URL not set — skipping MCP assertion')
  }

  // 4. cleanup (best-effort) — ledger + graph + archive object, symmetric with
  //    everything the smoke wrote.
  await cleanup({
    ddb,
    s3,
    ledgerTable,
    archiveBucket,
    eventId: envelope.eventId,
    createdAt: envelope.createdAt,
    s3EventKey: markers.s3EventKey,
  })
  console.log('SMOKE OK')
}

// Only run when invoked directly (not when imported by the unit test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`SMOKE FAILED: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  })
}
