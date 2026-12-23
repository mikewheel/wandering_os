import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
} from '@aws-sdk/client-cloudwatch-logs'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import {
  accessLogQuery,
  awsPorts,
  componentOf,
  describeInvocation,
  eventQuery,
  formatDelay,
  formatTrace,
  invocationQuery,
  ledgerReader,
  logsInsightsQuery,
  MAX_LINES,
  parseArgs,
  parseInvocations,
  parseLogRow,
  trace,
  traceWindow,
  type LedgerRow,
  type QueryRow,
  type Trace,
  type TracePorts,
} from '../src/trace.js'
import { SAVED_TRACE_QUERY } from '../src/trace-query.js'

const EVENT_ID = '30135593-5f8a-4c51-9d2e-7b6a1c0e4f21'
const REQUEST_ID = 'Ix2rChLRIAMEZIw='
const PRODUCE_RID = '0a1b2c3d-1111-4222-8333-444455556666'
const ARCHIVER_RID = '0a1b2c3d-2222-4222-8333-444455556666'
const WRITER_RID = '0a1b2c3d-3333-4222-8333-444455556666'
const NOW = Date.parse('2026-12-22T09:00:00.000Z')
const DAY = 86_400_000

/** A line as Lambda writes console output in the text log format. */
const lambdaLine = (rid: string, at: string, fields: Record<string, unknown>) =>
  `${at}\t${rid}\tINFO\t${JSON.stringify({ time: at, ...fields })}\n`

const row = (group: string, rid: string, at: string, fields: Record<string, unknown>): QueryRow => ({
  '@timestamp': at.replace('T', ' ').replace('Z', ''),
  '@log': `123456789012:${group}`,
  '@requestId': rid,
  '@message': lambdaLine(rid, at, fields),
  '@ptr': 'CmQKKwonMTIzNDU2Nzg5MDEyOldvc0FwaVN0YWNr',
})

const produceRows = (): QueryRow[] => [
  row('WosApiStack-ProduceLogs1A2B3C4D-AbCdEf123456', PRODUCE_RID, '2026-12-21T23:54:19.480Z', {
    level: 'info',
    component: 'produce',
    msg: 'request',
    requestId: REQUEST_ID,
    events: 1,
    eventIds: [EVENT_ID],
  }),
  row('WosApiStack-ProduceLogs1A2B3C4D-AbCdEf123456', PRODUCE_RID, '2026-12-21T23:54:19.689Z', {
    level: 'info',
    component: 'produce',
    msg: 'accepted',
    requestId: REQUEST_ID,
    eventId: EVENT_ID,
    type: 'note',
    duplicate: false,
    produced: true,
    seq: '01KD0000000000000000000000',
  }),
  row('WosBusStack-ArchiverLogs5F7A1D23-AbCdEf123456', ARCHIVER_RID, '2026-12-21T23:54:21.091Z', {
    level: 'info',
    component: 'archiver',
    msg: 'archived',
    eventId: EVENT_ID,
    offset: 1339,
    lagMs: 1363,
    requestId: REQUEST_ID,
  }),
  row('WosGraphStack-GraphWriterLogs9C8B7A65-AbCdEf123456', WRITER_RID, '2026-12-21T23:54:22.770Z', {
    level: 'info',
    component: 'graph-writer',
    msg: 'processed',
    eventId: EVENT_ID,
    outcome: 'graphed',
    tookMs: 318,
    requestId: REQUEST_ID,
  }),
]

const ACCESS_LOG_GROUP = '123456789012:WosApiStack-HttpAccessLogs5E1A2B3C-AbCdEf123456'

/** A line of the HTTP API access log, in the format WosApiStack sets on its stage. */
const accessRow = (over: Record<string, string> = {}): QueryRow => ({
  '@timestamp': '2026-12-21 23:54:19.721',
  '@log': ACCESS_LOG_GROUP,
  '@message': JSON.stringify({
    requestId: REQUEST_ID,
    time: '21/Dec/2026:23:54:19 +0000',
    routeKey: 'POST /v1/produce',
    path: '/v1/produce',
    status: '202',
    responseLatency: '241',
    integrationLatency: '230',
    integrationStatus: '200',
    lambdaRequestId: PRODUCE_RID,
    responseLength: '84',
    error: '-',
    integrationError: '-',
    ...over,
  }),
})

const reportRow = (rid: string, duration: string, init?: string): QueryRow => ({
  '@timestamp': '2026-12-21 23:54:22.900',
  '@log': '123456789012:WosGraphStack-GraphWriterLogs9C8B7A65-AbCdEf123456',
  '@requestId': rid,
  '@type': 'REPORT',
  '@duration': duration,
  '@maxMemoryUsed': '112000000',
  ...(init ? { '@initDuration': init } : {}),
  '@message': `REPORT RequestId: ${rid}\tDuration: ${duration} ms\tBilled Duration: 78 ms`,
})

