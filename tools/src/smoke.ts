#!/usr/bin/env npx tsx
/**
 * Post-deploy smoke (PRD §15): POST a fixture event → poll the ledger to
 * `graphed` → optionally assert it via MCP get_event → cleanup. Run from CI's
 * deploy job (has AWS creds) or locally:
 *
 *   WOS_API_URL=https://… WOS_OWNER_TOKEN=… WOS_LEDGER_TABLE=… \
 *   [WOS_MCP_URL=… WOS_GRAPH_URI/USER/PASSWORD=…] npm run smoke -w tools
 */
import { randomUUID } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DeleteCommand, DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { createGraphClient, graphConfigFromEnv, type Envelope } from '@wos/shared'

const need = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function main(): Promise<void> {
  // Until the operator wires WOS_API_URL/WOS_OWNER_TOKEN/WOS_LEDGER_TABLE into
  // the repo's Actions vars/secrets, the post-deploy smoke can only skip —
  // loudly, so nobody mistakes a skip for a pass.
  const missing = ['WOS_API_URL', 'WOS_OWNER_TOKEN', 'WOS_LEDGER_TABLE'].filter(
    (name) => !process.env[name],
  )
  if (missing.length > 0) {
    console.log(`SMOKE SKIPPED — not wired yet (missing: ${missing.join(', ')}). See docs/GETTING_STARTED.md §9.`)
    return
  }
  const apiUrl = need('WOS_API_URL').replace(/\/$/, '')
  const token = need('WOS_OWNER_TOKEN')
  const ledgerTable = need('WOS_LEDGER_TABLE')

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

  // 2. poll the ledger until the graph-writer has marked it graphed. Field
  //    ownership (PRD §5.7): the produce pipeline owns `status` (which stays
  //    'produced'), the archiver owns `archivedAt`, and the graph-writer owns
  //    `graphedAt`. "Graphed" is the presence of graphedAt — no consumer ever
  //    sets status to 'graphed', so poll that marker, not status.
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const key = { pk: `EV#${envelope.eventId}`, sk: 'META' }
  let graphedAt: string | undefined
  let status: string | undefined
  let archivedAt: string | undefined
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const { Item } = await ddb.send(new GetCommand({ TableName: ledgerTable, Key: key }))
    graphedAt = Item?.graphedAt as string | undefined
    status = Item?.status as string | undefined
    archivedAt = Item?.archivedAt as string | undefined
    if (graphedAt) break
    await sleep(3000)
  }
  if (!graphedAt) {
    throw new Error(
      `ledger not graphed after 90 s (status=${status ?? 'missing'}, ` +
        `archivedAt=${archivedAt ?? 'none'}) — check consumer lag/DLT`,
    )
  }
  console.log('✓ ledger reached graphed')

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

  // 4. cleanup (best-effort)
  await ddb.send(new DeleteCommand({ TableName: ledgerTable, Key: key }))
  if (process.env.WOS_GRAPH_URI) {
    const graph = createGraphClient(graphConfigFromEnv())
    await graph.transaction(async (run) => {
      await run(`MATCH (e:Event {eventId:$id}) DETACH DELETE e`, { id: envelope.eventId })
    })
    await graph.close()
    console.log('✓ cleaned up ledger + graph')
  } else {
    console.log('· graph creds not set — smoke node left in place (meta.smoke=true)')
  }
  console.log('SMOKE OK')
}

main().catch((err) => {
  console.error(`SMOKE FAILED: ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
})
