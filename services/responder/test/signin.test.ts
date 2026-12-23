import { beforeEach, describe, expect, it, vi } from 'vitest'
import Anthropic from '@anthropic-ai/sdk'
import { WorkloadIdentityError } from '@anthropic-ai/sdk/lib/credentials/types'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { createLogger, type Envelope } from '@wos/shared'
import { createDdbDailyCap } from '../src/cap.js'
import { IdentityTokenError } from '../src/federation.js'
import { createResponderHandler } from '../src/handler.js'
import { createAnthropicProvider, type SignIn } from '../src/provider.js'
import type { ResponderPorts } from '../src/respond.js'
import { SIGN_IN_HISTORY_URL, createSignInGate, describeSignInFailure } from '../src/signin.js'
import { fakeAnthropic } from './fake-anthropic.js'

const SETTINGS = {
  federationRuleId: 'fdrl_test',
  organizationId: '00000000-0000-4000-8000-000000000000',
  serviceAccountId: 'svac_test',
  workspaceId: 'wrkspc_test',
}

const SIGN_IN: SignIn = {
  federationRuleId: 'fdrl_test',
  serviceAccountId: 'svac_test',
  organizationId: '00000000-0000-4000-8000-000000000000',
  workspaceId: 'wrkspc_test',
  requestId: 'req_models',
}

/** A logger that keeps its lines, parsed. */
const captureLog = () => {
  const lines: Record<string, unknown>[] = []
  const log = createLogger('responder', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
  return { log, lines, named: (msg: string) => lines.filter((line) => line.msg === msg) }
}

const refusedExchange = () =>
  new WorkloadIdentityError('Token exchange failed with status 401', 401, 'Authentication failed', 'req_exchange')

const apiError = (status: number, type: string) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type, message: type } }, undefined, new Headers())

describe('createSignInGate: sign-in is confirmed once per container', () => {
  it('logs which credential and workspace answered, once', async () => {
    const { log, lines } = captureLog()
    const confirmSignIn = vi.fn(async () => SIGN_IN)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)

    await gate.confirm()
    await gate.confirm()
    await gate.confirm()

    expect(confirmSignIn).toHaveBeenCalledTimes(1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'anthropic sign-in confirmed',
      credential: 'workload identity federation',
      federationRuleId: 'fdrl_test',
      serviceAccountId: 'svac_test',
      organizationId: '00000000-0000-4000-8000-000000000000',
      workspaceId: 'wrkspc_test',
      requestId: 'req_models',
    })
  })

  it('logs a failure with what to check, throws it, and tries again on the next call', async () => {
    const { log, lines, named } = captureLog()
    const refusal = refusedExchange()
    const confirmSignIn = vi.fn(async () => SIGN_IN).mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)

    await expect(gate.confirm()).rejects.toBe(refusal)
    await expect(gate.confirm()).rejects.toBe(refusal)
    expect(confirmSignIn).toHaveBeenCalledTimes(2)
    expect(named('anthropic sign-in failed')).toHaveLength(2)
    expect(lines[0]).toMatchObject({
      level: 'error',
      msg: 'anthropic sign-in failed',
      step: 'token-exchange',
      status: 401,
      requestId: 'req_exchange',
      federationRuleId: 'fdrl_test',
      serviceAccountId: 'svac_test',
      workspaceId: 'wrkspc_test',
      error: 'WorkloadIdentityError: Token exchange failed with status 401',
    })
    expect(lines[0]!.action).toContain(SIGN_IN_HISTORY_URL)

    await gate.confirm()
    await gate.confirm()
    expect(confirmSignIn).toHaveBeenCalledTimes(3)
    expect(named('anthropic sign-in confirmed')).toHaveLength(1)
  })

  it('runs one check for calls that arrive together', async () => {
    const { log } = captureLog()
    const confirmSignIn = vi.fn(async () => SIGN_IN)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)

    await Promise.all([gate.confirm(), gate.confirm(), gate.confirm()])
    expect(confirmSignIn).toHaveBeenCalledTimes(1)
  })

  it('checks again after a job fails on the sign-in, and logs that failure', async () => {
    const { log, named } = captureLog()
    const confirmSignIn = vi.fn(async () => SIGN_IN)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)
    await gate.confirm()

    gate.jobFailed(refusedExchange())

    expect(named('anthropic sign-in failed')).toEqual([
      expect.objectContaining({
        level: 'error',
        step: 'token-exchange',
        status: 401,
        requestId: 'req_exchange',
        federationRuleId: 'fdrl_test',
        serviceAccountId: 'svac_test',
        workspaceId: 'wrkspc_test',
        error: 'WorkloadIdentityError: Token exchange failed with status 401',
      }),
    ])
    await gate.confirm()
    await gate.confirm()
    expect(confirmSignIn).toHaveBeenCalledTimes(2)
    expect(named('anthropic sign-in confirmed')).toHaveLength(2)
  })

  it.each([
    ['AWS STS issued no identity token', new IdentityTokenError('AWS STS did not issue an identity token: AccessDenied')],
    ['Anthropic refused the exchange', refusedExchange()],
    ['the API refused the access token', apiError(401, 'authentication_error')],
    ['the API would not serve the access token', apiError(403, 'permission_error')],
  ])('counts a job that failed because %s as a failed sign-in', async (_reason, err) => {
    const { log, named } = captureLog()
    const confirmSignIn = vi.fn(async () => SIGN_IN)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)
    await gate.confirm()

    gate.jobFailed(err)
    await gate.confirm()

    expect(named('anthropic sign-in failed')).toHaveLength(1)
    expect(confirmSignIn).toHaveBeenCalledTimes(2)
  })

  it('stays confirmed, and logs nothing, when a job fails for another reason', async () => {
    const { log, lines } = captureLog()
    const confirmSignIn = vi.fn(async () => SIGN_IN)
    const gate = createSignInGate({ settings: SETTINGS, confirmSignIn }, log)
    await gate.confirm()

    gate.jobFailed(new Error('graph unavailable'))
    gate.jobFailed(apiError(529, 'overloaded_error'))
    await gate.confirm()

    expect(confirmSignIn).toHaveBeenCalledTimes(1)
    expect(lines.map((line) => line.msg)).toEqual(['anthropic sign-in confirmed'])
  })
})

