import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  DescribeApplicationCommand,
  KinesisAnalyticsV2Client,
  ListApplicationSnapshotsCommand,
  StartApplicationCommand,
  StopApplicationCommand,
  type DescribeApplicationCommandOutput,
} from '@aws-sdk/client-kinesis-analytics-v2'
import { hashToken, type TokenEntry } from '@wos/shared'
import { createLiveHandler, type LiveDeps } from '../src/live.js'
import { apiEvent, parseBody } from './helpers.js'

const kdaMock = mockClient(KinesisAnalyticsV2Client)

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const APP = 'wos-stream-intelligence'

const makeDeps = (): LiveDeps => ({
  kda: new KinesisAnalyticsV2Client({}),
  loadTokens: async () => tokens,
  env: { appName: APP },
})

/** Stub the MSF ApplicationStatus the handler reads via DescribeApplication. */
const stubStatus = (status: string) =>
  kdaMock.on(DescribeApplicationCommand).resolves({
    ApplicationDetail: { ApplicationStatus: status },
  } as unknown as DescribeApplicationCommandOutput)

const stubSnapshots = (count: number) =>
  kdaMock.on(ListApplicationSnapshotsCommand).resolves({
    SnapshotSummaries: Array.from({ length: count }, (_, i) => ({
      SnapshotName: `snap-${i}`,
      SnapshotStatus: 'READY',
      ApplicationVersionId: 1,
    })),
  })

/**
 * Stub DescribeApplication with a status AND the wos.flink property map the
 * start-side preflight inspects. `stubStatus` (no property map) exercises the
 * preflight's fail-open path.
 */
const stubApp = (status: string, propertyMap: Record<string, string>) =>
  kdaMock.on(DescribeApplicationCommand).resolves({
    ApplicationDetail: {
      ApplicationStatus: status,
      ApplicationConfigurationDescription: {
        EnvironmentPropertyDescriptions: {
          PropertyGroupDescriptions: [{ PropertyGroupId: 'wos.flink', PropertyMap: propertyMap }],
        },
      },
    },
  } as unknown as DescribeApplicationCommandOutput)

/** A healthy post-PR#44 property map: credentials are resolved via secret.arn. */
const HEALTHY_FLINK_PROPS = {
  'bootstrap.servers': 'pkc-619z3.us-east1.gcp.confluent.cloud:9092',
  'source.topic': 'wos.events.v1',
  'sink.topic': 'wos.derived.v1',
  'group.id': 'wos-flink',
  'secret.arn': 'arn:aws:secretsmanager:us-east-1:1:secret:ConfluentSecret-abc',
}

const getEvent = () =>
  apiEvent({ method: 'GET', path: '/v1/live', headers: { authorization: `Bearer ${OWNER}` } })

const postEvent = (desired: unknown, token = OWNER) =>
  apiEvent({
    method: 'POST',
    path: '/v1/live',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(desired === undefined ? {} : { desired }),
    isBase64Encoded: false,
  })

beforeEach(() => {
  kdaMock.reset()
  kdaMock.on(StartApplicationCommand).resolves({})
  kdaMock.on(StopApplicationCommand).resolves({})
  stubSnapshots(0)
})

describe('GET /v1/live (owner reads MSF status)', () => {
  it('reports running=false and idle billing when READY (stopped)', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(getEvent())
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toEqual({ status: 'READY', running: false, billing: 'idle' })
  })

  it('reports running=true and live billing when RUNNING', async () => {
    stubStatus('RUNNING')
    const result = await createLiveHandler(makeDeps())(getEvent())
    expect(parseBody(result)).toEqual({ status: 'RUNNING', running: true, billing: 'live' })
  })

  it('reports live billing for the in-between STARTING state', async () => {
    stubStatus('STARTING')
    const result = await createLiveHandler(makeDeps())(getEvent())
    expect(parseBody(result)).toMatchObject({ status: 'STARTING', running: false, billing: 'live' })
  })
})

