import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import { mockClient } from 'aws-sdk-client-mock'
import {
  ANTHROPIC_API_URL,
  IdentityTokenError,
  createIdentityTokenProvider,
  federationSettingsFromEnv,
  fetchWithTimeout,
} from '../src/federation.js'

const sts = new STSClient({ region: 'us-east-1' })
const stsMock = mockClient(sts)

const IDS = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000000',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
}

describe('federationSettingsFromEnv', () => {
  it('reads the four IDs', () => {
    expect(federationSettingsFromEnv(IDS)).toEqual({
      federationRuleId: 'fdrl_test',
      organizationId: '00000000-0000-4000-8000-000000000000',
      serviceAccountId: 'svac_test',
      workspaceId: 'wrkspc_test',
    })
  })

  it('leaves out the service account and the workspace when they are unset, as the exchange allows', () => {
    expect(
      federationSettingsFromEnv({
        ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
        ANTHROPIC_ORGANIZATION_ID: 'org',
        ANTHROPIC_WORKSPACE_ID: '',
      }),
    ).toEqual({ federationRuleId: 'fdrl_test', organizationId: 'org' })
  })

  it('names the missing rule ID', () => {
    expect(() => federationSettingsFromEnv({ ...IDS, ANTHROPIC_FEDERATION_RULE_ID: undefined })).toThrow(
      /ANTHROPIC_FEDERATION_RULE_ID must be set/,
    )
  })

  it('names the missing organization ID, and treats an empty value as missing', () => {
    expect(() => federationSettingsFromEnv({ ...IDS, ANTHROPIC_ORGANIZATION_ID: '' })).toThrow(
      /ANTHROPIC_ORGANIZATION_ID must be set/,
    )
  })

  it('names both when both are missing', () => {
    expect(() => federationSettingsFromEnv({})).toThrow(
      /ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID must be set/,
    )
  })
})

describe('createIdentityTokenProvider: AWS STS GetWebIdentityToken', () => {
  beforeEach(() => stsMock.reset())

  it('asks for an RS256 token for the Anthropic audience that lives 300 seconds', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({ WebIdentityToken: 'jwt-1' })
    await expect(createIdentityTokenProvider(sts)()).resolves.toBe('jwt-1')

    const calls = stsMock.commandCalls(GetWebIdentityTokenCommand)
    expect(calls).toHaveLength(1)
    // The role's policy allows exactly this request, so the whole input is pinned.
    expect(calls[0]!.args[0].input).toEqual({
      Audience: ['https://api.anthropic.com'],
      SigningAlgorithm: 'RS256',
      DurationSeconds: 300,
    })
    expect(ANTHROPIC_API_URL).toBe('https://api.anthropic.com')
  })

  it('calls STS again on every call: Anthropic accepts each token once', async () => {
    stsMock
      .on(GetWebIdentityTokenCommand)
      .resolvesOnce({ WebIdentityToken: 'jwt-1' })
      .resolvesOnce({ WebIdentityToken: 'jwt-2' })
      .resolves({ WebIdentityToken: 'jwt-3' })
    const identityToken = createIdentityTokenProvider(sts)

    await expect(identityToken()).resolves.toBe('jwt-1')
    await expect(identityToken()).resolves.toBe('jwt-2')
    await expect(identityToken()).resolves.toBe('jwt-3')
    expect(stsMock.commandCalls(GetWebIdentityTokenCommand)).toHaveLength(3)
  })

  it('bounds the call with an abort signal', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({ WebIdentityToken: 'jwt-1' })
    await createIdentityTokenProvider(sts)()
    // The mock types a call as the command alone; the send options follow it.
    const args: unknown[] = stsMock.commandCalls(GetWebIdentityTokenCommand)[0]!.args
    expect((args[1] as { abortSignal?: unknown }).abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('reports a timeout as a timeout', async () => {
    stsMock.on(GetWebIdentityTokenCommand).callsFake(
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('Request aborted')), 30)),
    )
    await expect(createIdentityTokenProvider(sts, 5)()).rejects.toThrow(
      /AWS STS did not issue an identity token: no answer within 5 ms/,
    )
  })

  it('wraps a refusal so the failing step is named, and keeps the AWS error as the cause', async () => {
    const denied = Object.assign(new Error('not authorized to perform: sts:GetWebIdentityToken'), {
      name: 'AccessDenied',
    })
    stsMock.on(GetWebIdentityTokenCommand).rejects(denied)

    const error = await createIdentityTokenProvider(sts)().catch((err: unknown) => err)
    expect(error).toBeInstanceOf(IdentityTokenError)
    expect((error as Error).message).toBe(
      'AWS STS did not issue an identity token: AccessDenied: not authorized to perform: sts:GetWebIdentityToken',
    )
    expect((error as Error).cause).toBe(denied)
  })

  it('fails when STS answers without a token', async () => {
    stsMock.on(GetWebIdentityTokenCommand).resolves({})
    await expect(createIdentityTokenProvider(sts)()).rejects.toThrow(IdentityTokenError)
  })

  it('sends the request to the STS endpoint of the client\'s region, which is the only kind that has this operation', async () => {
    const sent: { hostname: string; body: string }[] = []
    const regional = new STSClient({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
      requestHandler: {
        handle: async (request: { hostname: string; body?: unknown }) => {
          sent.push({ hostname: request.hostname, body: String(request.body) })
          throw new Error('no network in tests')
        },
      },
    })

    await expect(createIdentityTokenProvider(regional)()).rejects.toThrow(/no network in tests/)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.hostname).toBe('sts.us-east-1.amazonaws.com')
    const params = new URLSearchParams(sent[0]!.body)
    expect(params.get('Action')).toBe('GetWebIdentityToken')
    expect(params.get('Audience.member.1')).toBe('https://api.anthropic.com')
    expect(params.get('SigningAlgorithm')).toBe('RS256')
    expect(params.get('DurationSeconds')).toBe('300')
  })
})

describe('fetchWithTimeout: the token exchange cannot hang', () => {
  it('passes the request through and adds an abort signal', async () => {
    const inner = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('ok'))
    const response = await fetchWithTimeout(1_000, inner)('https://api.anthropic.com/v1/oauth/token', {
      method: 'POST',
      body: '{}',
    })

    expect(await response.text()).toBe('ok')
    expect(inner).toHaveBeenCalledTimes(1)
    const [input, init] = inner.mock.calls[0]!
    expect(input).toBe('https://api.anthropic.com/v1/oauth/token')
    expect(init).toMatchObject({ method: 'POST', body: '{}' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(init?.signal?.aborted).toBe(false)
  })

  it('aborts a request that gets no answer in time', async () => {
    const hung = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    await expect(fetchWithTimeout(10, hung)('https://api.anthropic.com/v1/oauth/token')).rejects.toMatchObject({
      name: 'TimeoutError',
    })
  })

  it("keeps the caller's own signal working", async () => {
    const inner = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('ok'))
    const controller = new AbortController()
    await fetchWithTimeout(1_000, inner)('https://api.anthropic.com/v1/oauth/token', {
      signal: controller.signal,
    })
    const signal = inner.mock.calls[0]![1]!.signal!
    expect(signal.aborted).toBe(false)
    controller.abort()
    expect(signal.aborted).toBe(true)
  })
})
