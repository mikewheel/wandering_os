#!/usr/bin/env npx tsx
/**
 * just trace <id> [--since 7d] [--json]
 *
 * Follow one event through the logs. <id> is an event id, the API Gateway
 * request id of a `/v1/produce` call, or a trip id. The tool reads the event's
 * ledger row when WOS_LEDGER_TABLE is set, runs one Logs Insights query for
 * every line that names the id in the `Wos` log groups, a second for the
 * access-log line of the API request each of those lines names in
 * `requestId`, and a third for the Lambda invocations they ran in, then
 * prints the lines in order with the delay since the event was received.
 */
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  type ResultField,
} from '@aws-sdk/client-cloudwatch-logs'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { MAX_LINES, traceQueryCommands } from './trace-query.js'

export { MAX_LINES }

export interface TraceArgs {
  id: string
  /** Look back this far from now instead of from the ledger's receivedAt. */
  sinceMs?: number
  json: boolean
}

/** The log groups of every stack start with this. */
export const LOG_GROUP_PREFIX = 'Wos'
/** The HTTP API's access log group, in WosApiStack, starts with this. */
export const ACCESS_LOG_GROUP_PREFIX = 'WosApiStack-HttpAccessLogs'
/** Lambda log groups keep 30 days of lines. */
export const RETENTION_DAYS = 30
/** Most Lambda or API request ids one invocation or access-log query names. */
export const INVOCATIONS_PER_QUERY = 50

const LEAD_MS = 10 * 60_000
const DEFAULT_LOOKBACK_MS = 24 * 3_600_000
const DAY_MS = 86_400_000
const ID_RE = /^[A-Za-z0-9+/=_.:-]{6,128}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DURATION_RE = /^(\d+)([dhms])$/
const UNIT_MS = { d: DAY_MS, h: 3_600_000, m: 60_000, s: 1000 } as const
const USAGE = 'usage: just trace <eventId | requestId | tripId> [--since 7d] [--json]'