const ledgerRow: LedgerRow = {
  eventId: EVENT_ID,
  type: 'note',
  tripId: 'test-trip-1',
  status: 'produced',
  createdAt: '2026-12-21T23:54:18.000Z',
  receivedAt: '2026-12-21T23:54:19.491Z',
  seq: '01KD0000000000000000000000',
  archivedAt: '2026-12-21T23:54:21.091Z',
  graphedAt: '2026-12-21T23:54:22.791Z',
}

describe('parseArgs', () => {
  it('takes one id and lowercases an event id, as the services log it', () => {
    expect(parseArgs([EVENT_ID.toUpperCase()])).toEqual({ id: EVENT_ID, json: false, sinceMs: undefined })
    expect(parseArgs([REQUEST_ID])).toMatchObject({ id: REQUEST_ID })
    expect(parseArgs(['sf-ai-week-2026', '--json'])).toMatchObject({ id: 'sf-ai-week-2026', json: true })
  })

  it('reads --since as a duration in days, hours, minutes or seconds', () => {
    expect(parseArgs([EVENT_ID, '--since', '7d']).sinceMs).toBe(7 * DAY)
    expect(parseArgs(['--since', '12h', EVENT_ID]).sinceMs).toBe(12 * 3_600_000)
    expect(parseArgs([EVENT_ID, '--since', '90m']).sinceMs).toBe(90 * 60_000)
    expect(parseArgs([EVENT_ID, '--since', '30s']).sinceMs).toBe(30_000)
  })

  it('refuses a missing id, a second id, an unknown flag and a bad duration', () => {
    expect(() => parseArgs([])).toThrow(/usage/)
    expect(() => parseArgs([EVENT_ID, 'sf-ai-week-2026'])).toThrow(/one id/)
    expect(() => parseArgs([EVENT_ID, '--trip', 'x'])).toThrow(/unknown flag --trip/)
    for (const bad of ['7w', '0d', '-1h', '']) {
      expect(() => parseArgs([EVENT_ID, '--since', bad])).toThrow(/--since/)
    }
    expect(() => parseArgs([EVENT_ID, '--since'])).toThrow(/--since/)
  })

  it('refuses an id that could change the query', () => {
    for (const bad of ['abc" or 1=1', 'trip one', 'a|b|c|d', 'short', 'x'.repeat(129)]) {
      expect(() => parseArgs([bad])).toThrow(/an id is/)
    }
  })
})

describe('traceWindow', () => {
  it('reaches back --since from now', () => {
    expect(traceWindow(NOW, 7 * DAY, ledgerRow.receivedAt)).toEqual({ startMs: NOW - 7 * DAY, endMs: NOW })
  })

  it('starts 10 minutes before the ledger receivedAt', () => {
    expect(traceWindow(NOW, undefined, ledgerRow.receivedAt)).toEqual({
      startMs: Date.parse(ledgerRow.receivedAt!) - 600_000,
      endMs: NOW,
    })
  })

  it('covers the last 24 hours without --since or a ledger row', () => {
    expect(traceWindow(NOW)).toEqual({ startMs: NOW - DAY, endMs: NOW })
    expect(traceWindow(NOW, undefined, 'not a time')).toEqual({ startMs: NOW - DAY, endMs: NOW })
  })
})

describe('the queries', () => {
  it('finds every line that names the id in every Wos log group', () => {
    expect(eventQuery(EVENT_ID)).toBe(
      [
        "SOURCE logGroups(namePrefix: ['Wos'])",
        '| fields @timestamp, @log, @requestId, @message',
        `| filter @message like "${EVENT_ID}"`,
        '| sort @timestamp asc',
        '| limit 1000',
      ].join('\n'),
    )
    expect(() => eventQuery('x" | stats count(*)')).toThrow(/not an id/)
  })

  it('finds the REPORT line, timeouts and crashes of the named invocations', () => {
    expect(invocationQuery([PRODUCE_RID, 'not-a-lambda-id', ARCHIVER_RID])).toBe(
      [
        "SOURCE logGroups(namePrefix: ['Wos'])",
        '| fields @timestamp, @log, @requestId, @type, @duration, @maxMemoryUsed, @initDuration, @message',
        `| filter @message like /${PRODUCE_RID}|${ARCHIVER_RID}/ and (@type = "REPORT" or @message like "Task timed out" or @message like "Invoke Error" or @message like "Runtime exited")`,
        '| sort @timestamp asc',
        '| limit 1000',
      ].join('\n'),
    )
    expect(() => invocationQuery(['not-a-lambda-id'])).toThrow(/no Lambda request ids/)
  })

  it('finds the access-log lines of the named API requests in the access log group only', () => {
    expect(accessLogQuery([REQUEST_ID, 'x" | stats count(*)', 'Ab+cD/eF12gH3iJ='])).toBe(
      [
        "SOURCE logGroups(namePrefix: ['WosApiStack-HttpAccessLogs'])",
        '| fields @timestamp, @log, @requestId, @message',
        `| filter requestId in ["${REQUEST_ID}", "Ab+cD/eF12gH3iJ="]`,
        '| sort @timestamp asc',
        '| limit 1000',
      ].join('\n'),
    )
    expect(() => accessLogQuery(['x" | stats count(*)'])).toThrow(/no API request ids/)
  })

  it('saves the event query for the console as WosTrace, with the parameter {{id}} in place of the quoted id', () => {
    expect(SAVED_TRACE_QUERY).toBe(
      [
        'fields @timestamp, @log, @requestId, @message',
        '| filter @message like {{id}}',
        '| sort @timestamp asc',
        '| limit 1000',
      ].join('\n'),
    )
    // the console has no SOURCE command, so the saved query lists its log groups instead
    expect(eventQuery(EVENT_ID)).toBe(
      `SOURCE logGroups(namePrefix: ['Wos'])\n| ${SAVED_TRACE_QUERY.replace('{{id}}', `"${EVENT_ID}"`)}`,
    )
  })
})

