import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { resetSecretCache, resolveSecretEnv, resolveSecretString } from '../src/index.js'

/** Fake SM client: records every GetSecretValue and serves from a fixture map. */
const fakeClient = (secrets: Record<string, string | undefined>) => {
  const calls: string[] = []
  const client = {
    send: async (command: { input: { SecretId?: string } }) => {
      const id = command.input.SecretId ?? ''
      calls.push(id)
      if (!(id in secrets)) throw new Error(`no such secret: ${id}`)
      return { SecretString: secrets[id] }
    },
  } as unknown as SecretsManagerClient
  return { client, calls }
}

const KAFKA_ARN = 'arn:aws:secretsmanager:us-east-1:1:secret:kafka'
const GRAPH_ARN = 'arn:aws:secretsmanager:us-east-1:1:secret:aura'
const RAW_ARN = 'arn:aws:secretsmanager:us-east-1:1:secret:raw'

afterEach(() => {
  resetSecretCache()
  vi.useRealTimers()
})

describe('resolveSecretString — cold-start resolution, cached per container', () => {
  it('fetches the SecretString for an ARN', async () => {
    const { client } = fakeClient({ [RAW_ARN]: 'raw-value' })
    await expect(resolveSecretString(RAW_ARN, client)).resolves.toBe('raw-value')
  })

  it('caches: a second resolve does not hit Secrets Manager again', async () => {
    const { client, calls } = fakeClient({ [RAW_ARN]: 'v1' })
    await resolveSecretString(RAW_ARN, client)
    await resolveSecretString(RAW_ARN, client)
    expect(calls).toHaveLength(1)
  })

  it('re-fetches after the five-minute TTL (loadTokensFromSsm pattern)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-05T12:00:00Z'))
    const { client, calls } = fakeClient({ [RAW_ARN]: 'v1' })
    await resolveSecretString(RAW_ARN, client)
    vi.setSystemTime(new Date('2026-07-05T12:05:01Z'))
    await resolveSecretString(RAW_ARN, client)
    expect(calls).toHaveLength(2)
  })

  it('resetSecretCache forces a re-fetch', async () => {
    const { client, calls } = fakeClient({ [RAW_ARN]: 'v1' })
    await resolveSecretString(RAW_ARN, client)
    resetSecretCache()
    await resolveSecretString(RAW_ARN, client)
    expect(calls).toHaveLength(2)
  })

  it('throws when the secret has no SecretString (binary secret)', async () => {
    const { client } = fakeClient({ [RAW_ARN]: undefined })
    await expect(resolveSecretString(RAW_ARN, client)).rejects.toThrow(/SecretString/)
  })
})