describe('describeSignInFailure: what an operator should check', () => {
  it('a refused exchange: the reason is in the Console history, not in the response', () => {
    const failure = describeSignInFailure(refusedExchange())
    expect(failure).toMatchObject({ step: 'token-exchange', status: 401, requestId: 'req_exchange' })
    expect(SIGN_IN_HISTORY_URL).toBe('https://platform.claude.com/keys/workload-identity?tab=history')
    expect(failure.action).toContain(SIGN_IN_HISTORY_URL)
    expect(failure.action).toMatch(/ResponderRoleArn/)
  })

  it('an exchange request Anthropic calls malformed: the IDs are wrong', () => {
    const failure = describeSignInFailure(
      new WorkloadIdentityError('Token exchange failed with status 400', 400, 'invalid federation_rule_id', 'req_1'),
    )
    expect(failure).toMatchObject({ step: 'token-exchange', status: 400, requestId: 'req_1' })
    expect(failure.action).toMatch(/infra\/cdk\.json/)
  })

  it('an exchange that got no answer', () => {
    const failure = describeSignInFailure(
      new WorkloadIdentityError('Failed to reach token endpoint https://api.anthropic.com/v1/oauth/token: TimeoutError'),
    )
    expect(failure).toMatchObject({ step: 'token-exchange', status: null, requestId: null })
    expect(failure.action).not.toContain(SIGN_IN_HISTORY_URL)
  })

  it('no AWS identity token: the role policy or the account setting', () => {
    const denied = Object.assign(new Error('not authorized to perform: sts:GetWebIdentityToken'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403, requestId: 'aws-request-1' },
    })
    const failure = describeSignInFailure(
      new IdentityTokenError('AWS STS did not issue an identity token: AccessDenied', { cause: denied }),
    )
    expect(failure).toMatchObject({ step: 'aws-identity-token', status: 403, requestId: 'aws-request-1' })
    expect(failure.action).toMatch(/sts:GetWebIdentityToken/)
    expect(failure.action).toMatch(/outbound web identity federation/)
  })

  it('an access token the API will not serve: the scope of the rule or the workspace membership', () => {
    const failure = describeSignInFailure(
      Anthropic.APIError.generate(
        403,
        { type: 'error', error: { type: 'permission_error', message: 'not allowed' } },
        undefined,
        new Headers({ 'request-id': 'req_models' }),
      ),
    )
    expect(failure).toMatchObject({ step: 'api-request', status: 403, requestId: 'req_models' })
    expect(failure.action).toMatch(/workspace:inference/)
  })

  it('an API error that will pass', () => {
    const failure = describeSignInFailure(
      Anthropic.APIError.generate(529, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, undefined, new Headers()),
    )
    expect(failure).toMatchObject({ step: 'api-request', status: 529 })
    expect(failure.action).toMatch(/next invocation/)
  })

  it('anything else', () => {
    expect(describeSignInFailure(new Error('boom'))).toMatchObject({ step: 'unknown', status: null, requestId: null })
  })
})