describe('componentOf', () => {
  it('names the service from its log group', () => {
    expect(componentOf('123456789012:WosGraphStack-GraphWriterLogs9C8B7A65-AbCdEf123456')).toBe('graph-writer')
    expect(componentOf('WosApiStack-ProduceLogs1A2B3C4D-AbCdEf123456')).toBe('produce')
    expect(componentOf('WosWebStack-LivePublisherLogs0F1E2D3C-AbCdEf123456')).toBe('live-publisher')
    expect(componentOf('WosFlinkStack-MsfLogs0F1E2D3C-AbCdEf123456')).toBe('msf')
    expect(componentOf('/aws/lambda/other')).toBe('/aws/lambda/other')
  })

  it('names the HTTP API access log api-access', () => {
    expect(componentOf(ACCESS_LOG_GROUP)).toBe('api-access')
    expect(componentOf('WosApiStack-HttpAccessLogs5E1A2B3C-AbCdEf123456')).toBe('api-access')
  })
})

describe('parseLogRow', () => {
  it('reads a shared-logger line: component, level, message, fields and the invocation', () => {
    expect(parseLogRow(produceRows()[2]!)).toEqual({
      at: '2026-12-21T23:54:21.091Z',
      component: 'archiver',
      level: 'info',
      msg: 'archived',
      fields: { eventId: EVENT_ID, offset: 1339, lagMs: 1363, requestId: REQUEST_ID },
      invocation: ARCHIVER_RID,
    })
  })

  it('shows any other line as written, under the component of its log group', () => {
    const timeout: QueryRow = {
      '@timestamp': '2026-12-21 23:55:00.000',
      '@log': '123456789012:WosGraphStack-GraphWriterLogs9C8B7A65-AbCdEf123456',
      '@requestId': WRITER_RID,
      '@message': `2026-12-21T23:55:00.000Z ${WRITER_RID} Task timed out after 60.06 seconds`,
    }
    expect(parseLogRow(timeout)).toMatchObject({
      component: 'graph-writer',
      msg: 'Task timed out after 60.06 seconds',
      fields: {},
    })
    const broken = { ...timeout, '@message': 'something {not json' }
    expect(parseLogRow(broken)).toMatchObject({ msg: 'something {not json', fields: {} })
  })

  it('shows the fields of a JSON line that has no msg, such as a Flink line', () => {
    const flink: QueryRow = {
      '@timestamp': '2026-12-21 23:54:19.700',
      '@log': '123456789012:WosFlinkStack-MsfLogs0F1E2D3C-AbCdEf123456',
      '@message': JSON.stringify({ messageType: 'INFO', message: 'Completed checkpoint 12' }),
    }
    expect(parseLogRow(flink)).toEqual({
      at: '2026-12-21T23:54:19.700Z',
      component: 'msf',
      level: 'info',
      msg: '-',
      fields: { messageType: 'INFO', message: 'Completed checkpoint 12' },
      invocation: undefined,
    })
  })

  it('names a runtime error by its text and leaves out the stack', () => {
    const invokeError: QueryRow = {
      '@timestamp': '2026-12-21 23:54:22.800',
      '@log': '123456789012:WosGraphStack-GraphWriterLogs9C8B7A65-AbCdEf123456',
      '@requestId': WRITER_RID,
      '@message': `2026-12-21T23:54:22.800Z\t${WRITER_RID}\tERROR\tInvoke Error \t${JSON.stringify({
        errorType: 'ZodError',
        errorMessage: `invalid envelope ${EVENT_ID}`,
        stack: ['ZodError: …', '    at parse'],
      })}`,
    }
    expect(parseLogRow(invokeError)).toMatchObject({
      msg: 'Invoke Error',
      fields: { errorType: 'ZodError', errorMessage: `invalid envelope ${EVENT_ID}` },
    })
    expect(parseLogRow(invokeError).fields).not.toHaveProperty('stack')
  })

  it('reads an access-log line as its route and status, without the fields API Gateway left empty', () => {
    expect(parseLogRow(accessRow())).toEqual({
      at: '2026-12-21T23:54:19.721Z',
      component: 'api-access',
      level: 'info',
      msg: 'POST /v1/produce 202',
      fields: {
        requestId: REQUEST_ID,
        path: '/v1/produce',
        responseLatency: '241',
        integrationLatency: '230',
        integrationStatus: '200',
        lambdaRequestId: PRODUCE_RID,
        responseLength: '84',
      },
      // the function invocation that served the request
      invocation: PRODUCE_RID,
    })
  })

  it('marks a 4xx access-log line as a warning and a 5xx as an error', () => {
    expect(parseLogRow(accessRow({ status: '413' }))).toMatchObject({ level: 'warn', msg: 'POST /v1/produce 413' })
    const failed = parseLogRow(
      accessRow({ status: '500', integrationError: 'The Lambda function returned an error.' }),
    )
    expect(failed).toMatchObject({ level: 'error', msg: 'POST /v1/produce 500' })
    expect(failed.fields.integrationError).toBe('The Lambda function returned an error.')
  })

  it('names a request that matched no route by its path, and one that reached no function by no invocation', () => {
    const unmatched = parseLogRow(
      accessRow({ routeKey: '-', path: '/v1/nothing', status: '404', lambdaRequestId: '-', integrationStatus: '-' }),
    )
    expect(unmatched).toMatchObject({ level: 'warn', msg: '/v1/nothing 404', invocation: undefined })
    expect(unmatched.fields).not.toHaveProperty('lambdaRequestId')
  })
})

