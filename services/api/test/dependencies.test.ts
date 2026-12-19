import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { LambdaClient, ListEventSourceMappingsCommand } from '@aws-sdk/client-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { checkTriggers, createDependencyCheck } from '../src/dependencies.js'
import { createStatusStore, type DependencyStatus } from '../src/status.js'
import { createHealthHandler } from '../src/health.js'

const NOW = new Date('2026-12-19T12:00:00.000Z')

describe('dependency check', () => {
  const ports = (over: Record<string, () => Promise<void>> = {}) => ({
    checks: {
      kafka: async () => {},
      graph: async () => {},
      triggers: async () => {},
      ...over,
    },
    save: vi.fn(async () => {}),
    now: () => NOW,
  })

  it('saves the result and succeeds when everything answers', async () => {
    const p = ports()
    await createDependencyCheck(p)()
    expect(p.save).toHaveBeenCalledWith({
      checkedAt: NOW.toISOString(),
      kafka: true,
      graph: true,
      triggers: true,
    })
  })

  it('runs every check, saves the result, then throws so the Errors alarm fires', async () => {
    const p = ports({
      kafka: async () => {
        throw new Error('no such host')
      },
      graph: async () => {
        throw new Error('paused')
      },
    })
    await expect(createDependencyCheck(p)()).rejects.toThrow(/kafka: no such host.*graph: paused/)
    expect(p.save).toHaveBeenCalledWith({
      checkedAt: NOW.toISOString(),
      kafka: false,
      graph: false,
      triggers: true,
    })
  })

  it('fails a check that hangs', async () => {
    const p = { ...ports({ graph: () => new Promise<void>(() => {}) }), timeoutMs: 10 }
    await expect(createDependencyCheck(p)()).rejects.toThrow(/graph: no answer/)
  })
})

describe('Kafka triggers', () => {
  const lambda = mockClient(LambdaClient)
  beforeEach(() => lambda.reset())
  const kafka = { SelfManagedEventSource: { Endpoints: { KAFKA_BOOTSTRAP_SERVERS: ['b:9092'] } } }
  const arn = (name: string) => `arn:aws:lambda:us-east-1:1:function:${name}`

  it('passes when every Kafka trigger is enabled, across pages', async () => {
    lambda
      .on(ListEventSourceMappingsCommand)
      .resolvesOnce({
        EventSourceMappings: [
          { ...kafka, FunctionArn: arn('a'), State: 'Enabled', LastProcessingResult: 'OK' },
          { FunctionArn: arn('sqs'), State: 'Disabled' }, // another kind of trigger
        ],
        NextMarker: 'next',
      })
      .resolves({
        EventSourceMappings: [{ ...kafka, FunctionArn: arn('b'), State: 'Enabled' }],
      })
    await expect(checkTriggers(new LambdaClient({}))).resolves.toBeUndefined()
  })

  it('names the triggers that are off or cannot read their topic', async () => {
    lambda.on(ListEventSourceMappingsCommand).resolves({
      EventSourceMappings: [
        { ...kafka, FunctionArn: arn('archiver'), State: 'Disabled' },
        {
          ...kafka,
          FunctionArn: arn('writer'),
          State: 'Enabled',
          LastProcessingResult: 'PROBLEM: Connection error',
        },
      ],
    })
    await expect(checkTriggers(new LambdaClient({}))).rejects.toThrow(/archiver.*writer/)
  })

  it('fails when there are no Kafka triggers at all', async () => {
    lambda.on(ListEventSourceMappingsCommand).resolves({ EventSourceMappings: [] })
    await expect(checkTriggers(new LambdaClient({}))).rejects.toThrow(/no Kafka triggers/)
  })
})

describe('status store', () => {
  const ddb = mockClient(DynamoDBDocumentClient)
  const store = createStatusStore(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'ledger')
  const status: DependencyStatus = { checkedAt: 'x', kafka: true, graph: false, triggers: true }
  beforeEach(() => ddb.reset())

  it('round-trips through one ledger row', async () => {
    ddb.on(PutCommand).resolves({})
    ddb.on(GetCommand).resolves({ Item: { pk: 'HEALTH', sk: 'DEPENDENCIES', ...status } })
    await store.save(status)
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toEqual({
      pk: 'HEALTH',
      sk: 'DEPENDENCIES',
      ...status,
    })
    expect(await store.load()).toEqual(status)
  })

  it('returns null before the first check', async () => {
    ddb.on(GetCommand).resolves({})
    expect(await store.load()).toBeNull()
  })
})

describe('GET /v1/health', () => {
  const body = async (load: () => Promise<DependencyStatus | null>) => {
    const result = await createHealthHandler({ load, now: () => NOW, sha: 'abc' })()
    expect(result.statusCode).toBe(200)
    return JSON.parse(result.body ?? '{}') as Record<string, unknown>
  }

  it('reports the last dependency check', async () => {
    const status = { checkedAt: '2026-12-19T11:45:00.000Z', kafka: true, graph: false, triggers: true }
    expect(await body(async () => status)).toEqual({
      ok: true,
      service: 'wos-api',
      sha: 'abc',
      time: NOW.toISOString(),
      dependencies: status,
    })
  })

  it('drops a result too old to trust', async () => {
    const old = { checkedAt: '2026-12-19T09:00:00.000Z', kafka: true, graph: true, triggers: true }
    expect((await body(async () => old)).dependencies).toBeNull()
  })

  it('still answers when the ledger cannot be read', async () => {
    const failed = await body(async () => {
      throw new Error('throttled')
    })
    expect(failed).toMatchObject({ ok: true, dependencies: null })
  })
})
