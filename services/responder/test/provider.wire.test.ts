import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Anthropic from '@anthropic-ai/sdk'
import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import { WorkloadIdentityError } from '@anthropic-ai/sdk/lib/credentials/types'
import { mockClient } from 'aws-sdk-client-mock'
import { IdentityTokenError } from '../src/federation.js'
import { createAnthropicProvider } from '../src/provider.js'
import { fakeAnthropic } from './fake-anthropic.js'

// The real SDK runs here against a fake network, so these tests see the
// requests that leave the function.

const sts = new STSClient({ region: 'us-east-1' })
const stsMock = mockClient(sts)

const IDS = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000000',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
}

/** STS issues a different token on every call, as the real service does. */
const issueIdentityTokens = () => {
  let issued = 0
  stsMock.on(GetWebIdentityTokenCommand).callsFake(() => ({ WebIdentityToken: `jwt-${(issued += 1)}` }))
}

const stsCalls = () => stsMock.commandCalls(GetWebIdentityTokenCommand)

describe('createAnthropicProvider over the real SDK', () => {
  beforeEach(() => {
    stsMock.reset()
    issueIdentityTokens()
  })

  afterEach(() => vi.unstubAllEnvs())

  it('signs in through the exchange when an API key and an auth token are in the environment', async () => {
    const stored = { ANTHROPIC_API_KEY: 'key-from-the-environment', ANTHROPIC_AUTH_TOKEN: 'token-from-the-environment' }
    for (const [name, value] of Object.entries(stored)) vi.stubEnv(name, value)
    const anthropic = fakeAnthropic()
    const provider = createAnthropicProvider({ ...IDS, ...stored }, { sts, fetch: anthropic.fetch })

    await provider.reply({ system: 's', context: 'c' })

    expect(anthropic.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/oauth/token',
      'POST /v1/messages',
    ])
    for (const request of anthropic.requests) {
      expect(request.headers.has('x-api-key')).toBe(false)
    }
    expect(anthropic.to('/v1/messages')[0]!.headers.get('authorization')).toBe('Bearer access-token-1')
  })

  it('exchanges an AWS identity token for an access token, then calls the Messages API with it', async () => {
    const anthropic = fakeAnthropic()
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await expect(provider.reply({ system: 'You are the companion.', context: 'Trip: …' })).resolves.toBe(
      'A grounded reply.',
    )

    expect(anthropic.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /v1/oauth/token',
      'POST /v1/messages',
    ])
    expect(stsCalls()).toHaveLength(1)

    const [exchange] = anthropic.to('/v1/oauth/token')
    expect(exchange!.body).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: 'jwt-1',
      federation_rule_id: 'fdrl_test',
      organization_id: '00000000-0000-4000-8000-000000000000',
      service_account_id: 'svac_test',
      workspace_id: 'wrkspc_test',
    })
    expect(exchange!.headers.has('authorization')).toBe(false)
    expect(exchange!.headers.has('x-api-key')).toBe(false)

    const [messages] = anthropic.to('/v1/messages')
    expect(messages!.headers.get('authorization')).toBe('Bearer access-token-1')
    expect(messages!.headers.has('x-api-key')).toBe(false)
    expect(messages!.headers.get('anthropic-version')).toBe('2026-10-21')
    // The request body is the same one the responder sent before it signed in
    // this way: model, output budget, thinking off, system prompt, one user turn.
    expect(messages!.body).toEqual({
      model: 'claude-sonnet-5',
      max_tokens: 600,
      thinking: { type: 'disabled' },
      system: 'You are the companion.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Trip: …' }] }],
    })
  })

  it('reuses the access token while it is valid', async () => {
    const anthropic = fakeAnthropic({ expiresIn: 600 })
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await provider.reply({ system: 's', context: 'first' })
    await provider.reply({ system: 's', context: 'second' })

    expect(anthropic.to('/v1/oauth/token')).toHaveLength(1)
    expect(stsCalls()).toHaveLength(1)
    expect(anthropic.to('/v1/messages').map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer access-token-1',
      'Bearer access-token-1',
    ])
  })

  it('presents a new identity token at every exchange, because Anthropic accepts each one once', async () => {
    // An access token with under 30 seconds left is replaced before the next request.
    const anthropic = fakeAnthropic({ expiresIn: 20 })
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await provider.reply({ system: 's', context: 'first' })
    await provider.reply({ system: 's', context: 'second' })

    expect(stsCalls()).toHaveLength(2)
    expect(anthropic.to('/v1/oauth/token').map((request) => (request.body as { assertion: string }).assertion)).toEqual([
      'jwt-1',
      'jwt-2',
    ])
    expect(anthropic.to('/v1/messages').map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer access-token-1',
      'Bearer access-token-2',
    ])
  })

  it('fails with the status and request id when Anthropic refuses the exchange, and sends no model request', async () => {
    const anthropic = fakeAnthropic({ exchangeStatus: 401 })
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    const error = await provider.reply({ system: 's', context: 'c' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WorkloadIdentityError)
    expect((error as WorkloadIdentityError).statusCode).toBe(401)
    expect((error as WorkloadIdentityError).requestId).toBe('req_exchange')
    // The SDK does not retry a refused exchange, which would need a new identity token.
    expect(anthropic.to('/v1/oauth/token')).toHaveLength(1)
    expect(anthropic.to('/v1/messages')).toHaveLength(0)
  })

  it('sends nothing to Anthropic when AWS issues no identity token', async () => {
    stsMock.on(GetWebIdentityTokenCommand).rejects(
      Object.assign(new Error('not authorized to perform: sts:GetWebIdentityToken'), { name: 'AccessDenied' }),
    )
    const anthropic = fakeAnthropic()
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await expect(provider.reply({ system: 's', context: 'c' })).rejects.toThrow(IdentityTokenError)
    expect(anthropic.requests).toHaveLength(0)
  })
})