describe('parseInvocations', () => {
  it('reads the duration, cold start and memory from REPORT, and timeouts and crashes from their lines', () => {
    const invocations = parseInvocations([
      reportRow(PRODUCE_RID, '77.12', '450.3'),
      reportRow(ARCHIVER_RID, '60060.00'),
      {
        '@message': `2026-12-21T23:55:00.000Z ${ARCHIVER_RID} Task timed out after 60.06 seconds`,
      },
      {
        '@requestId': WRITER_RID,
        '@message': `2026-12-21T23:54:22.800Z\t${WRITER_RID}\tERROR\tInvoke Error \t{"errorType":"ZodError"}`,
      },
      { '@requestId': WRITER_RID, '@message': 'RequestId: x Error: Runtime exited with error: exit status 1' },
      { '@message': 'Invoke Error with no request id' },
    ])
    expect(invocations).toEqual({
      [PRODUCE_RID]: { durationMs: 77.12, initMs: 450.3, maxMemoryMb: 112 },
      [ARCHIVER_RID]: { durationMs: 60060, initMs: undefined, maxMemoryMb: 112, timedOut: true },
      [WRITER_RID]: { failed: 'ZodError', runtimeExited: true },
    })
  })

  it('names a crash without a JSON body Invoke Error', () => {
    expect(
      parseInvocations([{ '@requestId': WRITER_RID, '@message': 'Invoke Error' }])[WRITER_RID],
    ).toEqual({ failed: 'Invoke Error' })
  })

  it('describes an invocation in a few words', () => {
    expect(describeInvocation({ durationMs: 77.12, initMs: 450.3, maxMemoryMb: 112 })).toBe(
      'invocation 77 ms, cold start 450 ms, 112 MB',
    )
    expect(describeInvocation({ timedOut: true, failed: 'Error', runtimeExited: true })).toBe(
      'timed out, failed: Error, runtime exited',
    )
    expect(describeInvocation({})).toBe('')
  })
})

describe('formatDelay', () => {
  it('writes seconds under a minute, then minutes, hours and days', () => {
    expect(formatDelay(1600)).toBe('+1.6 s')
    expect(formatDelay(-20)).toBe('+0.0 s')
    expect(formatDelay(-1600)).toBe('-1.6 s')
    expect(formatDelay(1742_000)).toBe('+29m02s')
    expect(formatDelay(49_589_600)).toBe('+13h46m')
    expect(formatDelay(-(2 * DAY + 5 * 3_600_000))).toBe('-2d05h')
  })
})

