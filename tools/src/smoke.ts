#!/usr/bin/env npx tsx
/**
 * Post-deploy smoke (PRD §15): POST a fixture event → poll the ledger until it
 * is BOTH `graphed` AND `archived` → optionally assert it via MCP get_event →
 * send a small file through an upload link and have produce attach it →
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

/** The API under test. Tests pass their own `fetch`. */
export interface ApiTarget {
  apiUrl: string
  token: string
  fetch?: typeof fetch
}

/** The file the upload check sends: 16 bytes that name their origin. */
export const SMOKE_UPLOAD = Buffer.from('wos smoke upload')

/** POST one event to /v1/produce the way the app does, as a multipart `event` part. */
export async function postEvent(target: ApiTarget, event: object): Promise<Response> {
  const boundary = `Boundary-${randomUUID()}`
  const body = [
    `--${boundary}\r\n`,
    'Content-Disposition: form-data; name="event"\r\n',
    'Content-Type: application/json\r\n\r\n',
    JSON.stringify(event),
    `\r\n--${boundary}--\r\n`,
  ].join('')
  return (target.fetch ?? fetch)(`${target.apiUrl}/v1/produce`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  })
}

/**
 * Ask /v1/uploads for a link and PUT the bytes to it, as the app does for an
 * attachment over 4 MB. S3 answers 200 only when the signature, the signed
 * length and the signed content type all hold. Returns the upload key.
 */
export async function uploadThroughLink(
  target: ApiTarget,
  eventId: string,
  bytes: Uint8Array,
): Promise<string> {
  const send = target.fetch ?? fetch
  const asked = await send(`${target.apiUrl}/v1/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      eventId,
      contentType: 'application/octet-stream',
      bytes: bytes.length,
    }),
  })
  if (asked.status !== 200) {
    throw new Error(`/v1/uploads returned ${asked.status}: ${await asked.text()}`)
  }
  const link = (await asked.json()) as {
    uploadKey: string
    url: string
    method: string
    headers: Record<string, string>
  }
  // The link is the credential, so the request carries its headers and no token.
  const put = await send(link.url, { method: link.method, headers: link.headers, body: bytes })
  if (put.status !== 200) {
    throw new Error(
      `PUT to the upload link returned ${put.status}: ${(await put.text()).slice(0, 300)}`,
    )
  }
  return link.uploadKey
}

/**
 * Post an event the ledger already holds once more, now naming its uploaded
 * file. Produce moves the file to its permanent key before it consults the
 * ledger, so 202 means it found the upload and copied it; `duplicate: true`
 * means nothing went to Kafka a second time.
 */
export async function checkPromotion(
  target: ApiTarget,
  event: Envelope,
  uploadKey: string,
): Promise<void> {
  const response = await postEvent(target, { ...event, attachment: { uploadKey } })
  const text = await response.text()
  if (response.status !== 202) {
    throw new Error(`produce with an upload reference returned ${response.status}: ${text}`)
  }
  if ((JSON.parse(text) as { duplicate?: boolean }).duplicate !== true) {
    throw new Error(`produce with an upload reference did not answer duplicate: ${text}`)
  }
}

/**
 * Post an event that names a file nobody uploaded. Produce answers 409
 * `upload_missing` before it stores anything, which shows it can tell a
 * missing object from one it may not read.
 */
export async function checkMissingUpload(target: ApiTarget): Promise<void> {
  const eventId = randomUUID()
  const response = await postEvent(target, {
    schema: 1,
    eventId,
    type: 'note',
    createdAt: new Date().toISOString(),
    tzOffsetMin: null,
    tripId: null,
    streamSessionId: null,
    text: 'wos smoke test — safe to delete',
    meta: { smoke: true },
    attachment: { uploadKey: `uploads/${eventId}/attachment.bin` },
  })
  const text = await response.text()
  let code: unknown
  try {
    code = (JSON.parse(text) as { code?: unknown }).code
  } catch {
    code = undefined
  }
  if (response.status !== 409 || code !== 'upload_missing') {
    throw new Error(
      `expected 409 upload_missing for a file that was never uploaded; produce returned ${response.status}: ${text.slice(0, 300)}`,
    )
  }
}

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

/** Whether an answer of MCP's `get_event` holds the event. The answer for a missing one names the id too. */
export function mcpReturned(body: string, eventId: string): boolean {
  try {
    const { result } = JSON.parse(body) as { result: { isError?: boolean; content: { text: string }[] } }
    if (result.isError) return false
    const { event } = JSON.parse(result.content[0]!.text) as { event: { eventId: string } }
    return event.eventId === eventId
  } catch {
    return false
  }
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
  const target: ApiTarget = { apiUrl, token }
  const produce = await postEvent(target, envelope)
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
    if (!response.ok || !mcpReturned(text, envelope.eventId)) {
      throw new Error(`MCP get_event failed (${response.status}): ${text.slice(0, 300)}`)
    }
    console.log('✓ MCP get_event sees the node')
  } else {
    console.log('· WOS_MCP_URL not set — skipping MCP assertion')
  }

  // 4. attachments over 4 MB: a file goes to S3 through an upload link, and
  //    produce attaches it. The event is in the ledger by now, so the second
  //    post reaches no consumer. Cleanup runs whether or not these pass.
  try {
    const uploadKey = await uploadThroughLink(target, envelope.eventId, SMOKE_UPLOAD)
    console.log('✓ S3 accepted a PUT to the upload link')
    await checkPromotion(target, envelope, uploadKey)
    console.log('✓ produce moved the upload to assets/')
    await checkMissingUpload(target)
    console.log('✓ produce answers 409 upload_missing for a file that was never uploaded')
  } finally {
    // 5. cleanup (best-effort) — ledger + graph + archive object. The deploy
    //    role has no rights on the assets bucket, so the 16-byte file stays at
    //    assets/<eventId>/attachment.bin.
    await cleanup({
      ddb,
      s3,
      ledgerTable,
      archiveBucket,
      eventId: envelope.eventId,
      createdAt: envelope.createdAt,
      s3EventKey: markers.s3EventKey,
    })
  }
  console.log('SMOKE OK')
}

// Only run when invoked directly (not when imported by the unit test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`SMOKE FAILED: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  })
}
