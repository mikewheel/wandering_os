import { afterEach, describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import { WorkloadIdentityError } from '@anthropic-ai/sdk/lib/credentials/types'
import { mockClient } from 'aws-sdk-client-mock'
import { createLogger, newSeq, type Envelope } from '@wos/shared'
import { createReplyEmitter } from '../src/emit.js'
import { createResponderHandler, handler } from '../src/handler.js'
import type { ResponderPorts } from '../src/respond.js'
import { fakeAnthropic, type FakeAnthropic } from './fake-anthropic.js'

const kafkaEvent = (values: string[]) => ({
  records: {
    'wos.bot.jobs.v1-0': values.map((value, i) => ({
      topic: 'wos.bot.jobs.v1',
      partition: 0,
      offset: i,
      timestamp: 0,
      key: null,
      value: Buffer.from(value).toString('base64'),
      headers: [],
    })),
  },
})

const job: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000042',
  type: 'note',
  createdAt: '2026-06-28T20:55:00.000Z',
  tzOffsetMin: -420,
  tripId: null,
  streamSessionId: null,
  text: '@bot how is the trail looking?',
  meta: {},
}

/** A container whose sign-in to Anthropic is already confirmed. */
const signedIn = () => ({ confirm: vi.fn(async () => {}), jobFailed: vi.fn() })

const makePorts = () => {
  const emitted: Envelope[] = []
  const ports: ResponderPorts = {
    graphRead: async () => [],
    provider: { reply: vi.fn(async () => 'reply text') },
    fetchImage: vi.fn(async () => ({ mediaType: 'image/jpeg' as const, base64: '' })),
    reserveDailySlot: vi.fn(async () => true),
    listInboxAskedGaps: vi.fn(async () => []),
    loadZones: vi.fn(async () => []),
    claimCapNotice: vi.fn(async () => false),
    isDeleted: vi.fn(async () => false),
    emitReply: vi.fn(async (reply: Envelope) => {
      emitted.push(reply)
    }),
  }
  return { ports, emitted }
}