describe('formatTrace', () => {
  const traced = (over: Partial<Trace> = {}): Trace => ({
    id: EVENT_ID,
    window: { start: '2026-12-21T23:44:19.491Z', end: '2026-12-22T09:00:00.000Z' },
    ledger: ledgerRow,
    lines: produceRows().map(parseLogRow),
    invocations: parseInvocations([reportRow(PRODUCE_RID, '210.4', '450.3'), reportRow(WRITER_RID, '402')]),
    ...over,
  })

  it('prints the ledger row, then each stage with its delay after receipt and its invocation', () => {
    // fields that repeat the traced id or the ledger row are left out
    expect(formatTrace(traced(), NOW)).toEqual([
      `trace ${EVENT_ID} · 2026-12-21 23:44:19.491 to 2026-12-22 09:00:00.000 UTC`,
      'ledger  note · trip test-trip-1 · seq 01KD0000000000000000000000 · produced · received 2026-12-21 23:54:19.491 · archived +1.6 s · graphed +3.3 s',
      `2026-12-21 23:54:19.480    +0.0 s  produce       request    requestId=${REQUEST_ID} events=1 eventIds=${EVENT_ID}  [invocation 210 ms, cold start 450 ms, 112 MB]`,
      `2026-12-21 23:54:19.689    +0.2 s  produce       accepted   requestId=${REQUEST_ID} duplicate=false produced=true`,
      `2026-12-21 23:54:21.091    +1.6 s  archiver      archived   offset=1339 lagMs=1363 requestId=${REQUEST_ID}`,
      `2026-12-21 23:54:22.770    +3.3 s  graph-writer  processed  outcome=graphed tookMs=318 requestId=${REQUEST_ID}  [invocation 402 ms, 112 MB]`,
    ])
  })

  it('marks warnings and errors, quotes text with spaces and shortens long lists', () => {
    const [line] = formatTrace(
      traced({
        ledger: undefined,
        invocations: {},
        lines: [
          {
            at: '2026-12-21T23:54:19.480Z',
            component: 'produce',
            level: 'warn',
            msg: 'rejected',
            fields: { status: 400, reason: 'event part is not valid JSON', eventIds: ['a', 'b', 'c', 'd'] },
          },
        ],
      }),
      NOW,
    ).slice(1)
    expect(line).toBe(
      '2026-12-21 23:54:19.480    +0.0 s  produce  WARN rejected  status=400 reason="event part is not valid JSON" eventIds=a,… (4)',
    )
  })

  it('measures delays from the first line without a ledger row, and keeps every field but the id', () => {
    const out = formatTrace(traced({ ledger: undefined }), NOW)
    expect(out[1]).toContain('   +0.0 s  produce       request')
    expect(out[2]).toContain('accepted   requestId=Ix2rChLRIAMEZIw= type=note duplicate=false')
    expect(out[4]).toContain('   +3.3 s  graph-writer  processed')
  })

  it('says when the event is older than the log retention', () => {
    const old = { ...ledgerRow, receivedAt: new Date(NOW - 40 * DAY).toISOString() }
    expect(formatTrace(traced({ ledger: old, lines: [] }), NOW)).toEqual([
      expect.stringMatching(/^trace /),
      expect.stringMatching(/^ledger {2}note/),
      'note    received 40 days ago; log groups keep 30 days, so its lines may be gone',
      `no log lines name ${EVENT_ID} in this window; widen it with --since 7d`,
    ])
  })

  it('says when the lines reached the query limit', () => {
    const line = parseLogRow(produceRows()[2]!)
    const out = formatTrace(traced({ lines: Array.from({ length: MAX_LINES }, () => line), truncated: true }), NOW)
    expect(out.at(-1)).toBe(`note    the first ${MAX_LINES} lines; narrow the window with --since`)
    expect(formatTrace(traced(), NOW).join('\n')).not.toContain('the first')
  })

  it('says what the ledger row lacks', () => {
    const fresh = { eventId: EVENT_ID }
    expect(formatTrace(traced({ ledger: fresh, lines: [] }), NOW)[1]).toBe(
      'ledger  unknown type · no trip · no seq · no status · no receivedAt · not archived · not graphed',
    )
  })
})