// The pieces together: the handler, the provider on the real SDK, and the
// daily cap on its DynamoDB counter. The network and AWS are stand-ins.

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

const IDS = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000000',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
}

const sts = new STSClient({ region: 'us-east-1' })
const stsMock = mockClient(sts)
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }))
const ddbMock = mockClient(ddb)

/** One warm container: built once, invoked many times. */
const container = (anthropic = fakeAnthropic()) => {
  const { log, named } = captureLog()
  const emitted: Envelope[] = []
  const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })
  const ports: ResponderPorts = {
    graphRead: async () => [],
    provider,
    fetchImage: vi.fn(async () => ({ mediaType: 'image/jpeg' as const, base64: '' })),
    reserveDailySlot: createDdbDailyCap(ddb, 'wos-inbox', 30, () => new Date('2026-07-02T18:00:00.000Z')),
    claimCapNotice: vi.fn(async () => false),
    isDeleted: vi.fn(async () => false),
    listInboxAskedGaps: vi.fn(async () => []),
    loadZones: vi.fn(async () => []),
    emitReply: vi.fn(async (reply: Envelope) => {
      emitted.push(reply)
    }),
    now: () => new Date('2026-07-02T18:00:00.000Z'),
  }
  return {
    invoke: createResponderHandler(ports, createSignInGate(provider, log)),
    anthropic,
    emitted,
    named,
  }
}

/** Writes to the day's counter, which is where a reply slot is spent. */
const slotsReserved = () =>
  ddbMock.commandCalls(UpdateCommand).filter((call) => call.args[0].input.Key?.pk === 'BOTCAP')

