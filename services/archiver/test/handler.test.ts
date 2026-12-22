import { beforeEach, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { createLogger, type Envelope } from '@wos/shared'
import { createArchiverHandler, archiveKeyFor, type ArchiverDeps } from '../src/handler.js'

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)

const envelope: Envelope = {
  schema: 1,
  eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
  type: 'note',
  createdAt: '2026-06-03T18:24:07.412Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: null,
  text: 'hello',
  meta: {},
  seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  receivedAt: '2026-07-02T09:00:00.000Z',
}

const kafkaEvent = (
  envelopes: Envelope[],
  values?: string[],
  headers: Record<string, string> = {},
  timestamp = 1751500000000,
) => ({
  records: {
    'wos.events.v1-0': envelopes.map((env, i) => ({
      topic: 'wos.events.v1',
      partition: 0,
      offset: 100 + i,
      timestamp,
      timestampType: 'CREATE_TIME',
      key: Buffer.from('trip-1').toString('base64'),
      value: Buffer.from(values?.[i] ?? JSON.stringify(env)).toString('base64'),
      headers: Object.entries(headers).map(([name, value]) => ({ [name]: [...Buffer.from(value)] })),
    })),
  },
})

const makeDeps = (): ArchiverDeps => ({
  s3: new S3Client({}),
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  env: { archiveBucket: 'wos-archive', ledgerTable: 'wos-ledger' },
})

beforeEach(() => {
  s3Mock.reset()
  ddbMock.reset()
  s3Mock.on(PutObjectCommand).resolves({})
  ddbMock.on(UpdateCommand).resolves({})
})

describe('archive key layout (PRD §5.5: events/{yyyy}/{mm}/{dd}/{eventId}/event.json)', () => {
  it('buckets by capture date (UTC), not receipt date', () => {
    expect(archiveKeyFor(envelope)).toBe(
      'events/2026/06/03/0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff/event.json',
    )
  })
})

describe('archiver consumer', () => {
  it('writes each envelope verbatim and marks the ledger archived', async () => {
    const handler = createArchiverHandler(makeDeps())
    await handler(kafkaEvent([envelope]))

    const puts = s3Mock.commandCalls(PutObjectCommand)
    expect(puts).toHaveLength(1)
    expect(puts[0]!.args[0].input).toMatchObject({
      Bucket: 'wos-archive',
      Key: 'events/2026/06/03/0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff/event.json',
      ContentType: 'application/json',
    })
    // byte-identical envelope — S3 is the system of record
    expect(JSON.parse(puts[0]!.args[0].input.Body as string)).toEqual(envelope)

    const updates = ddbMock.commandCalls(UpdateCommand)
    expect(updates[0]!.args[0].input.Key).toEqual({ pk: `EV#${envelope.eventId}`, sk: 'META' })
    // archiver owns archivedAt only — never the produce-pipeline `status`
    // field nor the graph-writer's `graphedAt` marker
    expect(updates[0]!.args[0].input.UpdateExpression).toContain('archivedAt')
    expect(updates[0]!.args[0].input.UpdateExpression).not.toContain('#st')
  })

  it('duplicate delivery is a clean overwrite, not an error (at-least-once)', async () => {
    const handler = createArchiverHandler(makeDeps())
    await handler(kafkaEvent([envelope]))
    await handler(kafkaEvent([envelope]))
    const puts = s3Mock.commandCalls(PutObjectCommand)
    expect(puts).toHaveLength(2)
    expect(new Set(puts.map((p) => p.args[0].input.Key)).size).toBe(1)
  })

  it('throws on poison records so the ESM retries → DLT (PRD §5.5)', async () => {
    const handler = createArchiverHandler(makeDeps())
    await expect(handler(kafkaEvent([envelope], ['{"not":"an envelope"}']))).rejects.toThrow()
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })

  it('archives a trip_delete verbatim like any other event, which a replay needs', async () => {
    const tripDelete: Envelope = {
      ...envelope,
      eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000009',
      type: 'trip_delete',
      createdAt: '2026-07-04T10:00:00.000Z',
      text: null,
    }
    const handler = createArchiverHandler(makeDeps())
    await handler(kafkaEvent([tripDelete]))
    const [put] = s3Mock.commandCalls(PutObjectCommand)
    expect(put!.args[0].input.Key).toBe(archiveKeyFor(tripDelete))
    expect(JSON.parse(put!.args[0].input.Body as string)).toEqual(tripDelete)
  })

  it('processes multi-record batches in order', async () => {
    const second = { ...envelope, eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000002' }
    const handler = createArchiverHandler(makeDeps())
    await handler(kafkaEvent([envelope, second]))
    const keys = s3Mock.commandCalls(PutObjectCommand).map((p) => p.args[0].input.Key)
    expect(keys).toEqual([archiveKeyFor(envelope), archiveKeyFor(second)])
  })
})

describe('late stamps of deleted ledger rows (zombie-row guard)', () => {
  const conditionalCheckFailed = () =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    })

  it('conditions the stamp on the row still existing, so it never re-creates a deleted item', async () => {
    const handler = createArchiverHandler(makeDeps())
    await handler(kafkaEvent([envelope]))
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input
    expect(update.ConditionExpression).toBe('attribute_exists(pk)')
  })

  it('drops the stamp when the row was already deleted and keeps processing the batch', async () => {
    const second = { ...envelope, eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000002' }
    ddbMock.on(UpdateCommand).rejectsOnce(conditionalCheckFailed()).resolves({})
    const handler = createArchiverHandler(makeDeps())
    await expect(handler(kafkaEvent([envelope, second]))).resolves.toBeUndefined()
    // both envelopes still reach S3 — the archive write is unaffected by the ledger race
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2)
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(2)
  })

  it('still throws on other ledger errors so the ESM retries the batch', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('provisioned throughput exceeded'))
    const handler = createArchiverHandler(makeDeps())
    await expect(handler(kafkaEvent([envelope]))).rejects.toThrow('provisioned throughput exceeded')
  })
})