describe('trace', () => {
  const fakePorts = (options: {
    ledger?: LedgerRow
    withLedgerTable?: boolean
    lines?: QueryRow[]
    access?: QueryRow[]
    /** What the access-log query throws */
    accessError?: Error
    reports?: QueryRow[]
    /** What the invocation query throws */
    reportError?: Error
  }) => {
    const printed: string[] = []
    const queries: { query: string; startSec: number; endSec: number }[] = []
    const getLedgerRow = vi.fn(async () => options.ledger)
    const ports: TracePorts = {
      ...(options.withLedgerTable === false ? {} : { getLedgerRow }),
      runQuery: async (query, startSec, endSec) => {
        queries.push({ query, startSec, endSec })
        if (query.includes('REPORT')) {
          if (options.reportError) throw options.reportError
          return options.reports ?? []
        }
        if (query.includes('HttpAccessLogs')) {
          if (options.accessError) throw options.accessError
          // the access-log lines of the requests the query names
          return (options.access ?? []).filter((access) =>
            query.includes(`"${(JSON.parse(access['@message']!) as { requestId: string }).requestId}"`),
          )
        }
        return options.lines ?? []
      },
      nowMs: () => NOW,
      print: (text) => printed.push(text),
    }
    return { ports, printed, queries, getLedgerRow }
  }

  it('reads the ledger row, then the lines, the access log of their requests and their invocations, and prints the stages', async () => {
    const { ports, printed, queries, getLedgerRow } = fakePorts({
      ledger: ledgerRow,
      lines: produceRows(),
      reports: [reportRow(WRITER_RID, '402')],
    })
    const code = await trace(parseArgs([EVENT_ID]), ports)

    expect(code).toBe(0)
    expect(getLedgerRow).toHaveBeenCalledWith(EVENT_ID)
    const startSec = Math.floor((Date.parse(ledgerRow.receivedAt!) - 600_000) / 1000)
    expect(queries).toEqual([
      { query: eventQuery(EVENT_ID), startSec, endSec: NOW / 1000 },
      { query: accessLogQuery([REQUEST_ID]), startSec, endSec: NOW / 1000 },
      { query: invocationQuery([PRODUCE_RID, ARCHIVER_RID, WRITER_RID]), startSec, endSec: NOW / 1000 },
    ])
    const text = printed.join('\n')
    expect(text).toContain('ledger  note · trip test-trip-1')
    expect(text).toContain('graph-writer  processed')
    expect(text).toContain('[invocation 402 ms, 112 MB]')
  })

  it('reads only the logs without WOS_LEDGER_TABLE, over the last 24 hours', async () => {
    const { ports, printed, queries } = fakePorts({ withLedgerTable: false, lines: produceRows() })
    expect(await trace(parseArgs([EVENT_ID]), ports)).toBe(0)
    expect(queries[0]!.startSec).toBe((NOW - DAY) / 1000)
    expect(printed.join('\n')).not.toContain('ledger')
  })

  it('shows the API access log line of a request id, with the invocation that served it', async () => {
    const { ports, printed, queries } = fakePorts({
      lines: [...produceRows().slice(0, 2), accessRow()],
      reports: [reportRow(PRODUCE_RID, '210.4')],
    })
    expect(await trace(parseArgs([REQUEST_ID]), ports)).toBe(0)
    // the event query found the access-log line, so no access-log query follows
    expect(queries.map((q) => q.query)).toEqual([eventQuery(REQUEST_ID), invocationQuery([PRODUCE_RID])])
    const lines = printed.join('\n').split('\n')
    expect(lines.at(-1)).toMatch(
      /^2026-12-21 23:54:19\.721 {4}\+0\.2 s {2}api-access {2}POST \/v1\/produce 202 {2}path=\/v1\/produce responseLatency=241 /,
    )
    expect(lines.at(-1)).not.toContain('requestId=')
  })

  it('adds the access-log line of the request that sent the event, in time order', async () => {
    const { ports, printed } = fakePorts({
      ledger: ledgerRow,
      lines: produceRows(),
      access: [accessRow()],
      reports: [reportRow(PRODUCE_RID, '210.4')],
    })
    expect(await trace(parseArgs([EVENT_ID]), ports)).toBe(0)
    // date, time, delay and its unit, then the component and the message
    const stages = printed.join('\n').split('\n').slice(2).map((line) => line.split(/\s+/).slice(4, 6).join(' '))
    expect(stages).toEqual([
      'produce request',
      'produce accepted',
      'api-access POST',
      'archiver archived',
      'graph-writer processed',
    ])
  })

  it('looks up the request each line names in requestId, and not the other requests of its Kafka batch', async () => {
    const OTHER_REQUEST_ID = 'Zz9qQkLmNOPqRsT='
    // the archiver's batch also held an event that another, failed request sent
    const batch = row('WosBusStack-ArchiverLogs5F7A1D23-AbCdEf123456', ARCHIVER_RID, '2026-12-21T23:54:20.854Z', {
      level: 'info',
      component: 'archiver',
      msg: 'batch',
      count: 2,
      eventIds: [EVENT_ID, '0197ec00-0000-4000-8000-000000000044'],
      requestIds: [REQUEST_ID, OTHER_REQUEST_ID],
    })
    const access = [accessRow(), accessRow({ requestId: OTHER_REQUEST_ID, status: '500' })]

    const byEvent = fakePorts({ lines: [...produceRows(), batch], access })
    await trace(parseArgs([EVENT_ID]), byEvent.ports)
    expect(byEvent.queries.filter((q) => q.query.includes('HttpAccessLogs')).map((q) => q.query)).toEqual([
      accessLogQuery([REQUEST_ID]),
    ])
    const accessLinesOut = byEvent.printed.join('\n').split('\n').filter((line) => line.includes('api-access'))
    expect(accessLinesOut).toHaveLength(1)
    expect(accessLinesOut[0]).toContain('POST /v1/produce 202')

    // a request id finds its own access-log line in the first search
    const byRequest = fakePorts({ lines: [...produceRows().slice(0, 2), accessRow(), batch], access })
    await trace(parseArgs([REQUEST_ID]), byRequest.ports)
    expect(byRequest.queries.filter((q) => q.query.includes('HttpAccessLogs'))).toEqual([])
  })

  it('prints the lines it found, and a note, when the access-log query fails', async () => {
    // StartQuery's answer while no log group matches the access log's prefix
    const accessError = new Error('No log groups were found for the query.')
    const options = { ledger: ledgerRow, lines: produceRows(), reports: [reportRow(WRITER_RID, '402')], accessError }

    const text = fakePorts(options)
    expect(await trace(parseArgs([EVENT_ID]), text.ports)).toBe(0)
    const out = text.printed.join('\n').split('\n')
    expect(out).toContain(
      `2026-12-21 23:54:22.770    +3.3 s  graph-writer  processed  outcome=graphed tookMs=318 requestId=${REQUEST_ID}  [invocation 402 ms, 112 MB]`,
    )
    expect(out.at(-1)).toBe('note    could not read the access log: No log groups were found for the query.')

    const json = fakePorts(options)
    expect(await trace(parseArgs([EVENT_ID, '--json']), json.ports)).toBe(0)
    const parsed = JSON.parse(json.printed[0]!) as Trace
    expect(parsed.lines).toHaveLength(4)
    expect(parsed.accessLogError).toBe('No log groups were found for the query.')
  })

  it('prints the lines it found, and a note, when the invocation query fails', async () => {
    const reportError = new Error('Query timed out')
    const options = { ledger: ledgerRow, lines: produceRows(), reportError }

    const text = fakePorts(options)
    expect(await trace(parseArgs([EVENT_ID]), text.ports)).toBe(0)
    const out = text.printed.join('\n').split('\n')
    expect(out).toContain(
      `2026-12-21 23:54:22.770    +3.3 s  graph-writer  processed  outcome=graphed tookMs=318 requestId=${REQUEST_ID}`,
    )
    expect(out.at(-1)).toBe('note    could not read the invocations: Query timed out')

    const json = fakePorts(options)
    expect(await trace(parseArgs([EVENT_ID, '--json']), json.ports)).toBe(0)
    const parsed = JSON.parse(json.printed[0]!) as Trace
    expect(parsed.lines).toHaveLength(4)
    expect(parsed.invocations).toEqual({})
    expect(parsed.invocationError).toBe('Query timed out')
  })

  it('looks up at most 50 requests per access-log query', async () => {
    const accepted = Array.from({ length: 60 }, (_, i) =>
      row('WosApiStack-ProduceLogs1A2B3C4D-AbCdEf123456', PRODUCE_RID, '2026-12-21T23:54:19.689Z', {
        level: 'info',
        component: 'produce',
        msg: 'accepted',
        requestId: `Req${String(i).padStart(12, '0')}=`,
        eventId: `0a1b2c3d-5555-4222-8333-${String(i).padStart(12, '0')}`,
        tripId: 'test-trip-1',
      }),
    )
    const { ports, queries } = fakePorts({ lines: accepted })
    await trace(parseArgs(['test-trip-1']), ports)
    const accessQueries = queries.filter((q) => q.query.includes('HttpAccessLogs'))
    expect(accessQueries.map((q) => (q.query.match(/"Req\d+="/g) ?? []).length)).toEqual([50, 10])
  })

  it('notes a cut at the query limit by the lines that name the id, without the access-log lines', async () => {
    const named = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        row('WosApiStack-ProduceLogs1A2B3C4D-AbCdEf123456', PRODUCE_RID, '2026-12-21T23:54:19.480Z', {
          level: 'info',
          component: 'produce',
          msg: 'accepted',
          requestId: `Req${String(i).padStart(12, '0')}=`,
          eventId: EVENT_ID,
        }),
      )
    const access = named(MAX_LINES).map((_, i) => accessRow({ requestId: `Req${String(i).padStart(12, '0')}=` }))

    const below = fakePorts({ lines: named(MAX_LINES - 1), access })
    await trace(parseArgs([EVENT_ID]), below.ports)
    expect(below.printed.join('\n')).not.toContain('the first')

    const cut = fakePorts({ lines: named(MAX_LINES), access })
    await trace(parseArgs([EVENT_ID, '--json']), cut.ports)
    expect((JSON.parse(cut.printed[0]!) as Trace).truncated).toBe(true)
  })

  it('looks up no ledger row for a request id or a trip id', async () => {
    const { ports, getLedgerRow } = fakePorts({ lines: produceRows() })
    await trace(parseArgs([REQUEST_ID]), ports)
    await trace(parseArgs(['test-trip-1']), ports)
    expect(getLedgerRow).not.toHaveBeenCalled()
  })

  it('exits 1 when neither the ledger nor the logs know the id, and runs no invocation query', async () => {
    const { ports, printed, queries } = fakePorts({})
    expect(await trace(parseArgs([EVENT_ID]), ports)).toBe(1)
    expect(queries).toHaveLength(1)
    expect(printed.join('\n')).toContain(`no log lines name ${EVENT_ID}`)
  })

  it('exits 0 for a ledger row whose lines have expired', async () => {
    const old = { ...ledgerRow, receivedAt: new Date(NOW - 40 * DAY).toISOString() }
    const { ports } = fakePorts({ ledger: old })
    expect(await trace(parseArgs([EVENT_ID]), ports)).toBe(0)
  })

  it('looks up at most 50 invocations per query', async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      row('WosWebStack-LivePublisherLogs0F1E2D3C-AbCdEf123456', `0a1b2c3d-4444-4222-8333-${String(i).padStart(12, '0')}`, '2026-12-21T23:54:23.000Z', {
        level: 'info',
        component: 'live-publisher',
        msg: 'batch',
        eventIds: [EVENT_ID],
      }),
    )
    const { ports, queries } = fakePorts({ lines: many })
    await trace(parseArgs([EVENT_ID]), ports)
    expect(queries.map((q) => (q.query.match(/0a1b2c3d-4444/g) ?? []).length)).toEqual([0, 50, 50, 20])
  })

  it('prints the whole trace as JSON with --json', async () => {
    const { ports, printed } = fakePorts({
      ledger: ledgerRow,
      lines: produceRows(),
      reports: [reportRow(WRITER_RID, '402')],
    })
    await trace(parseArgs([EVENT_ID, '--json']), ports)
    const parsed = JSON.parse(printed[0]!) as Trace
    expect(parsed.ledger).toEqual(ledgerRow)
    expect(parsed.lines.map((line) => line.msg)).toEqual(['request', 'accepted', 'archived', 'processed'])
    expect(parsed.invocations[WRITER_RID]).toEqual({ durationMs: 402, maxMemoryMb: 112 })
  })
})

