import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { REPLAY_HEADER, newSeq, type Envelope } from '@wos/shared'
import { replay } from '../src/replay.js'

// replay() runs as `just replay` does; the archive bucket and the Kafka producer are replaced.
const producer = vi.hoisted(() => ({
  connect: vi.fn(async () => {}),
  send: vi.fn(async (_record: unknown) => []),
  disconnect: vi.fn(async () => {}),
}))
vi.mock('@wos/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wos/shared')>()),
  createKafka: vi.fn(() => ({ producer: () => producer })),
}))

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)

const archived: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000001',
  type: 'note',
  createdAt: '2026-06-03T18:00:00.000Z',
  tzOffsetMin: null,
  tripId: 'trip-1',
  streamSessionId: null,
  text: null,
  meta: {},
  seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
}

beforeEach(() => {
  vi.stubEnv('WOS_ARCHIVE_BUCKET', 'wos-archive')
  vi.stubEnv('WOS_KAFKA_BROKERS', 'broker.test:9092')
  vi.stubEnv('WOS_KAFKA_API_KEY', '')
  vi.stubEnv('WOS_KAFKA_API_SECRET', '')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  s3Mock.reset()
  s3Mock.on(ListObjectsV2Command).resolves({
    Contents: [{ Key: `events/2026/06/03/${archived.eventId}/event.json` }],
  })
  s3Mock.on(GetObjectCommand).resolves({
    Body: { transformToString: async () => JSON.stringify(archived) },
  } as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  producer.connect.mockReset()
  producer.send.mockClear()
  producer.disconnect.mockClear()
})

describe('replay', () => {
  it('sends each archived event to wos.events.v1 with the wos-replay header', async () => {
    await replay([])

    expect(producer.send).toHaveBeenCalledTimes(1)
    expect(producer.send).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: 'wos.events.v1',
        messages: [
          expect.objectContaining({ value: JSON.stringify(archived), headers: { [REPLAY_HEADER]: 'true' } }),
        ],
      }),
    )
    // once after the check of the connection and once after the sending
    expect(producer.disconnect).toHaveBeenCalledTimes(2)
  })

  it('sends each event of a listing with two pages once, in the order of seq', async () => {
    const events = Array.from({ length: 250 }, (_, n): Envelope => ({
      ...archived,
      eventId: `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`,
      seq: newSeq(Date.UTC(2026, 5, 3) + n * 1000),
    }))
    const keyOf = (env: Envelope) => `events/2026/06/03/${env.eventId}/event.json`
    // 97 and 250 have no common factor, so this visits every event once
    const shuffled = events.map((_, n) => events[(n * 97) % events.length]!)
    s3Mock.on(ListObjectsV2Command).callsFake(({ ContinuationToken }) => ({
      Contents: (ContinuationToken === 'page-2' ? shuffled.slice(130) : shuffled.slice(0, 130)).map((env) => ({ Key: keyOf(env) })),
      NextContinuationToken: ContinuationToken === 'page-2' ? undefined : 'page-2',
    }))
    s3Mock.on(GetObjectCommand).callsFake(({ Key }) => ({
      Body: { transformToString: async () => JSON.stringify(events.find((env) => keyOf(env) === Key)) },
    }))

    await replay([])

    const sent = producer.send.mock.calls.flatMap(([record]) =>
      (record as { messages: { value: string }[] }).messages.map(({ value }) => (JSON.parse(value) as Envelope).eventId),
    )
    expect(sent).toEqual(events.map((env) => env.eventId))
  })

  it('names the archived event that fails validation', async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => JSON.stringify({ ...archived, type: 'hologram' }) },
    } as never)
    await expect(replay([])).rejects.toThrow(`events/2026/06/03/${archived.eventId}/event.json`)
    expect(producer.send).not.toHaveBeenCalled()
  })

  it('needs the Kafka brokers, except in a dry run', async () => {
    vi.stubEnv('WOS_KAFKA_BROKERS', '')
    await expect(replay([])).rejects.toThrow('WOS_KAFKA_BROKERS')
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(0)
    await replay(['--dry-run'])
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(1)
  })

  it.each([
    ['WOS_KAFKA_API_SECRET', 'WOS_KAFKA_API_KEY'],
    ['WOS_KAFKA_API_KEY', 'WOS_KAFKA_API_SECRET'],
  ])('needs %s when %s is set', async (missing, present) => {
    vi.stubEnv(present, 'x')
    await expect(replay([])).rejects.toThrow(`${missing} is not set`)
    expect(producer.connect).not.toHaveBeenCalled()
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(0)
  })

  it('connects to Kafka before it reads the archive, and not in a dry run', async () => {
    producer.connect.mockRejectedValue(new Error('SASL PLAIN authentication failed'))
    await expect(replay([])).rejects.toThrow(/SASL PLAIN authentication failed\n.*WOS_KAFKA_BROKERS/)
    expect(producer.disconnect).toHaveBeenCalledTimes(1)
    expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(0)

    producer.connect.mockClear()
    await replay(['--dry-run'])
    expect(producer.connect).not.toHaveBeenCalled()
  })

  it.each([
    ['--trip trip-2', ['--trip', 'trip-2']],
    ['--since 2027-01-01', ['--since', '2027-01-01']],
    ['--trip trip-2 --since 2027-01-01', ['--trip', 'trip-2', '--since', '2027-01-01', '--dry-run']],
  ])('ends with an error when no archived event matches %s', async (flags, argv) => {
    await expect(replay(argv)).rejects.toThrow(`no archived event matches: check WOS_ARCHIVE_BUCKET (wos-archive) and ${flags}`)
    expect(producer.send).not.toHaveBeenCalled()
  })

  it.each([[[]], [['--dry-run']]])('ends with an error when the archive is empty: %j', async (argv) => {
    s3Mock.on(ListObjectsV2Command).resolves({})
    await expect(replay(argv)).rejects.toThrow(/^no archived event matches: check WOS_ARCHIVE_BUCKET \(wos-archive\)$/)
  })

  describe('with --reset', () => {
    let steps: string[]
    let failing: string | undefined
    beforeEach(() => {
      vi.stubEnv('WOS_LEDGER_TABLE', 'ledger')
      steps = []
      failing = undefined
      const step = (name: string) => steps.push(name)
      ddbMock.reset()
      ddbMock.on(ScanCommand).resolves({
        Items: ['trip-1', 'trip-2'].map((tripId) => ({ pk: `TRIP#${tripId}`, sk: 'STATE', tripId })),
      })
      ddbMock.on(GetCommand).callsFake(({ Key }) => ({ Item: { ...Key, lastEventId: 'e' } }))
      ddbMock.on(UpdateCommand).callsFake(async ({ Key, UpdateExpression }) => {
        await new Promise(setImmediate)
        const name = UpdateExpression === 'REMOVE graphedAt' ? `mark of ${Key.pk}` : `positions of ${Key.pk}`
        if (name === failing) throw new Error('no connection')
        step(name)
      })
      s3Mock.on(GetObjectCommand).callsFake(() => {
        if (failing === 'archive') throw new Error('no connection')
        step('archive')
        return { Body: { transformToString: async () => JSON.stringify(archived) } }
      })
      producer.send.mockImplementation(async () => {
        if (failing === 'send') throw new Error('no connection')
        step('send')
        return []
      })
    })

    it('clears the positions of every trip in the ledger before it reads the archive', async () => {
      await replay(['--reset'])
      expect(steps).toEqual([
        'positions of TRIP#trip-1',
        'positions of TRIP#trip-2',
        'archive',
        `mark of EV#${archived.eventId}`,
        'send',
      ])
    })

    it('and with --trip those of that trip alone', async () => {
      await replay(['--reset', '--trip', 'trip-1'])
      expect(steps).toEqual(['positions of TRIP#trip-1', 'archive', `mark of EV#${archived.eventId}`, 'send'])
      expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0)
    })

    it('keeps the positions with --since, because earlier events are not sent again', async () => {
      await replay(['--reset', '--since', '2026-01-01'])
      expect(steps).toEqual(['archive', `mark of EV#${archived.eventId}`, 'send'])
    })

    it('changes nothing in a dry run', async () => {
      await replay(['--reset', '--dry-run'])
      expect(steps).toEqual(['archive'])
    })

    it.each(['positions of TRIP#trip-2', 'archive', `mark of EV#${archived.eventId}`, 'send'])(
      'says that the replay has to run again when it stops at: %s',
      async (step) => {
        failing = step
        await expect(replay(['--reset'])).rejects.toThrow(/^no connection\n.*run the replay again/s)
        expect(steps[0]).toBe('positions of TRIP#trip-1')
        expect(steps).not.toContain(step)
      },
    )

    it.each([
      ['without --reset', []],
      ['with --since', ['--reset', '--since', '2026-01-01']],
      ['in a dry run', ['--reset', '--dry-run']],
    ])('gives the bare error %s, because every position is still there', async (_, argv) => {
      failing = 'archive'
      await expect(replay(argv)).rejects.toThrow(/^no connection$/)
      expect(steps).toEqual([])
    })

    it.each([
      [['--reset']],
      [['--reset', '--trip', 'trip-1']],
      [['--reset', '--since', '2026-01-01']],
    ])('changes nothing when the archive holds no event.json: %j', async (argv) => {
      s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'events/2026/06/03/x/photo.jpg' }] })
      await expect(replay(argv)).rejects.toThrow(/^no archived event matches: check WOS_ARCHIVE_BUCKET.*$/)
      expect(steps).toEqual([])
    })

    it('looks for an event.json on every page of the listing before the clearing', async () => {
      const key = `events/2026/06/03/${archived.eventId}`
      s3Mock.on(ListObjectsV2Command).callsFake(({ ContinuationToken }) =>
        ContinuationToken
          ? { Contents: [{ Key: `${key}/event.json` }] }
          : { Contents: [{ Key: `${key}/attachment.jpg` }], NextContinuationToken: 'page-2' },
      )
      await replay(['--reset', '--trip', 'trip-1'])
      expect(steps.at(-1)).toBe('send')
    })

    it('gives the bare error for a trip that neither the ledger nor the archive knows', async () => {
      ddbMock.on(GetCommand).resolves({})
      await expect(replay(['--reset', '--trip', 'typo'])).rejects.toThrow(/^no archived event matches: .* and --trip typo$/)
      expect(steps).toEqual(['archive'])
    })

    it('says that the replay has to run again when it stops part way and the ledger was lost', async () => {
      ddbMock.on(GetCommand).resolves({})
      failing = 'send'
      await expect(replay(['--reset', '--trip', 'trip-1'])).rejects.toThrow(/^no connection\n.*run the replay again/s)
    })

    it('says that the replay has to run again when the ledger knows the trip and the archive does not', async () => {
      await expect(replay(['--reset', '--trip', 'trip-2'])).rejects.toThrow(
        /^no archived event matches: .* and --trip trip-2\n.*run the replay again/s,
      )
      expect(steps).toEqual(['positions of TRIP#trip-2', 'archive'])
    })

    it('says so too when an earlier run has already cleared the positions of the trip', async () => {
      ddbMock.on(GetCommand).callsFake(({ Key }) => ({ Item: { ...Key, tripId: 'trip-1' } }))
      failing = 'send'
      await expect(replay(['--reset', '--trip', 'trip-1'])).rejects.toThrow(/^no connection\n.*run the replay again/s)
    })

    it('changes nothing when Kafka cannot be reached', async () => {
      producer.connect.mockRejectedValue(new Error('no connection'))
      await expect(replay(['--reset'])).rejects.toThrow(/Nothing was changed/)
      expect(steps).toEqual([])
    })

    it.each([
      ['WOS_LEDGER_TABLE', ['--reset']],
      ['WOS_LEDGER_TABLE', ['--reset', '--since', '2026-01-01']],
      ['WOS_KAFKA_BROKERS', ['--reset']],
    ])('needs %s, and says so before it reads or changes anything: %j', async (name, argv) => {
      vi.stubEnv(name, '')
      await expect(replay(argv)).rejects.toThrow(new RegExp(`^${name} is not set.*$`))
      expect(steps).toEqual([])
    })
  })
})