describe('resolveSecretEnv — WOS_*_SECRET_ARN vars materialize into value vars', () => {
  it('resolves the Kafka JSON secret into WOS_KAFKA_API_KEY/SECRET', async () => {
    const { client } = fakeClient({
      [KAFKA_ARN]: JSON.stringify({ username: 'CKEY', password: 'CSECRET' }),
    })
    const env = await resolveSecretEnv({ WOS_KAFKA_SECRET_ARN: KAFKA_ARN }, client)
    expect(env.WOS_KAFKA_API_KEY).toBe('CKEY')
    expect(env.WOS_KAFKA_API_SECRET).toBe('CSECRET')
  })

  it('resolves the Aura JSON secret into WOS_GRAPH_URI/USER/PASSWORD', async () => {
    const { client } = fakeClient({
      [GRAPH_ARN]: JSON.stringify({
        uri: 'neo4j+s://db.databases.neo4j.io',
        username: 'neo4j',
        password: 'pw',
      }),
    })
    const env = await resolveSecretEnv({ WOS_GRAPH_SECRET_ARN: GRAPH_ARN }, client)
    expect(env.WOS_GRAPH_URI).toBe('neo4j+s://db.databases.neo4j.io')
    expect(env.WOS_GRAPH_USER).toBe('neo4j')
    expect(env.WOS_GRAPH_PASSWORD).toBe('pw')
  })

  it('resolves raw-string secrets (origin verify, owner token)', async () => {
    const { client } = fakeClient({
      'arn:x:origin': 'shared-header',
      'arn:x:owner': 'owner-bearer',
    })
    const env = await resolveSecretEnv(
      {
        WOS_ORIGIN_VERIFY_SECRET_ARN: 'arn:x:origin',
        WOS_OWNER_TOKEN_SECRET_ARN: 'arn:x:owner',
      },
      client,
    )
    expect(env.WOS_ORIGIN_VERIFY).toBe('shared-header')
    expect(env.WOS_OWNER_TOKEN).toBe('owner-bearer')
  })

  it('fetches the four secrets the services use and passes every other variable through', async () => {
    // The responder signs in to Anthropic as its IAM role and reads no key,
    // so a variable that names an Anthropic secret is like any other one.
    const secrets = ['KAFKA', 'GRAPH', 'ORIGIN_VERIFY', 'OWNER_TOKEN']
    const others = ['ANTHROPIC', 'MODEL']
    const arnVar = (name: string) => `WOS_${name}_SECRET_ARN`
    const { client, calls } = fakeClient(
      Object.fromEntries(
        secrets.map((name) => [
          `arn:x:${name}`,
          JSON.stringify({ uri: 'neo4j+s://remote', username: 'user', password: 'pw' }),
        ]),
      ),
    )

    const input = Object.fromEntries([...secrets, ...others].map((name) => [arnVar(name), `arn:x:${name}`]))
    const env = await resolveSecretEnv(input, client)

    expect([...calls].sort()).toEqual(secrets.map((name) => `arn:x:${name}`).sort())
    // The other variables come back as they went in and fill no value variable.
    expect(Object.entries(env).filter(([name]) => /ANTHROPIC|MODEL/.test(name))).toEqual(
      others.map((name) => [arnVar(name), `arn:x:${name}`]),
    )
  })

  it('inline values win — no Secrets Manager call when the vars are already set', async () => {
    const { client, calls } = fakeClient({})
    const env = await resolveSecretEnv(
      {
        WOS_GRAPH_SECRET_ARN: GRAPH_ARN,
        WOS_GRAPH_URI: 'bolt://localhost:7687',
        WOS_GRAPH_USER: 'neo4j',
        WOS_GRAPH_PASSWORD: 'local',
        WOS_OWNER_TOKEN_SECRET_ARN: 'arn:x:owner',
        WOS_OWNER_TOKEN: 'local-bearer',
      },
      client,
    )
    expect(calls).toHaveLength(0)
    expect(env.WOS_GRAPH_URI).toBe('bolt://localhost:7687')
    expect(env.WOS_OWNER_TOKEN).toBe('local-bearer')
  })

  it('fills only the missing vars when inline values are partial', async () => {
    const { client } = fakeClient({
      [GRAPH_ARN]: JSON.stringify({ uri: 'neo4j+s://remote', username: 'neo4j', password: 'pw' }),
    })
    const env = await resolveSecretEnv(
      { WOS_GRAPH_SECRET_ARN: GRAPH_ARN, WOS_GRAPH_URI: 'bolt://pinned' },
      client,
    )
    expect(env.WOS_GRAPH_URI).toBe('bolt://pinned')
    expect(env.WOS_GRAPH_USER).toBe('neo4j')
    expect(env.WOS_GRAPH_PASSWORD).toBe('pw')
  })

  it('leaves a var unset when the secret JSON lacks its key (downstream errors stay clear)', async () => {
    const { client } = fakeClient({ [GRAPH_ARN]: JSON.stringify({ password: 'pw' }) })
    const env = await resolveSecretEnv({ WOS_GRAPH_SECRET_ARN: GRAPH_ARN }, client)
    expect(env.WOS_GRAPH_URI).toBeUndefined()
    expect(env.WOS_GRAPH_PASSWORD).toBe('pw')
  })

  it('is a no-op without ARN vars and never mutates the input env', async () => {
    const { client, calls } = fakeClient({ [RAW_ARN]: 'v' })
    const input = { WOS_KAFKA_BROKERS: 'localhost:9092', WOS_OWNER_TOKEN_SECRET_ARN: RAW_ARN }
    const env = await resolveSecretEnv(input, client)
    expect(env.WOS_KAFKA_BROKERS).toBe('localhost:9092')
    expect(env.WOS_OWNER_TOKEN).toBe('v')
    expect(input).not.toHaveProperty('WOS_OWNER_TOKEN')
    const bare = await resolveSecretEnv({ FOO: 'bar' }, client)
    expect(bare).toEqual({ FOO: 'bar' })
    expect(calls).toHaveLength(1)
  })
})