describe('the AWS ports', () => {
  const logsMock = mockClient(CloudWatchLogsClient)
  const ddbMock = mockClient(DynamoDBDocumentClient)

  beforeEach(() => {
    logsMock.reset()
    ddbMock.reset()
  })

  const noWait = vi.fn(async () => {})
  const query = () => logsInsightsQuery(new CloudWatchLogsClient({}), { pollMs: 10, timeoutMs: 50, sleep: noWait })

  it('starts the query over the window and polls until it completes', async () => {
    logsMock.on(StartQueryCommand).resolves({ queryId: 'q-1' })
    logsMock
      .on(GetQueryResultsCommand)
      .resolvesOnce({ status: 'Scheduled' })
      .resolvesOnce({ status: 'Running' })
      .resolves({
        status: 'Complete',
        results: [
          [
            { field: '@timestamp', value: '2026-12-21 23:54:19.480' },
            { field: '@message', value: 'hello' },
            { field: '@ptr' },
          ],
        ],
      })
    const rows = await query()(eventQuery(EVENT_ID), 100, 200)

    expect(rows).toEqual([{ '@timestamp': '2026-12-21 23:54:19.480', '@message': 'hello' }])
    expect(logsMock.commandCalls(StartQueryCommand)[0]!.args[0].input).toEqual({
      queryString: eventQuery(EVENT_ID),
      startTime: 100,
      endTime: 200,
    })
    expect(logsMock.commandCalls(GetQueryResultsCommand)).toHaveLength(3)
  })

  it('returns no rows for a complete query without results', async () => {
    logsMock.on(StartQueryCommand).resolves({ queryId: 'q-1' })
    logsMock.on(GetQueryResultsCommand).resolves({ status: 'Complete' })
    expect(await query()(eventQuery(EVENT_ID), 100, 200)).toEqual([])
  })

  it('fails on a query that failed, was cancelled or timed out', async () => {
    logsMock.on(StartQueryCommand).resolves({ queryId: 'q-1' })
    for (const status of ['Failed', 'Cancelled', 'Timeout', 'Unknown'] as const) {
      logsMock.on(GetQueryResultsCommand).resolves({ status })
      await expect(query()(eventQuery(EVENT_ID), 100, 200)).rejects.toThrow(`status ${status}`)
    }
  })

  it('gives up on a query that keeps running', async () => {
    logsMock.on(StartQueryCommand).resolves({ queryId: 'q-1' })
    logsMock.on(GetQueryResultsCommand).resolves({ status: 'Running' })
    await expect(query()(eventQuery(EVENT_ID), 100, 200)).rejects.toThrow(/still running/)
    expect(logsMock.commandCalls(GetQueryResultsCommand)).toHaveLength(5)
  })

  it('fails when no query starts', async () => {
    logsMock.on(StartQueryCommand).resolves({})
    await expect(query()(eventQuery(EVENT_ID), 100, 200)).rejects.toThrow(/no query/)
  })

  it('reads the ledger row of the event, and only the fields the trace shows', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { ...ledgerRow, pk: `EV#${EVENT_ID}`, sk: 'META', gsi1pk: 'x', archivedAt: 3 },
    })
    const read = ledgerReader(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'wos-ledger')
    expect(await read(EVENT_ID)).toEqual({ ...ledgerRow, archivedAt: undefined })
    expect(ddbMock.commandCalls(GetCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'wos-ledger',
      Key: { pk: `EV#${EVENT_ID}`, sk: 'META' },
      ExpressionAttributeNames: { '#type': 'type', '#status': 'status' },
    })

    ddbMock.on(GetCommand).resolves({ Item: { eventId: EVENT_ID } })
    expect(await read(EVENT_ID)).toMatchObject({ eventId: EVENT_ID, tripId: null })
    ddbMock.on(GetCommand).resolves({})
    expect(await read(EVENT_ID)).toBeUndefined()
  })

  it('reads the ledger only when WOS_LEDGER_TABLE is set', () => {
    expect(awsPorts({}).getLedgerRow).toBeUndefined()
    expect(awsPorts({ WOS_LEDGER_TABLE: 'wos-ledger' }).getLedgerRow).toBeTypeOf('function')
  })
})