describe('confirmSignIn over the real SDK', () => {
  beforeEach(() => {
    stsMock.reset()
    issueIdentityTokens()
  })

  it('lists one model with a new access token and reports who answered', async () => {
    const anthropic = fakeAnthropic()
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await expect(provider.confirmSignIn()).resolves.toEqual({
      federationRuleId: 'fdrl_test',
      serviceAccountId: 'svac_test',
      organizationId: '00000000-0000-4000-8000-000000000000',
      workspaceId: 'wrkspc_test',
      requestId: 'req_models',
    })

    expect(anthropic.requests.map((request) => `${request.method} ${request.path}${request.query}`)).toEqual([
      'POST /v1/oauth/token',
      'GET /v1/models?limit=1',
    ])
    const [models] = anthropic.to('/v1/models')
    expect(models!.headers.get('authorization')).toBe('Bearer access-token-1')
    expect(models!.headers.has('x-api-key')).toBe(false)
    expect(models!.headers.get('anthropic-version')).toBe('2026-10-21')
  })

  it('leaves the access token in the client, so the reply that follows makes no exchange', async () => {
    const anthropic = fakeAnthropic()
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await provider.confirmSignIn()
    await provider.reply({ system: 's', context: 'c' })

    expect(anthropic.to('/v1/oauth/token')).toHaveLength(1)
    expect(stsCalls()).toHaveLength(1)
    expect(anthropic.to('/v1/messages')[0]!.headers.get('authorization')).toBe('Bearer access-token-1')
  })

  it('rejects with the refusal when Anthropic refuses the exchange', async () => {
    const anthropic = fakeAnthropic({ exchangeStatus: 401 })
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await expect(provider.confirmSignIn()).rejects.toBeInstanceOf(WorkloadIdentityError)
    expect(anthropic.to('/v1/models')).toHaveLength(0)
  })

  it('rejects when the access token is issued and the API will not serve it', async () => {
    const anthropic = fakeAnthropic({ modelsStatus: 403 })
    const provider = createAnthropicProvider(IDS, { sts, fetch: anthropic.fetch })

    await expect(provider.confirmSignIn()).rejects.toBeInstanceOf(Anthropic.PermissionDeniedError)
  })

  it('exposes the IDs it signs in with, for the failure log', () => {
    const provider = createAnthropicProvider(IDS, { sts, fetch: fakeAnthropic().fetch })
    expect(provider.settings).toEqual({
      federationRuleId: 'fdrl_test',
      organizationId: '00000000-0000-4000-8000-000000000000',
      serviceAccountId: 'svac_test',
      workspaceId: 'wrkspc_test',
    })
  })
})
