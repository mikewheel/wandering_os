import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { REPLAY_HEADER, type Envelope } from '@wos/shared'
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
  producer.send.mockClear()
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
    expect(producer.disconnect).toHaveBeenCalled()
  })

  describe('with --reset', () => {
    let steps: string[]
    beforeEach(() => {
      vi.stubEnv('WOS_LEDGER_TABLE', 'ledger')
      steps = []
      const step = (name: string) => steps.push(name)
      ddbMock.reset()
      ddbMock.on(ScanCommand).resolves({
        Items: ['trip-1', 'trip-2'].map((tripId) => ({ pk: `TRIP#${tripId}`, sk: 'STATE', tripId })),
      })
      ddbMock.on(GetCommand).callsFake(({ Key }) => ({ Item: { ...Key, lastEventId: 'e' } }))
      ddbMock.on(UpdateCommand).callsFake(({ Key, UpdateExpression }) => {
        step(UpdateExpression === 'REMOVE graphedAt' ? `mark of ${Key.pk}` : `positions of ${Key.pk}`)
      })
      const page = { Contents: [{ Key: `events/2026/06/03/${archived.eventId}/event.json` }] }
      s3Mock.on(ListObjectsV2Command).callsFake(() => {
        step('archive')
        return page
      })
      producer.send.mockImplementation(async () => {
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

    it('says that the replay has to run again when the archive cannot be read', async () => {
      s3Mock.on(ListObjectsV2Command).rejects(new Error('no connection'))
      await expect(replay(['--reset'])).rejects.toThrow(/no connection.*run the replay again/s)
      expect(producer.send).not.toHaveBeenCalled()
    })

    it('needs the ledger table, and says so before it reads the archive', async () => {
      vi.stubEnv('WOS_LEDGER_TABLE', '')
      await expect(replay(['--reset'])).rejects.toThrow('WOS_LEDGER_TABLE')
      expect(steps).toEqual([])
    })
  })
})
