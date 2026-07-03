import { afterEach, describe, expect, it, vi } from 'vitest'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { loadTokensFromSsm, resetTokenCache } from '../src/auth.js'

const ENTRIES = [{ hash: 'ab'.repeat(32), role: 'friend' as const, label: 'alice' }]

afterEach(() => {
  vi.unstubAllEnvs()
  resetTokenCache()
})

describe('loadTokensFromSsm', () => {
  it('prefers the WOS_TOKENS env override (local dev)', async () => {
    vi.stubEnv('WOS_TOKENS', JSON.stringify(ENTRIES))
    await expect(loadTokensFromSsm()).resolves.toEqual(ENTRIES)
  })

  it('loads from SSM with decryption and caches per container', async () => {
    const ssmMock = mockClient(SSMClient)
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: JSON.stringify(ENTRIES) },
    })
    const ssm = new SSMClient({})
    await expect(loadTokensFromSsm(ssm, '/wos/tokens')).resolves.toEqual(ENTRIES)
    await loadTokensFromSsm(ssm, '/wos/tokens')
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1) // cached
    expect(ssmMock.commandCalls(GetParameterCommand)[0]?.args[0]?.input).toEqual({
      Name: '/wos/tokens',
      WithDecryption: true,
    })
  })

  it('treats a missing parameter value as an empty entry list', async () => {
    const ssmMock = mockClient(SSMClient)
    ssmMock.on(GetParameterCommand).resolves({})
    await expect(loadTokensFromSsm(new SSMClient({}), '/wos/tokens')).resolves.toEqual([])
  })
})