describe('responder handler (ESM consumer on wos.bot.jobs.v1)', () => {
  it('decodes the job topic envelope and emits a reply', async () => {
    const { ports, emitted } = makePorts()
    const signIn = signedIn()
    await createResponderHandler(ports, signIn)(kafkaEvent([JSON.stringify(job)]))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.type).toBe('bot_reply')
    expect(emitted[0]!.meta.replyTo).toBe(job.eventId)
    expect(signIn.jobFailed).not.toHaveBeenCalled()
  })

  it('throws on poison records so the ESM retries → DLT (§8.3)', async () => {
    const { ports } = makePorts()
    await expect(
      createResponderHandler(ports, signedIn())(kafkaEvent(['{"schema":9,"nope":true}'])),
    ).rejects.toThrow()
  })

  it('hands the error of a failed job to the sign-in gate, then throws it', async () => {
    const { ports, emitted } = makePorts()
    const failure = new Error('token renewal refused')
    vi.mocked(ports.provider.reply).mockRejectedValueOnce(failure)
    const signIn = signedIn()

    await expect(createResponderHandler(ports, signIn)(kafkaEvent([JSON.stringify(job)]))).rejects.toBe(failure)
    expect(signIn.jobFailed).toHaveBeenCalledExactlyOnceWith(failure)
    expect(emitted).toHaveLength(0)
  })

  it('duplicate delivery yields byte-identical reply envelopes modulo createdAt (produce dedupes on eventId)', async () => {
    const { ports, emitted } = makePorts()
    const handler = createResponderHandler(ports, signedIn())
    await handler(kafkaEvent([JSON.stringify(job)]))
    await handler(kafkaEvent([JSON.stringify(job)]))
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.eventId).toBe(emitted[0]!.eventId)
  })

  it('duplicate delivery leaves exactly ONE inbox row (the redelivered put overwrites, not appends)', async () => {
    const ddbMock = mockClient(DynamoDBDocumentClient)
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
    const inbox = new Map<string, Record<string, unknown>>()
    ddbMock.on(PutCommand).callsFake((input) => {
      inbox.set(`${input.Item.pk}|${input.Item.sk}`, input.Item)
      return {}
    })
    // A faithful /v1/produce fake: the ledger mints one seq per eventId and
    // echoes the ORIGINAL on duplicate POSTs — the contract produce.test.ts
    // pins on the api side.
    const seqByEventId = new Map<string, string>()
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const envelope = JSON.parse((init.body as FormData).get('event') as string) as Envelope
      const duplicate = seqByEventId.has(envelope.eventId)
      if (!duplicate) seqByEventId.set(envelope.eventId, newSeq())
      return new Response(
        JSON.stringify({ eventId: envelope.eventId, duplicate, seq: seqByEventId.get(envelope.eventId) }),
        { status: 202 },
      )
    })
    const { ports } = makePorts()
    ports.emitReply = createReplyEmitter(
      ddb,
      { produceUrl: 'https://api.example/v1/produce', ownerToken: 't', inboxTable: 'wos-inbox' },
      fetchFn as unknown as typeof fetch,
    )
    const handler = createResponderHandler(ports, signedIn())
    await handler(kafkaEvent([JSON.stringify(job)]))
    await handler(kafkaEvent([JSON.stringify(job)]))

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(inbox.size).toBe(1)
    const row = [...inbox.values()][0]!
    expect((row.envelope as Envelope).type).toBe('bot_reply')
    expect((row.envelope as Envelope).meta.replyTo).toBe(job.eventId)
    ddbMock.restore()
  })

  it('confirms the sign-in before it parses a job, and stops there when it fails', async () => {
    const { ports, emitted } = makePorts()
    const refused = new Error('sign-in refused')
    const signIn = signedIn()
    signIn.confirm.mockRejectedValue(refused)
    const handle = createResponderHandler(ports, signIn)

    await expect(handle(kafkaEvent([JSON.stringify(job)]))).rejects.toBe(refused)
    // A record that cannot be parsed would throw a different error if it were read.
    await expect(handle(kafkaEvent(['not an envelope']))).rejects.toBe(refused)
    expect(ports.reserveDailySlot).not.toHaveBeenCalled()
    expect(ports.provider.reply).not.toHaveBeenCalled()
    expect(emitted).toHaveLength(0)
  })

  it('a bot_reply job on the topic is skipped without touching any port (loop guard end-to-end)', async () => {
    const { ports, emitted } = makePorts()
    await createResponderHandler(ports, signedIn())(
      kafkaEvent([JSON.stringify({ ...job, type: 'bot_reply', meta: { replyTo: 'x' } })]),
    )
    expect(emitted).toHaveLength(0)
    expect(ports.provider.reply).not.toHaveBeenCalled()
    expect(ports.reserveDailySlot).not.toHaveBeenCalled()
  })
})

const SECRET_ARNS = [
  'WOS_KAFKA_SECRET_ARN',
  'WOS_GRAPH_SECRET_ARN',
  'WOS_ORIGIN_VERIFY_SECRET_ARN',
  'WOS_OWNER_TOKEN_SECRET_ARN',
]

/**
 * The exported `handler` in a new container: the module is loaded again, so
 * nothing is cached. STS, DynamoDB and api.anthropic.com are stand-ins.
 */
const coldStart = async (anthropic: FakeAnthropic) => {
  for (const name of SECRET_ARNS) vi.stubEnv(name, '')
  vi.stubEnv('AWS_REGION', 'us-east-1')
  vi.stubEnv('ANTHROPIC_FEDERATION_RULE_ID', 'fdrl_test')
  vi.stubEnv('ANTHROPIC_ORGANIZATION_ID', '00000000-0000-4000-8000-000000000000')
  vi.stubEnv('ANTHROPIC_SERVICE_ACCOUNT_ID', 'svac_test')
  vi.stubEnv('ANTHROPIC_WORKSPACE_ID', 'wrkspc_test')
  vi.stubEnv('WOS_GRAPH_MODE', 'aura')
  vi.stubEnv('WOS_GRAPH_URI', 'bolt://localhost:7687')
  vi.stubEnv('WOS_INBOX_TABLE', 'wos-inbox')
  vi.stubEnv('WOS_LEDGER_TABLE', 'wos-ledger')
  vi.stubEnv('WOS_ZONES_TABLE', 'wos-zones')
  vi.stubGlobal('fetch', anthropic.fetch)
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    lines.push(String(line))
  })
  vi.resetModules()
  const { handler: coldHandler } = await import('../src/handler.js')
  const named = (msg: string) =>
    lines
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === msg)
  return { handler: coldHandler, named }
}