describe('a sign-in that fails costs no reply slot', () => {
  beforeEach(() => {
    stsMock.reset()
    ddbMock.reset()
    let issued = 0
    stsMock.on(GetWebIdentityTokenCommand).callsFake(() => ({ WebIdentityToken: `jwt-${(issued += 1)}` }))
    ddbMock.on(UpdateCommand).resolves({})
  })

  it('fails the invocation before the cap is touched when Anthropic refuses the exchange', async () => {
    const { invoke, anthropic, emitted, named } = container(fakeAnthropic({ exchangeStatus: 401 }))

    const error = await invoke(kafkaEvent([JSON.stringify(job)])).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WorkloadIdentityError)
    expect(slotsReserved()).toHaveLength(0)
    expect(ddbMock.calls()).toHaveLength(0)
    expect(anthropic.to('/v1/messages')).toHaveLength(0)
    expect(emitted).toHaveLength(0)

    const [line] = named('anthropic sign-in failed')
    expect(line).toMatchObject({ level: 'error', step: 'token-exchange', status: 401, requestId: 'req_exchange' })
    expect(line!.action).toContain(SIGN_IN_HISTORY_URL)
  })

  it('fails the invocation before the cap is touched when AWS issues no identity token', async () => {
    stsMock.on(GetWebIdentityTokenCommand).rejects(
      Object.assign(new Error('not authorized to perform: sts:GetWebIdentityToken'), { name: 'AccessDenied' }),
    )
    const { invoke, anthropic, named } = container()

    await expect(invoke(kafkaEvent([JSON.stringify(job)]))).rejects.toThrow(IdentityTokenError)

    expect(slotsReserved()).toHaveLength(0)
    expect(anthropic.requests).toHaveLength(0)
    expect(named('anthropic sign-in failed')[0]).toMatchObject({ step: 'aws-identity-token' })
  })

  it('tries again on every later invocation, and still reserves nothing while sign-in fails', async () => {
    const { invoke, anthropic, named } = container(fakeAnthropic({ exchangeStatus: 401 }))

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(invoke(kafkaEvent([JSON.stringify(job)]))).rejects.toBeInstanceOf(WorkloadIdentityError)
    }

    expect(anthropic.to('/v1/oauth/token')).toHaveLength(3)
    expect(named('anthropic sign-in failed')).toHaveLength(3)
    expect(slotsReserved()).toHaveLength(0)
  })

  it('answers once sign-in works, with one slot and the access token the check obtained', async () => {
    const { invoke, anthropic, emitted, named } = container(fakeAnthropic({ exchangeStatus: 401 }))
    await expect(invoke(kafkaEvent([JSON.stringify(job)]))).rejects.toBeInstanceOf(WorkloadIdentityError)

    anthropic.state.exchangeStatus = 200
    await invoke(kafkaEvent([JSON.stringify(job)]))

    expect(slotsReserved()).toHaveLength(1)
    expect(slotsReserved()[0]!.args[0].input.Key).toEqual({ pk: 'BOTCAP', sk: '2026-07-02' })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.text).toBe('A grounded reply.')
    expect(named('anthropic sign-in confirmed')).toHaveLength(1)

    // Two exchanges: the refused one, then the check. The reply made no third.
    expect(anthropic.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/oauth/token',
      'POST /v1/oauth/token',
      'GET /v1/models',
      'POST /v1/messages',
    ])
    expect(anthropic.to('/v1/models')[0]!.headers.get('authorization')).toBe('Bearer access-token-1')
    expect(anthropic.to('/v1/messages')[0]!.headers.get('authorization')).toBe('Bearer access-token-1')
  })

  it('checks once per container: later invocations go straight to the job', async () => {
    const { invoke, anthropic, named } = container()

    await invoke(kafkaEvent([JSON.stringify(job)]))
    await invoke(kafkaEvent([JSON.stringify({ ...job, eventId: '0197d2a6-0000-4000-8000-000000000043' })]))

    expect(anthropic.to('/v1/models')).toHaveLength(1)
    expect(named('anthropic sign-in confirmed')).toHaveLength(1)
    expect(slotsReserved()).toHaveLength(2)
    expect(anthropic.to('/v1/messages')).toHaveLength(2)
  })

  it('checks again before the retries of a job during which Anthropic refused to renew the token', async () => {
    // An access token with under 30 seconds left is renewed at the next request,
    // so each reply here renews the token the check obtained. A warm container
    // does the same when its 10-minute token runs out.
    const { invoke, anthropic, emitted, named } = container(fakeAnthropic({ expiresIn: 20 }))
    await invoke(kafkaEvent([JSON.stringify(job)]))
    expect(slotsReserved()).toHaveLength(1)

    anthropic.state.exchangeStatus = 401
    const next: Envelope = { ...job, eventId: '0197d2a6-0000-4000-8000-000000000043' }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(invoke(kafkaEvent([JSON.stringify(next)]))).rejects.toBeInstanceOf(WorkloadIdentityError)
    }

    // The first attempt had reserved its slot when the renewal failed. The
    // retries stopped at the check.
    expect(slotsReserved()).toHaveLength(2)
    expect(named('anthropic sign-in failed')).toHaveLength(3)
    expect(named('anthropic sign-in failed')[0]).toMatchObject({ step: 'token-exchange', status: 401 })
    expect(anthropic.to('/v1/models')).toHaveLength(1)

    anthropic.state.exchangeStatus = 200
    await invoke(kafkaEvent([JSON.stringify(next)]))

    expect(slotsReserved()).toHaveLength(3)
    expect(emitted.map((reply) => reply.meta.replyTo)).toEqual([job.eventId, next.eventId])
    expect(named('anthropic sign-in confirmed')).toHaveLength(2)
  })

  it('runs the check on an empty batch, which reserves nothing', async () => {
    const { invoke, anthropic, named } = container()

    await invoke({ records: {} })

    expect(anthropic.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/oauth/token',
      'GET /v1/models',
    ])
    expect(named('anthropic sign-in confirmed')).toHaveLength(1)
    expect(ddbMock.calls()).toHaveLength(0)
  })
})