describe('auth', () => {
  it('rejects a missing token with 401', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(
      apiEvent({ method: 'GET', path: '/v1/live', headers: {} }),
    )
    expect(result.statusCode).toBe(401)
  })

  it('friend tokens cannot read or control live mode', async () => {
    stubStatus('READY')
    const get = await createLiveHandler(makeDeps())(
      apiEvent({ method: 'GET', path: '/v1/live', headers: { authorization: `Bearer ${FRIEND}` } }),
    )
    expect(get.statusCode).toBe(403)
    const post = await createLiveHandler(makeDeps())(postEvent('on', FRIEND))
    expect(post.statusCode).toBe(403)
    // A friend must never reach the control-plane API.
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })
})

describe('POST /v1/live {desired:"on"} (start the Flink job)', () => {
  it('starts fresh (SKIP_RESTORE) when no savepoint exists', async () => {
    stubStatus('READY')
    stubSnapshots(0)
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ status: 'STARTING', running: false })
    const start = kdaMock.commandCalls(StartApplicationCommand)
    expect(start).toHaveLength(1)
    expect(
      start[0]!.args[0].input.RunConfiguration?.ApplicationRestoreConfiguration
        ?.ApplicationRestoreType,
    ).toBe('SKIP_RESTORE_FROM_SNAPSHOT')
  })

  it('restores from the latest savepoint when one exists (no topic reprocessing)', async () => {
    stubStatus('READY')
    stubSnapshots(3)
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(202)
    const start = kdaMock.commandCalls(StartApplicationCommand)
    expect(
      start[0]!.args[0].input.RunConfiguration?.ApplicationRestoreConfiguration
        ?.ApplicationRestoreType,
    ).toBe('RESTORE_FROM_LATEST_SNAPSHOT')
    // a snapshot taken before an operator's state changed shape must still start
    expect(
      start[0]!.args[0].input.RunConfiguration?.FlinkRunConfiguration?.AllowNonRestoredState,
    ).toBe(true)
  })

  it('is idempotent when already RUNNING — no second start, no extra billing', async () => {
    stubStatus('RUNNING')
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ status: 'RUNNING', running: true })
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })

  it('is idempotent while already STARTING — a double-tap does not start twice', async () => {
    stubStatus('STARTING')
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(200)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })

  it('refuses to start from a transitional state (STOPPING) with 409', async () => {
    stubStatus('STOPPING')
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(409)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })
})

describe('POST /v1/live {desired:"off"} (stop the Flink job)', () => {
  it('gracefully stops (savepoint) when RUNNING', async () => {
    stubStatus('RUNNING')
    const result = await createLiveHandler(makeDeps())(postEvent('off'))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ status: 'STOPPING' })
    const stop = kdaMock.commandCalls(StopApplicationCommand)
    expect(stop).toHaveLength(1)
    // --no-force in the script → Force:false → MSF snapshots before stopping.
    expect(stop[0]!.args[0].input.Force).toBe(false)
  })

  it('is idempotent when already READY (stopped) — no second stop', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(postEvent('off'))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({ status: 'READY', running: false })
    expect(kdaMock.commandCalls(StopApplicationCommand)).toHaveLength(0)
  })

  it('refuses to stop from a transitional state (STARTING) with 409', async () => {
    stubStatus('STARTING')
    const result = await createLiveHandler(makeDeps())(postEvent('off'))
    expect(result.statusCode).toBe(409)
    expect(kdaMock.commandCalls(StopApplicationCommand)).toHaveLength(0)
  })
})

describe('POST /v1/live request validation', () => {
  it('rejects a body without desired on|off (400)', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(postEvent(undefined))
    expect(result.statusCode).toBe(400)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
    expect(kdaMock.commandCalls(StopApplicationCommand)).toHaveLength(0)
  })

  it('rejects a nonsense desired value (400)', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(postEvent('sideways'))
    expect(result.statusCode).toBe(400)
  })

  it('rejects a non-JSON body (400)', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(
      apiEvent({
        method: 'POST',
        path: '/v1/live',
        headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' },
        body: 'not json',
        isBase64Encoded: false,
      }),
    )
    expect(result.statusCode).toBe(400)
  })

  it('rejects other methods (405)', async () => {
    stubStatus('READY')
    const result = await createLiveHandler(makeDeps())(
      apiEvent({ method: 'DELETE', path: '/v1/live', headers: { authorization: `Bearer ${OWNER}` } }),
    )
    expect(result.statusCode).toBe(405)
  })
})

