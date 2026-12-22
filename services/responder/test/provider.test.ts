import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import type { OIDCFederationConfig } from '@anthropic-ai/sdk/lib/credentials/oidc-federation'
import { mockClient } from 'aws-sdk-client-mock'

const create = vi.fn()
/** Options of every client the provider built. */
const constructed: Record<string, unknown>[] = []
/** Config of every federation credential the provider asked the SDK for. */
const federationConfigs: OIDCFederationConfig[] = []
const federationCredentials = async () => ({ token: 'access-token', expiresAt: null })

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create }
    constructor(options: Record<string, unknown>) {
      constructed.push(options)
    }
  },
}))

vi.mock('@anthropic-ai/sdk/lib/credentials/oidc-federation', () => ({
  oidcFederationProvider: (config: OIDCFederationConfig) => {
    federationConfigs.push(config)
    return federationCredentials
  },
}))

const { createAnthropicProvider, DEFAULT_MODEL } = await import('../src/provider.js')

const stsMock = mockClient(STSClient)

const IDS = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000000',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
  AWS_REGION: 'us-west-2',
}

const textResponse = (text: string) => ({
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
})

beforeEach(() => {
  create.mockReset()
  stsMock.reset()
  constructed.length = 0
  federationConfigs.length = 0
})

afterEach(() => vi.unstubAllEnvs())

describe('createAnthropicProvider: signing in (mocked Anthropic)', () => {
  it('builds its client with federation credentials for api.anthropic.com, and with no API key', () => {
    createAnthropicProvider(IDS)

    expect(constructed).toHaveLength(1)
    // Strict match: an `apiKey` or `authToken` option fails this, even one
    // whose value is undefined.
    expect(constructed[0]).toStrictEqual({
      baseURL: 'https://api.anthropic.com',
      credentials: federationCredentials,
    })
    expect(federationConfigs).toEqual([
      {
        federationRuleId: 'fdrl_test',
        organizationId: '00000000-0000-4000-8000-000000000000',
        serviceAccountId: 'svac_test',
        workspaceId: 'wrkspc_test',
        baseURL: 'https://api.anthropic.com',
        identityTokenProvider: expect.any(Function),
        fetch: expect.any(Function),
      },
    ])
  })

  it('builds the same client when an API key and an auth token are in the environment', () => {
    const stored = { ANTHROPIC_API_KEY: 'key-from-the-environment', ANTHROPIC_AUTH_TOKEN: 'token-from-the-environment' }
    for (const [name, value] of Object.entries(stored)) vi.stubEnv(name, value)

    createAnthropicProvider({ ...IDS, ...stored })

    expect(constructed).toHaveLength(1)
    expect(constructed[0]).toStrictEqual({
      baseURL: 'https://api.anthropic.com',
      credentials: federationCredentials,
    })
  })

  it("takes the identity token from STS in the function's region, again for every exchange", async () => {
    stsMock
      .on(GetWebIdentityTokenCommand)
      .resolvesOnce({ WebIdentityToken: 'jwt-1' })
      .resolvesOnce({ WebIdentityToken: 'jwt-2' })
    createAnthropicProvider(IDS)
    const { identityTokenProvider } = federationConfigs[0]!

    await expect(identityTokenProvider()).resolves.toBe('jwt-1')
    await expect(identityTokenProvider()).resolves.toBe('jwt-2')

    const calls = stsMock.commandCalls(GetWebIdentityTokenCommand)
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.args[0].input).toEqual({
        Audience: ['https://api.anthropic.com'],
        SigningAlgorithm: 'RS256',
        DurationSeconds: 300,
      })
      await expect((call.thisValue as STSClient).config.region()).resolves.toBe('us-west-2')
    }
  })

  it('sends the token exchange with a timeout signal, which the SDK does not set itself', async () => {
    const network = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('{}'))
    createAnthropicProvider(IDS, { fetch: network })

    await federationConfigs[0]!.fetch('https://api.anthropic.com/v1/oauth/token', { method: 'POST' })
    expect(network.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal)
    // API requests go through the same network, under the SDK's own timeout.
    expect(constructed[0]).toMatchObject({ fetch: network })
  })

  it('fails at startup, before any client exists, when a required ID is missing', () => {
    expect(() => createAnthropicProvider({ AWS_REGION: 'us-west-2' })).toThrow(
      /ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID must be set/,
    )
    expect(() => createAnthropicProvider({ ...IDS, ANTHROPIC_ORGANIZATION_ID: undefined })).toThrow(
      /ANTHROPIC_ORGANIZATION_ID must be set/,
    )
    expect(constructed).toHaveLength(0)
  })
})

