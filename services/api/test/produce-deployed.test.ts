import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { REQUEST_ID_HEADER, hashToken, type Envelope } from '@wos/shared'
import { handler } from '../src/produce.js'
import { apiEvent, multipartBody } from './helpers.js'

// The deployed handler builds its own dependencies on the first request; only
// the Kafka producer and DynamoDB are replaced.
const producer = vi.hoisted(() => ({ send: vi.fn(async (_record: unknown) => []) }))
vi.mock('@wos/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wos/shared')>()),
  getProducer: vi.fn(async () => producer),
}))

const ddbMock = mockClient(DynamoDBDocumentClient)
const boundary = 'Boundary-TEST'

const note: Envelope = {
  schema: 1,
  eventId: '0197d2a6-cccc-4bbb-8ccc-000000000001',
  type: 'note',
  createdAt: '2026-12-21T23:54:18.000Z',
  tzOffsetMin: null,
  tripId: 'trip-7',
  streamSessionId: null,
  text: 'hi',
  meta: {},
}

beforeEach(() => {
  vi.stubEnv('WOS_TOKENS', JSON.stringify([{ hash: hashToken('owner-token'), role: 'owner' }]))
  vi.stubEnv('WOS_KAFKA_BROKERS', 'broker.test:9092')
  vi.stubEnv('WOS_ASSETS_BUCKET', 'wos-assets')
  vi.stubEnv('WOS_LEDGER_TABLE', 'wos-ledger')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  ddbMock.reset()
  ddbMock.on(PutCommand).resolves({})
  ddbMock.on(GetCommand).resolves({})
  ddbMock.on(UpdateCommand).resolves({})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('the deployed produce handler', () => {
  it('sends the record to wos.events.v1 with the request id in the wos-request-id header', async () => {
    const result = await handler(
      apiEvent({
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          authorization: 'Bearer owner-token',
        },
        body: multipartBody(boundary, [{ name: 'event', data: JSON.stringify(note) }]),
      }),
    )

    expect(result.statusCode).toBe(202)
    expect(producer.send).toHaveBeenCalledTimes(1)
    expect(producer.send).toHaveBeenCalledWith(
      expect.objectContaining({
        topic: 'wos.events.v1',
        messages: [expect.objectContaining({ key: 'trip-7', headers: { [REQUEST_ID_HEADER]: 'req-1' } })],
      }),
    )
  })
})
