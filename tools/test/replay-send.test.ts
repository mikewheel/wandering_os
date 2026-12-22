import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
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
})