describe('createAnthropicProvider (PRD §8.1 step 3 — mocked Anthropic)', () => {
  it('calls the messages API with the verified sonnet default, max_tokens 600, and the system prompt', async () => {
    create.mockResolvedValue(textResponse('A concrete, curious reply.'))
    const provider = createAnthropicProvider(IDS)
    const reply = await provider.reply({ system: 'You are the traveling companion…', context: 'Trip: …' })

    expect(reply).toBe('A concrete, curious reply.')
    // Exact-match on the WHOLE request object: a silent SDK/model default
    // regression (params added or dropped) must fail this test.
    expect(create).toHaveBeenCalledWith({
      model: DEFAULT_MODEL,
      max_tokens: 600,
      thinking: { type: 'disabled' },
      system: 'You are the traveling companion…',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Trip: …' }] }],
    })
  })

  it('explicitly disables thinking — sonnet-5 defaults to adaptive, and thinking tokens count toward max_tokens 600, which can truncate visible text to nothing', async () => {
    create.mockResolvedValue(textResponse('ok'))
    const provider = createAnthropicProvider(IDS)
    await provider.reply({ system: 's', context: 'c' })

    const request = create.mock.calls[0]![0]
    // The load-bearing trio: model, output budget, thinking OFF.
    expect(request.model).toBe(DEFAULT_MODEL)
    expect(request.max_tokens).toBe(600)
    expect(request.thinking).toEqual({ type: 'disabled' })
    // Deterministic call shape: no sampling params, no thinking budget —
    // API version 2026-10-21 rejects temperature/top_p/top_k on every model,
    // and sonnet-5 rejects budget_tokens.
    expect(request).not.toHaveProperty('temperature')
    expect(request).not.toHaveProperty('top_p')
    expect(request).not.toHaveProperty('top_k')
    expect(request.thinking).not.toHaveProperty('budget_tokens')
  })

  it('honors the WOS_MODEL env override (haiku fallback, PRD §8.2)', async () => {
    create.mockResolvedValue(textResponse('ok'))
    const provider = createAnthropicProvider({ ...IDS, WOS_MODEL: 'claude-haiku-4-5' })
    await provider.reply({ system: 's', context: 'c' })
    expect(create.mock.calls[0]![0].model).toBe('claude-haiku-4-5')
  })

  it('attaches the image as a base64 block ahead of the context text', async () => {
    create.mockResolvedValue(textResponse('I can see the pink boxes.'))
    const provider = createAnthropicProvider(IDS)
    await provider.reply({
      system: 's',
      context: 'ctx',
      image: { mediaType: 'image/jpeg', base64: 'aGk=' },
    })
    expect(create.mock.calls[0]![0].messages[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'aGk=' } },
      { type: 'text', text: 'ctx' },
    ])
  })

  it('joins multiple text blocks and trims', async () => {
    create.mockResolvedValue({
      content: [
        { type: 'text', text: 'First. ' },
        { type: 'text', text: 'Second.' },
      ],
      stop_reason: 'end_turn',
    })
    const provider = createAnthropicProvider(IDS)
    await expect(provider.reply({ system: 's', context: 'c' })).resolves.toBe('First. \nSecond.')
  })

  it('throws on an empty/refused response so the job retries → DLT, no partial reply emitted', async () => {
    create.mockResolvedValue({ content: [], stop_reason: 'refusal' })
    const provider = createAnthropicProvider(IDS)
    await expect(provider.reply({ system: 's', context: 'c' })).rejects.toThrow(/refusal/)
  })
})