describe('log lines (docs/OBSERVABILITY.md)', () => {
  const second = { ...envelope, eventId: '0197d2a6-aaaa-4bbb-8ccc-000000000002' }
  type Line = Record<string, unknown>
  const capture = (onLine?: () => void) => {
    const lines: Line[] = []
    const log = createLogger('archiver', (line) => {
      onLine?.()
      lines.push(JSON.parse(line) as Line)
    })
    return { lines, log }
  }

  it('names every record of the batch before it writes anything', async () => {
    const writesWhenLogged: number[] = []
    const { lines, log } = capture(() => writesWhenLogged.push(s3Mock.calls().length))
    await createArchiverHandler({ ...makeDeps(), log })(kafkaEvent([envelope, second]))

    expect(lines[0]).toMatchObject({
      level: 'info',
      component: 'archiver',
      msg: 'batch',
      count: 2,
      eventIds: [envelope.eventId, second.eventId],
      spans: ['wos.events.v1/0:100-101'],
    })
    expect(writesWhenLogged[0]).toBe(0)
  })

  it('logs archived per record with its ids, its place in Kafka, lagMs, tookMs and the key', async () => {
    const { lines, log } = capture()
    await createArchiverHandler({ ...makeDeps(), log })(
      kafkaEvent([envelope], undefined, {}, Date.now() - 1500),
    )

    const archived = lines.find((line) => line.msg === 'archived')
    expect(archived).toMatchObject({
      eventId: envelope.eventId,
      seq: envelope.seq,
      type: 'note',
      tripId: 'trip-1',
      topic: 'wos.events.v1',
      partition: 0,
      offset: 100,
      key: archiveKeyFor(envelope),
    })
    expect(archived!.lagMs).toBeGreaterThanOrEqual(1500)
    expect(archived!.tookMs).toBeGreaterThanOrEqual(0)
    expect(archived).not.toHaveProperty('text')
  })

  it('carries the request id and the replay mark of the record headers', async () => {
    const { lines, log } = capture()
    await createArchiverHandler({ ...makeDeps(), log })(
      kafkaEvent([envelope], undefined, { 'wos-request-id': 'Ix2rChLRIAMEZIw=', 'wos-replay': 'true' }),
    )
    expect(lines.find((line) => line.msg === 'batch')).toMatchObject({
      requestIds: ['Ix2rChLRIAMEZIw='],
      replay: true,
    })
    expect(lines.find((line) => line.msg === 'archived')).toMatchObject({
      requestId: 'Ix2rChLRIAMEZIw=',
      replay: true,
    })
  })

  it('logs record failed with the poison record before it rethrows', async () => {
    const { lines, log } = capture()
    const handler = createArchiverHandler({ ...makeDeps(), log })
    await expect(
      handler(kafkaEvent([envelope, second], [JSON.stringify(envelope), '{"not":"an envelope"}'])),
    ).rejects.toThrow()

    expect(lines.map((line) => line.msg)).toEqual(['batch', 'record failed'])
    expect(lines[1]).toMatchObject({
      level: 'error',
      topic: 'wos.events.v1',
      partition: 0,
      offset: 101,
      err: expect.stringMatching(/^ZodError/),
    })
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })

  it('logs record failed with the event id when a write fails', async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error('SlowDown'))
    const { lines, log } = capture()
    await expect(
      createArchiverHandler({ ...makeDeps(), log })(kafkaEvent([envelope])),
    ).rejects.toThrow('SlowDown')
    expect(lines.at(-1)).toMatchObject({
      level: 'error',
      msg: 'record failed',
      eventId: envelope.eventId,
      offset: 100,
      err: 'Error: SlowDown',
    })
  })

  it('archives as usual when the log sink throws', async () => {
    const log = createLogger('archiver', () => {
      throw new Error('EPIPE')
    })
    await createArchiverHandler({ ...makeDeps(), log })(kafkaEvent([envelope, second]))
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2)
  })
})