describe('the deployed entry point', () => {
  const stsMock = mockClient(STSClient)
  const ddbMock = mockClient(DynamoDBDocumentClient)

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    stsMock.reset()
    ddbMock.reset()
  })

  it('fails at startup, before it reads a job, when the federation IDs are missing', async () => {
    for (const name of [...SECRET_ARNS, 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID']) {
      vi.stubEnv(name, '')
    }
    // A record that cannot be parsed would throw a different error if it were read.
    await expect(handler(kafkaEvent(['not an envelope']))).rejects.toThrow(
      /ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID must be set/,
    )
  })

  it('confirms the sign-in on an empty batch, and touches nothing else', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({ WebIdentityToken: 'jwt-1' })
    const anthropic = fakeAnthropic()
    const { handler: coldHandler, named } = await coldStart(anthropic)

    await coldHandler({ records: {} })

    expect(anthropic.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/oauth/token',
      'GET /v1/models',
    ])
    expect(stsMock.commandCalls(GetWebIdentityTokenCommand)).toHaveLength(1)
    expect(named('anthropic sign-in confirmed')).toEqual([
      expect.objectContaining({ federationRuleId: 'fdrl_test', workspaceId: 'wrkspc_test' }),
    ])
    expect(ddbMock.calls()).toHaveLength(0)
  })

  it('stops a @bot job at the sign-in check, before the daily counter, when Anthropic refuses the exchange', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({ WebIdentityToken: 'jwt-1' })
    ddbMock.resolves({})
    const anthropic = fakeAnthropic({ exchangeStatus: 401 })
    const { handler: coldHandler, named } = await coldStart(anthropic)

    await expect(coldHandler(kafkaEvent([JSON.stringify(job)]))).rejects.toBeInstanceOf(WorkloadIdentityError)

    expect(named('anthropic sign-in failed')).toEqual([
      expect.objectContaining({ step: 'token-exchange', status: 401 }),
    ])
    expect(ddbMock.calls()).toHaveLength(0)
    expect(anthropic.to('/v1/messages')).toHaveLength(0)
  })

  it('ends the job of a question that the ledger table has as deleted, before the daily counter', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({ WebIdentityToken: 'jwt-1' })
    ddbMock.on(GetCommand).resolves({})
    ddbMock
      .on(GetCommand, { TableName: 'wos-ledger', Key: { pk: 'REV#UNTRIPPED', sk: job.eventId } })
      .resolves({ Item: { deletedAt: '2026-06-28T21:00:00.000Z' } })
    const anthropic = fakeAnthropic()
    const { handler: coldHandler, named } = await coldStart(anthropic)

    await coldHandler(kafkaEvent([JSON.stringify(job)]))

    expect(named('job processed')).toEqual([expect.objectContaining({ outcome: 'skipped_deleted' })])
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0)
    expect(anthropic.to('/v1/messages')).toHaveLength(0)
  })
})