describe('AWS error mapping (actionable, not opaque 500)', () => {
  const rejectDescribe = (name: string) =>
    kdaMock.on(DescribeApplicationCommand).rejects(Object.assign(new Error(name), { name }))

  it('maps a missing MSF app to 404 naming the app', async () => {
    rejectDescribe('ResourceNotFoundException')
    const result = await createLiveHandler(makeDeps())(getEvent())
    expect(result.statusCode).toBe(404)
    expect(parseBody(result).error).toContain(APP)
  })

  it('maps an IAM denial to 502 pointing at the API role', async () => {
    rejectDescribe('AccessDeniedException')
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(502)
    expect(parseBody(result).error).toContain('IAM role')
  })

  it('maps a mid-transition conflict (ResourceInUseException) to 409', async () => {
    // Describe returns READY, but start races another start.
    stubStatus('READY')
    kdaMock
      .on(StartApplicationCommand)
      .rejects(Object.assign(new Error('in use'), { name: 'ResourceInUseException' }))
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(409)
  })

  it('still returns a generic 500 for an unexpected error', async () => {
    rejectDescribe('SomeUnexpectedError')
    const result = await createLiveHandler(makeDeps())(getEvent())
    expect(result.statusCode).toBe(500)
  })
})

describe('POST /v1/live {desired:"off"} force fallback when the job is crash-looping', () => {
  it('force-stops when a graceful stop is rejected because MSF cannot snapshot', async () => {
    // MSF rejects a savepoint-first stop with InvalidApplicationConfigurationException
    // while the job is crash-looping ("currently experiencing downtime"); the
    // handler must retry with Force:true so the off-switch always works.
    stubStatus('RUNNING')
    const forceArgs: Array<boolean | undefined> = []
    kdaMock.on(StopApplicationCommand).callsFake((input) => {
      const force = (input as { Force?: boolean }).Force
      forceArgs.push(force)
      if (force === false) {
        return Promise.reject(
          Object.assign(new Error('cannot snapshot during downtime'), {
            name: 'InvalidApplicationConfigurationException',
          }),
        )
      }
      return Promise.resolve({})
    })
    const result = await createLiveHandler(makeDeps())(postEvent('off'))
    expect(result.statusCode).toBe(202)
    expect(parseBody(result)).toMatchObject({ status: 'STOPPING', forced: true })
    // Graceful (Force:false) attempted first, then the forced retry (Force:true).
    expect(forceArgs).toEqual([false, true])
  })

  it('does not force-stop for an unrelated stop error — it surfaces it', async () => {
    stubStatus('RUNNING')
    kdaMock
      .on(StopApplicationCommand)
      .rejects(Object.assign(new Error('mid-transition'), { name: 'ResourceInUseException' }))
    const result = await createLiveHandler(makeDeps())(postEvent('off'))
    expect(result.statusCode).toBe(409)
    const forced = kdaMock
      .commandCalls(StopApplicationCommand)
      .filter((c) => c.args[0].input.Force === true)
    expect(forced).toHaveLength(0)
  })
})

describe('POST /v1/live {desired:"on"} Confluent preflight', () => {
  it('refuses to start when the property map still holds placeholder SASL values (409)', async () => {
    stubApp('READY', {
      'bootstrap.servers': 'pkc-619z3.us-east1.gcp.confluent.cloud:9092',
      'sasl.username': 'set-after-confluent-signup',
      'sasl.password': 'set-after-confluent-signup',
    })
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(409)
    expect(parseBody(result).error).toMatch(/placeholder/i)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })

  it('refuses to start when no Confluent credentials are configured (409)', async () => {
    stubApp('READY', { 'bootstrap.servers': 'pkc-619z3.us-east1.gcp.confluent.cloud:9092' })
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(409)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(0)
  })

  it('starts when the config is healthy (secret.arn present)', async () => {
    stubApp('READY', HEALTHY_FLINK_PROPS)
    stubSnapshots(0)
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(202)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(1)
  })

  it('starts (fails open) when the property map is unavailable', async () => {
    // stubStatus sets no property map — an unreadable config must not block a
    // legitimate start, so the preflight fails open.
    stubStatus('READY')
    stubSnapshots(0)
    const result = await createLiveHandler(makeDeps())(postEvent('on'))
    expect(result.statusCode).toBe(202)
    expect(kdaMock.commandCalls(StartApplicationCommand)).toHaveLength(1)
  })
})
