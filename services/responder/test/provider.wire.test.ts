import { beforeEach, describe, expect, it } from 'vitest'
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