export function parseArgs(argv: string[]): TraceArgs {
  let id: string | undefined
  let sinceMs: number | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--json') {
      json = true
    } else if (arg === '--since') {
      const match = DURATION_RE.exec(argv[++i] ?? '')
      if (!match || Number(match[1]) === 0) {
        throw new Error('--since takes a duration such as 7d, 12h, 90m or 30s')
      }
      sinceMs = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}\n${USAGE}`)
    } else if (id === undefined) {
      id = arg
    } else {
      throw new Error(`one id at a time\n${USAGE}`)
    }
  }
  if (id === undefined) throw new Error(USAGE)
  if (!ID_RE.test(id)) {
    throw new Error('an id is 6 to 128 letters, digits and the characters + / = _ . : -')
  }
  // the services log event ids in lower case
  return { id: UUID_RE.test(id) ? id.toLowerCase() : id, sinceMs, json }
}

export interface TraceWindow {
  startMs: number
  endMs: number
}

/**
 * From `--since` back from now; else from 10 minutes before the ledger's
 * receivedAt to now; else the last 24 hours.
 */
export function traceWindow(nowMs: number, sinceMs?: number, receivedAt?: string): TraceWindow {
  if (sinceMs !== undefined) return { startMs: nowMs - sinceMs, endMs: nowMs }
  const received = receivedAt === undefined ? Number.NaN : Date.parse(receivedAt)
  if (!Number.isNaN(received)) return { startMs: received - LEAD_MS, endMs: nowMs }
  return { startMs: nowMs - DEFAULT_LOOKBACK_MS, endMs: nowMs }
}

const source = `SOURCE logGroups(namePrefix: ['${LOG_GROUP_PREFIX}'])`

/** Every line, in every `Wos` log group, whose text contains the id. */
export function eventQuery(id: string): string {
  if (!ID_RE.test(id)) throw new Error(`not an id: ${id}`)
  return [source, ...traceQueryCommands(`"${id}"`)].join('\n| ')
}

/** The REPORT line, and any timeout or crash, of each Lambda invocation. */
export function invocationQuery(lambdaRequestIds: string[]): string {
  const ids = lambdaRequestIds.filter((id) => UUID_RE.test(id))
  if (ids.length === 0) throw new Error('no Lambda request ids to look up')
  return [
    source,
    '| fields @timestamp, @log, @requestId, @type, @duration, @maxMemoryUsed, @initDuration, @message',
    `| filter @message like /${ids.join('|')}/ and (@type = "REPORT" or @message like "Task timed out" or @message like "Invoke Error" or @message like "Runtime exited")`,
    '| sort @timestamp asc',
    `| limit ${MAX_LINES}`,
  ].join('\n')
}

/** The access-log lines of the named API Gateway requests. */
export function accessLogQuery(apiRequestIds: string[]): string {
  const ids = apiRequestIds.filter((id) => ID_RE.test(id))
  if (ids.length === 0) throw new Error('no API request ids to look up')
  return [
    `SOURCE logGroups(namePrefix: ['${ACCESS_LOG_GROUP_PREFIX}'])`,
    '| fields @timestamp, @log, @requestId, @message',
    `| filter requestId in [${ids.map((id) => `"${id}"`).join(', ')}]`,
    '| sort @timestamp asc',
    `| limit ${MAX_LINES}`,
  ].join('\n')
}

/** One result row of a Logs Insights query: field name → value. */
export type QueryRow = Record<string, string>

export interface TraceLine {
  /** ISO time of the line */
  at: string
  component: string
  level: string
  msg: string
  fields: Record<string, unknown>
  /** Lambda request id of the invocation that wrote the line */
  invocation?: string
}

/** The component of the lines in WosApiStack's access log group, `HttpAccessLogs`. */
export const ACCESS_LOG_COMPONENT = 'api-access'

/** Service name from a log group name, such as `WosGraphStack-GraphWriterLogs5F7A1D23-…` → `graph-writer`. */
export function componentOf(logGroup: string): string {
  const name = logGroup.slice(logGroup.indexOf(':') + 1)
  const match = /^Wos[A-Za-z]*Stack-([A-Za-z]+?)Logs/.exec(name)
  if (!match) return name
  if (match[1] === 'HttpAccess') return ACCESS_LOG_COMPONENT
  return match[1]!.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/** "2026-12-21 23:54:20.854" (UTC, as Logs Insights writes it) → ISO. */
const isoOf = (timestamp: string): string => {
  const ms = Date.parse(`${timestamp.replace(' ', 'T')}Z`)
  return Number.isNaN(ms) ? timestamp : new Date(ms).toISOString()
}

/** The `<time> <request id> <LEVEL>` that Lambda puts before a console line or a timeout. */
const LAMBDA_PREFIX =
  /^\S+[\t ][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\t ](?:[A-Z]+\t)?/

const HIDDEN_FIELDS = new Set(['level', 'component', 'msg', 'time', 'stack'])

/**
 * An access-log line reads as its route and status, such as `POST /v1/produce 202`,
 * with the path in place of a route that matched none. API Gateway writes `-`
 * for a value it does not have, and those fields are left out.
 */
function accessLine(at: string, record: Record<string, unknown>): TraceLine {
  const text = (key: string): string | undefined =>
    typeof record[key] === 'string' && record[key] !== '-' ? record[key] : undefined
  const status = Number(text('status'))
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value !== '-' && !['routeKey', 'status', 'time'].includes(key)) fields[key] = value
  }
  const lambdaRequestId = text('lambdaRequestId')
  return {
    at,
    component: ACCESS_LOG_COMPONENT,
    level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
    msg: [text('routeKey') ?? text('path'), text('status')].filter(Boolean).join(' ') || '-',
    fields,
    // the function invocation that served the request
    invocation: lambdaRequestId && UUID_RE.test(lambdaRequestId) ? lambdaRequestId : undefined,
  }
}

/**
 * A query row as a trace line. A JSON line from the shared logger gives its
 * component, level, message and fields, and a line of the API access log its
 * route and status. Any other line, such as a runtime error, is shown as
 * written, under the component its log group names.
 */
export function parseLogRow(row: QueryRow): TraceLine {
  const message = (row['@message'] ?? '').trim()
  const group = row['@log'] ?? ''
  const at = isoOf(row['@timestamp'] ?? '')
  const invocation = row['@requestId'] || undefined
  const brace = message.indexOf('{')
  const text = (brace < 0 ? message : message.slice(0, brace)).replace(LAMBDA_PREFIX, '').trim()
  let parsed: unknown
  if (brace >= 0) {
    try {
      parsed = JSON.parse(message.slice(brace))
    } catch {
      parsed = undefined
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { at, component: componentOf(group), level: 'info', msg: message.replace(LAMBDA_PREFIX, ''), fields: {}, invocation }
  }
  const record = parsed as Record<string, unknown>
  if (componentOf(group) === ACCESS_LOG_COMPONENT) return accessLine(at, record)
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (!HIDDEN_FIELDS.has(key)) fields[key] = value
  }
  return {
    at,
    component: typeof record.component === 'string' ? record.component : componentOf(group),
    level: typeof record.level === 'string' ? record.level : 'info',
    msg: typeof record.msg === 'string' ? record.msg : text || '-',
    fields,
    invocation,
  }
}

export interface Invocation {
  durationMs?: number
  initMs?: number
  maxMemoryMb?: number
  timedOut?: boolean
  /** errorType of an `Invoke Error`, or `Invoke Error` */
  failed?: string
  runtimeExited?: boolean
}

const numberOf = (value: string | undefined): number | undefined => {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** What the REPORT, timeout and crash lines say about each invocation, by Lambda request id. */
export function parseInvocations(rows: QueryRow[]): Record<string, Invocation> {
  const invocations: Record<string, Invocation> = {}
  for (const row of rows) {
    const message = row['@message'] ?? ''
    const requestId = row['@requestId'] || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(message)?.[0]
    if (!requestId) continue
    const invocation = (invocations[requestId] ??= {})
    if (row['@type'] === 'REPORT') {
      invocation.durationMs = numberOf(row['@duration'])
      invocation.initMs = numberOf(row['@initDuration'])
      const bytes = numberOf(row['@maxMemoryUsed'])
      if (bytes !== undefined) invocation.maxMemoryMb = Math.round(bytes / 1e6)
    }
    if (message.includes('Task timed out')) invocation.timedOut = true
    if (message.includes('Runtime exited')) invocation.runtimeExited = true
    if (message.includes('Invoke Error')) {
      let errorType = 'Invoke Error'
      try {
        const body = JSON.parse(message.slice(message.indexOf('{'))) as { errorType?: unknown }
        if (typeof body.errorType === 'string') errorType = body.errorType
      } catch {
        // the line carries no JSON body
      }
      invocation.failed = errorType
    }
  }
  return invocations
}

export function describeInvocation(invocation: Invocation): string {
  const parts: string[] = []
  if (invocation.durationMs !== undefined) parts.push(`invocation ${Math.round(invocation.durationMs)} ms`)
  if (invocation.initMs !== undefined) parts.push(`cold start ${Math.round(invocation.initMs)} ms`)
  if (invocation.maxMemoryMb !== undefined) parts.push(`${invocation.maxMemoryMb} MB`)
  if (invocation.timedOut) parts.push('timed out')
  if (invocation.failed) parts.push(`failed: ${invocation.failed}`)
  if (invocation.runtimeExited) parts.push('runtime exited')
  return parts.join(', ')
}

/** The ledger row fields the trace shows; the row holds no coordinates or text. */
export interface LedgerRow {
  eventId: string
  type?: string
  tripId?: string | null
  status?: string
  createdAt?: string
  receivedAt?: string
  seq?: string
  archivedAt?: string
  graphedAt?: string
}

export interface Trace {
  id: string
  window: { start: string; end: string }
  ledger?: LedgerRow
  lines: TraceLine[]
  invocations: Record<string, Invocation>
  /** The lines that name the id reached the query limit, so later ones are missing. */
  truncated?: boolean
  /** The error of an access-log query that failed, so access-log lines may be missing. */
  accessLogError?: string
  /** The error of an invocation query that failed, so some invocations lack their duration or failure. */
  invocationError?: string
}

/** A delay as +1.6 s, +29m02s, +13h46m or +2d05h. */
export function formatDelay(ms: number): string {
  const sign = ms < 0 ? '-' : '+'
  const abs = Math.abs(ms)
  if (abs < 60_000) {
    const text = (abs / 1000).toFixed(1)
    return `${text === '0.0' ? '+' : sign}${text} s`
  }
  const pad = (n: number) => String(n).padStart(2, '0')
  const sec = Math.round(abs / 1000)
  if (sec < 3600) return `${sign}${Math.floor(sec / 60)}m${pad(sec % 60)}s`
  const min = Math.round(abs / 60_000)
  if (min < 24 * 60) return `${sign}${Math.floor(min / 60)}h${pad(min % 60)}m`
  const hours = Math.round(abs / 3_600_000)
  return `${sign}${Math.floor(hours / 24)}d${pad(hours % 24)}h`
}

const display = (iso: string): string => iso.replace('T', ' ').replace('Z', '')

const formatValue = (value: unknown): string => {
  if (Array.isArray(value)) {
    const items = value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
    return items.length <= 3 ? items.join(',') : `${items[0]},… (${items.length})`
  }
  if (typeof value === 'string') return /[\s"]/.test(value) ? JSON.stringify(value) : value
  return JSON.stringify(value)
}

const since = (fromIso: string | undefined, toIso: string | undefined): string | undefined => {
  if (fromIso === undefined || toIso === undefined) return undefined
  const ms = Date.parse(toIso) - Date.parse(fromIso)
  return Number.isNaN(ms) ? undefined : formatDelay(ms)
}

function formatLedger(row: LedgerRow): string {
  const parts = [
    row.type ?? 'unknown type',
    row.tripId ? `trip ${row.tripId}` : 'no trip',
    row.seq ? `seq ${row.seq}` : 'no seq',
    row.status ?? 'no status',
    row.receivedAt ? `received ${display(row.receivedAt)}` : 'no receivedAt',
    row.archivedAt ? `archived ${since(row.receivedAt, row.archivedAt) ?? display(row.archivedAt)}` : 'not archived',
    row.graphedAt ? `graphed ${since(row.receivedAt, row.graphedAt) ?? display(row.graphedAt)}` : 'not graphed',
  ]
  return `ledger  ${parts.join(' · ')}`
}

/** The trace as text: a header, the ledger row, then one line per log line. */
export function formatTrace(trace: Trace, nowMs: number): string[] {
  const out = [`trace ${trace.id} · ${display(trace.window.start)} to ${display(trace.window.end)} UTC`]
  if (trace.ledger) {
    out.push(formatLedger(trace.ledger))
    const received = trace.ledger.receivedAt ? Date.parse(trace.ledger.receivedAt) : Number.NaN
    if (!Number.isNaN(received) && nowMs - received > RETENTION_DAYS * DAY_MS) {
      out.push(
        `note    received ${Math.floor((nowMs - received) / DAY_MS)} days ago; ` +
          `log groups keep ${RETENTION_DAYS} days, so its lines may be gone`,
      )
    }
  }
  if (trace.lines.length === 0) {
    out.push(`no log lines name ${trace.id} in this window; widen it with --since 7d`)
    return out
  }
  const origin = trace.ledger?.receivedAt ? Date.parse(trace.ledger.receivedAt) : Date.parse(trace.lines[0]!.at)
  const annotated = new Set<string>()
  const repeated: Record<string, unknown> = trace.ledger
    ? { type: trace.ledger.type, tripId: trace.ledger.tripId, seq: trace.ledger.seq }
    : {}
  const headOf = (line: TraceLine) => `${line.level === 'info' ? '' : `${line.level.toUpperCase()} `}${line.msg}`
  const componentWidth = Math.max(...trace.lines.map((line) => line.component.length))
  const headWidth = Math.max(...trace.lines.map((line) => headOf(line).length))
  for (const line of trace.lines) {
    // fields that repeat the traced id, or the ledger line, say nothing new
    const fields = Object.entries(line.fields)
      .filter(([key, value]) => value !== trace.id && !(key in repeated && repeated[key] === value))
      .map(([key, value]) => `${key}=${formatValue(value)}`)
    let text = `${display(line.at)} ${formatDelay(Date.parse(line.at) - origin).padStart(9)}  ${line.component.padEnd(componentWidth)}  ${headOf(line).padEnd(headWidth)}`
    if (fields.length > 0) text += `  ${fields.join(' ')}`
    text = text.trimEnd()
    const invocation = line.invocation ? trace.invocations[line.invocation] : undefined
    if (line.invocation && invocation && !annotated.has(line.invocation)) {
      annotated.add(line.invocation)
      const description = describeInvocation(invocation)
      if (description) text += `  [${description}]`
    }
    out.push(text)
  }
  if (trace.truncated) out.push(`note    the first ${MAX_LINES} lines; narrow the window with --since`)
  if (trace.accessLogError !== undefined) out.push(`note    could not read the access log: ${trace.accessLogError}`)
  if (trace.invocationError !== undefined) out.push(`note    could not read the invocations: ${trace.invocationError}`)
  return out
}

export interface TracePorts {
  /** Absent without WOS_LEDGER_TABLE: the trace then reads the logs only. */
  getLedgerRow?: (eventId: string) => Promise<LedgerRow | undefined>
  /** Runs one Logs Insights query over [startSec, endSec] and returns its rows. */
  runQuery: (query: string, startSec: number, endSec: number) => Promise<QueryRow[]>
  nowMs: () => number
  print: (text: string) => void
}

const chunksOf = (ids: string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / INVOCATIONS_PER_QUERY) }, (_, i) =>
    ids.slice(i * INVOCATIONS_PER_QUERY, (i + 1) * INVOCATIONS_PER_QUERY),
  )

/** Lines in time order; Logs Insights writes every time in the same form. */
const byTime = (a: TraceLine, b: TraceLine): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)

/**
 * The access-log line of the API request that each line names in `requestId`,
 * such as the `/v1/produce` call that sent an event. The `requestIds` of a
 * consumer's `batch` line list every request in the Kafka batch, so they are
 * not followed. The traced id, and requests whose access-log line the first
 * search found, are skipped. A query that fails, such as one run before the
 * access log group exists, ends the search with the lines found so far and
 * its error.
 */
async function accessLines(
  tracedId: string,
  lines: TraceLine[],
  ports: TracePorts,
  startSec: number,
  endSec: number,
): Promise<{ lines: TraceLine[]; error?: string }> {
  const logged = new Set([
    tracedId,
    ...lines.flatMap((line) => (line.component === ACCESS_LOG_COMPONENT ? [line.fields.requestId] : [])),
  ])
  const named = lines.map((line) => line.fields.requestId)
  const ids = [
    ...new Set(named.filter((id): id is string => typeof id === 'string' && ID_RE.test(id) && !logged.has(id))),
  ]
  const found: TraceLine[] = []
  try {
    for (const chunk of chunksOf(ids)) {
      found.push(...(await ports.runQuery(accessLogQuery(chunk), startSec, endSec)).map(parseLogRow))
    }
  } catch (err) {
    return { lines: found, error: err instanceof Error ? err.message : String(err) }
  }
  return { lines: found }
}

/** Prints the trace and returns the exit code: 1 when neither the ledger nor the logs know the id. */
export async function trace(args: TraceArgs, ports: TracePorts): Promise<number> {
  const ledger =
    ports.getLedgerRow && UUID_RE.test(args.id) ? await ports.getLedgerRow(args.id) : undefined
  const nowMs = ports.nowMs()
  const window = traceWindow(nowMs, args.sinceMs, ledger?.receivedAt)
  const startSec = Math.floor(window.startMs / 1000)
  const endSec = Math.ceil(window.endMs / 1000)

  const named = (await ports.runQuery(eventQuery(args.id), startSec, endSec)).map(parseLogRow)
  const access = await accessLines(args.id, named, ports, startSec, endSec)
  const lines = [...named, ...access.lines].sort(byTime)
  const lambdaIds = [
    ...new Set(lines.flatMap((line) => (line.invocation && UUID_RE.test(line.invocation) ? [line.invocation] : []))),
  ]
  // A failed query ends the search with the rows found so far, as for the access log.
  const invocationRows: QueryRow[] = []
  let invocationError: string | undefined
  try {
    for (const chunk of chunksOf(lambdaIds)) {
      invocationRows.push(...(await ports.runQuery(invocationQuery(chunk), startSec, endSec)))
    }
  } catch (err) {
    invocationError = err instanceof Error ? err.message : String(err)
  }

  const result: Trace = {
    id: args.id,
    window: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() },
    ...(ledger ? { ledger } : {}),
    lines,
    invocations: parseInvocations(invocationRows),
    ...(named.length >= MAX_LINES ? { truncated: true } : {}),
    ...(access.error !== undefined ? { accessLogError: access.error } : {}),
    ...(invocationError !== undefined ? { invocationError } : {}),
  }
  ports.print(args.json ? JSON.stringify(result, null, 2) : formatTrace(result, nowMs).join('\n'))
  return ledger || lines.length > 0 ? 0 : 1
}

const toRow = (fields: ResultField[]): QueryRow => {
  const row: QueryRow = {}
  for (const { field, value } of fields) {
    if (field !== undefined && value !== undefined) row[field] = value
  }
  return row
}

export interface QueryOptions {
  pollMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
}

/** Starts a Logs Insights query and polls until it completes. */
export function logsInsightsQuery(client: CloudWatchLogsClient, options: QueryOptions = {}) {
  const pollMs = options.pollMs ?? 1000
  const polls = Math.ceil((options.timeoutMs ?? 120_000) / pollMs)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  return async (queryString: string, startTime: number, endTime: number): Promise<QueryRow[]> => {
    const { queryId } = await client.send(new StartQueryCommand({ queryString, startTime, endTime }))
    if (!queryId) throw new Error('Logs Insights started no query')
    for (let poll = 0; poll < polls; poll++) {
      await sleep(pollMs)
      const result = await client.send(new GetQueryResultsCommand({ queryId }))
      if (result.status === 'Complete') return (result.results ?? []).map(toRow)
      if (result.status !== 'Scheduled' && result.status !== 'Running') {
        throw new Error(`Logs Insights query ${queryId} ended with status ${result.status ?? 'unknown'}`)
      }
    }
    throw new Error(`Logs Insights query ${queryId} still running after ${(polls * pollMs) / 1000} s`)
  }
}

/** The event's ledger row, `EV#<eventId>` / `META`, reduced to the fields the trace shows. */
export function ledgerReader(ddb: DynamoDBDocumentClient, table: string) {
  return async (eventId: string): Promise<LedgerRow | undefined> => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table,
        Key: { pk: `EV#${eventId}`, sk: 'META' },
        ProjectionExpression:
          'eventId, #type, tripId, #status, createdAt, receivedAt, seq, archivedAt, graphedAt',
        ExpressionAttributeNames: { '#type': 'type', '#status': 'status' },
      }),
    )
    if (!Item) return undefined
    const text = (key: string): string | undefined =>
      typeof Item[key] === 'string' ? (Item[key] as string) : undefined
    return {
      eventId,
      type: text('type'),
      tripId: typeof Item.tripId === 'string' ? Item.tripId : null,
      status: text('status'),
      createdAt: text('createdAt'),
      receivedAt: text('receivedAt'),
      seq: text('seq'),
      archivedAt: text('archivedAt'),
      graphedAt: text('graphedAt'),
    }
  }
}

export function awsPorts(env: Record<string, string | undefined> = process.env): TracePorts {
  const table = env.WOS_LEDGER_TABLE
  return {
    getLedgerRow: table
      ? ledgerReader(DynamoDBDocumentClient.from(new DynamoDBClient({})), table)
      : undefined,
    runQuery: logsInsightsQuery(new CloudWatchLogsClient({})),
    nowMs: Date.now,
    print: (text) => console.log(text),
  }
}

const invokedDirectly = process.argv[1]?.endsWith('trace.ts')
if (invokedDirectly) {
  Promise.resolve()
    .then(() => trace(parseArgs(process.argv.slice(2)), awsPorts()))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err)
      process.exitCode = 1
    })
}
