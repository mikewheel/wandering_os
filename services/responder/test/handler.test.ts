import { afterEach, describe, expect, it, vi } from 'vitest'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { newSeq, type Envelope } from '@wos/shared'
import { createReplyEmitter } from '../src/emit.js'
import { createResponderHandler, handler } from '../src/handler.js'
import type { ResponderPorts } from '../src/respond.js'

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

  it('confirms the sign-in before it reads the batch, and stops there when it fails', async () => {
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

describe('the deployed entry point', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('fails at startup, before it reads a job, when the federation IDs are missing', async () => {
    for (const name of [
      'WOS_KAFKA_SECRET_ARN',
      'WOS_GRAPH_SECRET_ARN',
      'WOS_ORIGIN_VERIFY_SECRET_ARN',
      'WOS_OWNER_TOKEN_SECRET_ARN',
      'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID',
    ]) {
      vi.stubEnv(name, '')
    }
    // A record that cannot be parsed would throw a different error if it were read.
    await expect(handler(kafkaEvent(['not an envelope']))).rejects.toThrow(
      /ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID must be set/,
    )
  })
})