describe('log lines (docs/OBSERVABILITY.md)', () => {
  const REQUEST_ID = 'Ix2rChLRIAMEZIw='
  type Line = Record<string, unknown>
  const capture = (timeline: string[] = []) => {
    const lines: Line[] = []
    const log = createLogger('responder', (line) => {
      const parsed = JSON.parse(line) as Line
      timeline.push(String(parsed.msg))
      lines.push(parsed)
    })
    return { lines, log }
  }
  const esmEvent = (records: { value: string; headers?: Record<string, string> }[]) => ({
    records: {
      'wos.bot.jobs.v1-0': records.map((r, i) => ({
        topic: 'wos.bot.jobs.v1',
        partition: 0,
        offset: 40 + i,
        timestamp: Date.now() - 900,
        key: null,
        value: Buffer.from(r.value).toString('base64'),
        headers: Object.entries(r.headers ?? {}).map(([name, value]) => ({
          [name]: [...Buffer.from(value)],
        })),
      })),
    },
  })

  it('names every job of the batch before the sign-in check, so a failed check still names them', async () => {
    const { ports } = makePorts()
    const timeline: string[] = []
    const { lines, log } = capture(timeline)
    const signIn = signedIn()
    signIn.confirm.mockImplementation(async () => {
      timeline.push('confirm')
      throw new Error('sign-in refused')
    })

    await expect(
      createResponderHandler(ports, signIn, log)(esmEvent([{ value: JSON.stringify(job) }])),
    ).rejects.toThrow('sign-in refused')
    expect(timeline).toEqual(['batch', 'confirm'])
    expect(lines[0]).toMatchObject({
      level: 'info',
      component: 'responder',
      msg: 'batch',
      count: 1,
      eventIds: [job.eventId],
      spans: ['wos.bot.jobs.v1/0:40'],
    })
  })

  it('logs job processed with the record fields, the outcome, tookMs and the id of the reply', async () => {
    const { ports, emitted } = makePorts()
    const { lines, log } = capture()
    await createResponderHandler(ports, signedIn(), log)(
      esmEvent([{ value: JSON.stringify(job), headers: { 'wos-request-id': REQUEST_ID } }]),
    )
    const processed = lines.find((line) => line.msg === 'job processed')
    expect(processed).toMatchObject({
      eventId: job.eventId,
      type: 'note',
      tripId: null,
      topic: 'wos.bot.jobs.v1',
      partition: 0,
      offset: 40,
      outcome: 'replied',
      requestId: REQUEST_ID,
      replyEventId: emitted[0]!.eventId,
    })
    expect(processed!.lagMs).toBeGreaterThanOrEqual(900)
    expect(processed!.tookMs).toBeGreaterThanOrEqual(0)
    expect(processed).not.toHaveProperty('text')
  })

  it('leaves out replyEventId for a job that sends no reply', async () => {
    const { ports } = makePorts()
    const { lines, log } = capture()
    await createResponderHandler(ports, signedIn(), log)(
      esmEvent([{ value: JSON.stringify({ ...job, type: 'bot_reply', meta: { replyTo: 'x' } }) }]),
    )
    const processed = lines.find((line) => line.msg === 'job processed')
    expect(processed).toMatchObject({ outcome: 'skipped_bot_reply' })
    expect(processed).not.toHaveProperty('replyEventId')
  })

  it('a redelivered job logs the same reply id again', async () => {
    const { ports } = makePorts()
    const { lines, log } = capture()
    const handle = createResponderHandler(ports, signedIn(), log)
    const event = esmEvent([{ value: JSON.stringify(job) }])
    await handle(event)
    await handle(event)
    const replies = lines.filter((line) => line.msg === 'job processed').map((line) => line.replyEventId)
    expect(replies).toHaveLength(2)
    expect(replies[0]).toEqual(expect.any(String))
    expect(replies[0]).toBe(replies[1])
  })

  it('logs record failed for a job that cannot be parsed, before it throws', async () => {
    const { ports } = makePorts()
    const { lines, log } = capture()
    const signIn = signedIn()
    await expect(
      createResponderHandler(ports, signIn, log)(esmEvent([{ value: '{"schema":9,"nope":true}' }])),
    ).rejects.toThrow()
    expect(lines.at(-1)).toMatchObject({
      level: 'error',
      msg: 'record failed',
      topic: 'wos.bot.jobs.v1',
      offset: 40,
      err: expect.stringMatching(/^ZodError/),
    })
    expect(signIn.jobFailed).not.toHaveBeenCalled()
  })

  it('logs record failed before it hands the error to the sign-in gate', async () => {
    const { ports } = makePorts()
    vi.mocked(ports.provider.reply).mockRejectedValueOnce(new Error('token renewal refused'))
    const timeline: string[] = []
    const { lines, log } = capture(timeline)
    const signIn = signedIn()
    signIn.jobFailed.mockImplementation(() => timeline.push('jobFailed'))

    await expect(
      createResponderHandler(ports, signIn, log)(esmEvent([{ value: JSON.stringify(job) }])),
    ).rejects.toThrow('token renewal refused')
    expect(timeline).toEqual(['batch', 'record failed', 'jobFailed'])
    expect(lines.at(-1)).toMatchObject({
      level: 'error',
      eventId: job.eventId,
      offset: 40,
      err: 'Error: token renewal refused',
    })
  })

  it('answers as usual when the log sink throws', async () => {
    const { ports, emitted } = makePorts()
    const log = createLogger('responder', () => {
      throw new Error('EPIPE')
    })
    await createResponderHandler(ports, signedIn(), log)(esmEvent([{ value: JSON.stringify(job) }]))
    expect(emitted).toHaveLength(1)
  })
})
