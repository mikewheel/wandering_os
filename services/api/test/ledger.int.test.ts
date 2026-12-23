import { execSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { S3Client, type GetObjectCommand } from '@aws-sdk/client-s3'
import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import {
  createDdbRevisionStore,
  envelopeSchema,
  hashToken,
  isHeld,
  withheldReason,
  type Envelope,
} from '@wos/shared'
import { createProduceHandler } from '../src/produce.js'
import { createTripsHandler } from '../src/trips.js'
import { apiEvent, multipartBody, parseBody, readFixture } from './helpers.js'

/**
 * The produce handler and the trips routes against DynamoDB Local, because
 * the ledger's rules live in update, condition and projection expressions
 * that a mocked client never evaluates.
 */
const dockerUp = (() => {
  try {
    execSync('docker info', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const TABLE = 'wos-ledger'
const uuid = (n: number): string => `0197d2a6-0000-4000-8000-${String(n).padStart(12, '0')}`

describe.skipIf(!dockerUp)('produce ledger (DynamoDB Local)', () => {
  let container: StartedTestContainer
  let ddb: DynamoDBDocumentClient
  let sent: Envelope[]
  let clock = Date.parse('2026-12-19T12:00:00.000Z')

  beforeAll(async () => {
    container = await new GenericContainer('amazon/dynamodb-local:2.5.3')
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start()
    const raw = new DynamoDBClient({
      endpoint: `http://${container.getHost()}:${container.getMappedPort(8000)}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    })
    await raw.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      }),
    )
    ddb = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } })
  }, 120_000)

  afterAll(async () => {
    await container?.stop()
  })

  /** Runs as the handler sends, to read what the ledger held before Kafka saw the event. */
  let atSend: (() => Promise<void>) | undefined
  const produce = async (part: 'event' | 'events', payload: unknown) => {
    sent = []
    const handler = createProduceHandler({
      s3: new S3Client({}),
      ddb,
      sendEnvelopes: async (envelopes) => {
        await atSend?.()
        sent.push(...envelopes)
      },
      loadTokens: async () => [{ hash: hashToken('owner'), role: 'owner' }],
      env: { assetsBucket: 'assets', ledgerTable: TABLE },
      now: () => new Date((clock += 1000)),
    })
    const body = multipartBody('B', [{ name: part, data: JSON.stringify(payload) }])
    return handler(
      apiEvent({
        headers: { 'content-type': 'multipart/form-data; boundary=B', authorization: 'Bearer owner' },
        body,
      }),
    )
  }
  const envelopeOf = (over: Partial<Envelope> & { eventId: string }) => ({
    schema: 1,
    type: 'note',
    createdAt: '2026-07-04T16:00:00.000Z',
    tzOffsetMin: -420,
    tripId: null,
    streamSessionId: null,
    text: null,
    meta: {},
    ...over,
  })
  const post = (over: Partial<Envelope> & { eventId: string }) => produce('event', envelopeOf(over))
  const row = async (pk: string, sk: string) =>
    (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk, sk } }))).Item
  const state = (tripId: string) => row(`TRIP#${tripId}`, 'STATE')
  const active = async () => (await row('ACTIVE', 'TRIP'))?.tripId

  const start = (tripId: string, n: number, over: Partial<Envelope> = {}) =>
    post({ eventId: uuid(n), type: 'trip_start', tripId, text: 'Maine', ...over })
  const end = (tripId: string, n: number, over: Partial<Envelope> = {}) =>
    post({
      eventId: uuid(n),
      type: 'trip_end',
      tripId,
      createdAt: '2026-07-08T16:00:00.000Z',
      ...over,
    })

  it('a first trip_start opens the trip and makes it the active one', async () => {
    await start('t-first', 1)
    expect(await state('t-first')).toMatchObject({
      tripId: 't-first',
      name: 'Maine',
      startedAt: '2026-07-04T16:00:00.000Z',
      tz: -420,
      status: 'live',
    })
    expect(await active()).toBe('t-first')
    await end('t-first', 2)
    expect(await active()).toBeUndefined()
  })

  it('a repeated trip_start changes nothing: hidden, ended and graph positions survive', async () => {
    await start('t-hidden', 10)
    await end('t-hidden', 11)
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: 'TRIP#t-hidden', sk: 'STATE' },
        UpdateExpression: 'SET visibility = :h, lastEventId = :e, count_Note = :n',
        ExpressionAttributeValues: { ':h': 'hidden', ':e': uuid(11), ':n': 4 },
      }),
    )
    const before = await state('t-hidden')
    await start('t-now', 12, { createdAt: '2026-08-01T00:00:00.000Z' })

    const result = await start('t-hidden', 10)
    expect(parseBody(result).duplicate).toBe(true)
    expect(await state('t-hidden')).toEqual(before)
    expect(await active()).toBe('t-now')
    await end('t-now', 13, { createdAt: '2026-08-02T00:00:00.000Z' })
  })

  it('keeps a trip ended when trip_end arrived first', async () => {
    await end('t-reordered', 20)
    await start('t-reordered', 21)
    expect(await state('t-reordered')).toMatchObject({
      name: 'Maine',
      status: 'archived',
      endedAt: '2026-07-08T16:00:00.000Z',
    })
    expect(await active()).toBeUndefined()
  })

  describe('publish while live', () => {
    const off = { publishWhileLive: false }

    it('stores the flag from a trip_start sent with the switch off', async () => {
      await start('t-held', 90, { meta: off })
      expect(await state('t-held')).toMatchObject({ startedAt: '2026-07-04T16:00:00.000Z', ...off })
    })

    it('stores no flag for a trip_start without one', async () => {
      await start('t-open', 91)
      expect(await state('t-open')).not.toHaveProperty('publishWhileLive')
      await end('t-open', 92)
    })

    it('a retried trip_start leaves a stored flag, the release and the end alone', async () => {
      await start('t-retry', 93, { meta: off })
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { pk: 'TRIP#t-retry', sk: 'STATE' },
          UpdateExpression: 'SET publishWhileLive = :on, holdReleasedAt = :at',
          ExpressionAttributeValues: { ':on': true, ':at': '2026-07-05T00:00:00.000Z' },
        }),
      )
      await end('t-retry', 94)
      const before = await state('t-retry')
      expect(parseBody(await start('t-retry', 93, { meta: off })).duplicate).toBe(true)
      expect(await state('t-retry')).toEqual(before)
    })

    it('trip_end keeps the flag and adds endedAt, which ends the hold', async () => {
      await start('t-ends', 95, { meta: off })
      expect(isHeld((await state('t-ends'))!)).toBe(true)
      await end('t-ends', 96)
      const ended = await state('t-ends')
      expect(ended).toMatchObject({ ...off, endedAt: '2026-07-08T16:00:00.000Z', status: 'archived' })
      expect(isHeld(ended!)).toBe(false)
    })

    it('publish releases a held trip once, and a retried trip_start keeps it released', async () => {
      await start('t-release', 97, { meta: off })
      const invoked: unknown[] = []
      const trips = createTripsHandler({
        ddb,
        s3: new S3Client({}),
        lambda: { send: async (command: unknown) => void invoked.push(command) } as never,
        cloudFront: new CloudFrontClient({}),
        loadTokens: async () => [{ hash: hashToken('owner'), role: 'owner' }],
        env: { ledgerTable: TABLE, webBucket: 'web', distributionId: 'E1', publisherFn: 'publisher', archiveBucket: 'archive' },
        now: () => new Date((clock += 1000)),
      })
      const publish = () =>
        trips(
          apiEvent({
            method: 'POST',
            path: '/v1/trips/t-release/publish',
            routeKey: 'POST /v1/trips/{tripId}/publish',
            pathParameters: { tripId: 't-release' },
            headers: { authorization: 'Bearer owner' },
          }),
        )

      expect((await publish()).statusCode).toBe(202)
      const released = await state('t-release')
      expect(released).toMatchObject({ ...off, visibility: 'visible' })
      expect(released?.holdReleasedAt).toEqual(expect.any(String))
      expect(isHeld(released!)).toBe(false)
      expect(invoked).toHaveLength(1)

      await start('t-release', 97, { meta: off })
      expect(await state('t-release')).toEqual(released)
      await end('t-release', 98)
    })
  })

  it('an imported trip never goes live or takes over from the active trip', async () => {
    await start('t-live', 30, { createdAt: '2026-09-01T00:00:00.000Z' })
    const meta = { importedAt: '2026-12-19T00:00:00.000Z' }
    await start('t-import', 31, { createdAt: '2019-09-01T00:00:00.000Z', meta })
    expect((await state('t-import'))?.status).toBe('archived')
    expect(await active()).toBe('t-live')
    await end('t-import', 32, { createdAt: '2019-09-09T00:00:00.000Z', meta })
    expect(await active()).toBe('t-live')
    await end('t-live', 33, { createdAt: '2026-09-02T00:00:00.000Z' })
  })

  describe('event_edit and event_delete', () => {
    const revise = (type: 'event_edit' | 'event_delete', n: number, target: string, over = {}) =>
      post({
        eventId: uuid(n),
        type,
        createdAt: '2026-12-01T00:00:00.000Z',
        text: type === 'event_edit' ? 'fixed' : null,
        meta: { targetEventId: target },
        ...over,
      })

    it("files the change under the target's trip, whatever trip the client names", async () => {
      await post({ eventId: uuid(40), tripId: 't-rev', text: 'tpyo' })
      const result = await revise('event_edit', 41, uuid(40).toUpperCase(), { tripId: 'wrong' })
      expect(result.statusCode).toBe(202)
      expect(sent[0]).toMatchObject({ type: 'event_edit', tripId: 't-rev' })
      expect(envelopeSchema.parse(sent[0])).toBeTruthy()
      const store = createDdbRevisionStore(ddb, TABLE)
      expect(await store.get('t-rev', uuid(40))).toEqual({ deleted: false, text: 'fixed' })
    })

    it('finds a photo that was sent under an upper-case id, whose repeat in either case is a duplicate', async () => {
      const photo = { type: 'photo' as const, tripId: 't-case', text: 'pier' }
      const first = await post({ ...photo, eventId: uuid(48).toUpperCase() })
      expect(parseBody(first)).toMatchObject({ eventId: uuid(48), duplicate: false })
      for (const eventId of [uuid(48), uuid(48).toUpperCase()]) {
        expect(parseBody(await post({ ...photo, eventId }))).toMatchObject({ eventId: uuid(48), duplicate: true })
      }

      const removed = await revise('event_delete', 47, uuid(48), { tripId: 'wrong' })
      expect(removed.statusCode).toBe(202)
      expect(sent[0]).toMatchObject({ type: 'event_delete', tripId: 't-case' })
      expect(await createDdbRevisionStore(ddb, TABLE).get('t-case', uuid(48))).toEqual({
        deleted: true,
        fixT: null,
      })
    })

    it('keeps the newest edit when an older one arrives late', async () => {
      await post({ eventId: uuid(42), tripId: 't-rev', text: 'a' })
      await revise('event_edit', 43, uuid(42), { text: 'new', createdAt: '2026-12-02T00:00:00.000Z' })
      await revise('event_edit', 44, uuid(42), { text: 'old' })
      const store = createDdbRevisionStore(ddb, TABLE)
      expect((await store.get('t-rev', uuid(42)))?.text).toBe('new')
    })

    it('accepts a delete whose target has not arrived yet', async () => {
      const result = await revise('event_delete', 45, uuid(46), { tripId: 't-rev' })
      expect(result.statusCode).toBe(202)
      const store = createDdbRevisionStore(ddb, TABLE)
      expect(await store.get('t-rev', uuid(46))).toEqual({ deleted: true })
    })

    describe('the capture time of a deleted event', () => {
      const captured = '2026-07-05T10:00:00.000Z'
      const place = { lat: 44.35, lon: -68.21 }
      const revisions = () => createDdbRevisionStore(ddb, TABLE).list('t-capture')
      const capture = (n: number, meta: Envelope['meta']) =>
        post({ eventId: uuid(n), type: 'photo', tripId: 't-capture', createdAt: captured, meta })
      const move = (n: number, target: string, meta: Envelope['meta']) =>
        revise('event_edit', n, target, { text: null, meta: { targetEventId: target, ...meta } })

      it('is in the row of the delete before Kafka has it, as captured and not as edited', async () => {
        await capture(300, place)
        await capture(301, {})
        await move(302, uuid(300), { newCreatedAt: '2026-07-05T12:00:00.000Z', place: null })
        await move(303, uuid(301), { place })
        const seen: unknown[] = []
        atSend = async () => {
          seen.push(Object.fromEntries(await revisions()))
        }
        try {
          await revise('event_delete', 304, uuid(300).toUpperCase())
          await revise('event_delete', 305, uuid(301))
          await revise('event_delete', 304, uuid(300)) // a repeat
        } finally {
          atSend = undefined
        }
        const moved = { deleted: true, createdAt: '2026-07-05T12:00:00.000Z', place: null, fixT: Date.parse(captured) }
        const placed = { deleted: true, place, fixT: null }
        expect(seen).toEqual([
          { [uuid(300)]: moved, [uuid(301)]: { deleted: false, place } },
          { [uuid(300)]: moved, [uuid(301)]: placed },
        ])
        expect(Object.fromEntries(await revisions())).toEqual({ [uuid(300)]: moved, [uuid(301)]: placed })
      })

      it('stands apart where the row of the event does not say whether it came with coordinates', async () => {
        await capture(306, place)
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: { pk: `EV#${uuid(306)}`, sk: 'META' },
            UpdateExpression: 'REMOVE located',
          }),
        )
        await revise('event_delete', 307, uuid(306))
        expect((await revisions()).get(uuid(306))).toEqual({ deleted: true, captureT: Date.parse(captured) })
      })
    })

    it('refuses to delete a trip marker, and records nothing', async () => {
      await start('t-guard', 50, { meta: { importedAt: 'x' } })
      const result = await revise('event_delete', 51, uuid(50))
      expect(result.statusCode).toBe(400)
      expect(parseBody(result).error).toMatch(/trip_start/)
      expect(sent).toHaveLength(0)
      expect(await row(`EV#${uuid(51)}`, 'META')).toBeUndefined()
      expect(await createDdbRevisionStore(ddb, TABLE).get('t-guard', uuid(50))).toBeUndefined()
    })

    it('renames a trip through its trip_start, and a retried trip_start keeps the new name', async () => {
      await start('t-name', 60, { meta: { importedAt: 'x' } })
      await revise('event_edit', 61, uuid(60), { text: 'Acadia' })
      expect((await state('t-name'))?.name).toBe('Acadia')
      await start('t-name', 60, { meta: { importedAt: 'x' } })
      expect((await state('t-name'))?.name).toBe('Acadia')
      expect((await revise('event_edit', 62, uuid(60), { text: '  ' })).statusCode).toBe(400)
    })

    it("moves an event inside its trip and leaves the target's own row as received", async () => {
      await start('t-move', 100, { meta: { importedAt: 'x' } })
      await end('t-move', 101, { meta: { importedAt: 'x' } })
      await post({ eventId: uuid(102), tripId: 't-move', createdAt: '2026-07-05T10:00:00.000Z' })
      const place = { lat: 44.35, lon: -68.21 }
      const moved = await revise('event_edit', 103, uuid(102), {
        text: null,
        meta: { targetEventId: uuid(102), newCreatedAt: '2026-07-05T12:00:00-07:00', place },
      })
      expect(moved.statusCode).toBe(202)
      expect(sent[0]).toMatchObject({ type: 'event_edit', tripId: 't-move', text: null })
      expect(await createDdbRevisionStore(ddb, TABLE).get('t-move', uuid(102))).toEqual({
        deleted: false,
        createdAt: '2026-07-05T19:00:00.000Z',
        place,
      })
      expect(await row(`EV#${uuid(102)}`, 'META')).toMatchObject({
        createdAt: '2026-07-05T10:00:00.000Z',
      })

      const late = await revise('event_edit', 104, uuid(102), {
        text: null,
        meta: { targetEventId: uuid(102), newCreatedAt: '2026-07-08T16:00:01.000Z' },
      })
      expect(late.statusCode).toBe(400)
      expect(parseBody(late).error).toBe(
        'meta.newCreatedAt is after the trip, which ended at 2026-07-08T16:00:00.000Z',
      )
      expect(sent).toHaveLength(0)
      expect(await row(`EV#${uuid(104)}`, 'META')).toBeUndefined()
      expect((await createDdbRevisionStore(ddb, TABLE).get('t-move', uuid(102)))?.createdAt).toBe(
        '2026-07-05T19:00:00.000Z',
      )
    })

    it('keeps an edited trip summary when the original is retried', async () => {
      const summary = { eventId: uuid(70), type: 'trip_summary' as const, tripId: 't-name', text: 'v1' }
      await post(summary)
      await revise('event_edit', 71, uuid(70), { text: 'v2' })
      expect((await state('t-name'))?.summary).toBe('v2')
      await post(summary)
      expect((await state('t-name'))?.summary).toBe('v2')
    })
  })

  describe('a batch', () => {
    const imported = { importedAt: 'x' }
    const revision = (type: 'event_edit' | 'event_delete', n: number, target: string, over: Partial<Envelope> = {}) =>
      envelopeOf({
        eventId: uuid(n),
        type,
        tripId: 'wrong',
        createdAt: '2026-12-01T00:00:00.000Z',
        text: type === 'event_edit' ? 'fixed' : null,
        meta: { targetEventId: target },
        ...over,
      })
    const move = (n: number, target: string, newCreatedAt: string) =>
      revision('event_edit', n, target, { text: null, meta: { targetEventId: target, newCreatedAt } })
    const revisionOfEvent = (tripId: string, eventId: string) =>
      createDdbRevisionStore(ddb, TABLE).get(tripId, eventId)

    it('changes nothing in the ledger when its last event is refused, a trip_delete included', async () => {
      await start('t-kept', 240, { createdAt: '2026-12-14T00:00:00.000Z' })
      const before = await state('t-kept')
      const refused = await produce('events', [
        envelopeOf({ eventId: uuid(241), tripId: 't-kept', text: 'first' }),
        envelopeOf({ eventId: uuid(242), type: 'trip_delete', tripId: 't-kept' }),
        revision('event_delete', 243, uuid(240)),
      ])
      expect(refused.statusCode).toBe(400)
      expect(parseBody(refused).error).toBe('a trip_start event cannot be deleted')
      expect(sent).toHaveLength(0)
      expect(await state('t-kept')).toEqual(before)
      expect(withheldReason(await state('t-kept'))).toBeNull()
      expect(await active()).toBe('t-kept')
      for (const n of [241, 242, 243]) expect(await row(`EV#${uuid(n)}`, 'META')).toBeUndefined()

      // the app then sends the events one at a time, and each is a first
      const single = await post({ eventId: uuid(241), tripId: 't-kept', text: 'first' })
      expect(parseBody(single)).toMatchObject({ eventId: uuid(241), duplicate: false })
      await end('t-kept', 244, { createdAt: '2026-12-14T10:00:00.000Z' })
    })

    it('files an edit and a delete under the trip of the events they name, sent in the same batch', async () => {
      const result = await produce('events', [
        envelopeOf({ eventId: uuid(250), tripId: 't-batch', text: 'tpyo' }),
        envelopeOf({ eventId: uuid(251), tripId: 't-batch', text: 'by mistake' }),
        envelopeOf({ eventId: uuid(254), type: 'location', tripId: 't-batch', meta: { lat: 44.35, lon: -68.21 } }),
        revision('event_edit', 252, uuid(250)),
        revision('event_delete', 253, uuid(251)),
        revision('event_delete', 257, uuid(254)),
      ])
      expect(parseBody(result)).toEqual({ accepted: 6, duplicates: 0 })
      expect(new Set(sent.map((env) => env.tripId))).toEqual(new Set(['t-batch']))
      expect(await revisionOfEvent('t-batch', uuid(250))).toEqual({ deleted: false, text: 'fixed' })
      expect(await revisionOfEvent('t-batch', uuid(251))).toEqual({ deleted: true, fixT: null })
      expect(await revisionOfEvent('t-batch', uuid(254))).toEqual({
        deleted: true,
        fixT: Date.parse('2026-07-04T16:00:00.000Z'),
      })
    })

    it('renames a trip whose trip_start is in the same batch', async () => {
      const result = await produce('events', [
        envelopeOf({ eventId: uuid(255), type: 'trip_start', tripId: 't-batch-name', text: 'Maine', meta: imported }),
        revision('event_edit', 256, uuid(255), { text: 'Acadia' }),
      ])
      expect(parseBody(result)).toEqual({ accepted: 2, duplicates: 0 })
      expect((await state('t-batch-name'))?.name).toBe('Acadia')
    })

    it('checks an edit or delete against an event of the same batch', async () => {
      const tripId = 't-batch-check'
      const trip = [
        envelopeOf({ eventId: uuid(260), type: 'trip_start', tripId, text: 'Maine', meta: imported }),
        envelopeOf({ eventId: uuid(261), tripId, createdAt: '2026-07-05T10:00:00.000Z', text: 'on the pier' }),
        envelopeOf({ eventId: uuid(262), type: 'trip_end', tripId, createdAt: '2026-07-08T16:00:00.000Z' }),
        // the end of another trip sets no limit
        envelopeOf({ eventId: uuid(264), type: 'trip_end', tripId: 't-batch-other', createdAt: '2026-07-01T00:00:00.000Z' }),
      ]
      const answers: [Record<string, unknown>, string][] = [
        [revision('event_delete', 263, uuid(260)), 'a trip_start event cannot be deleted'],
        [
          move(263, uuid(261), '2026-07-04T15:59:59.000Z'),
          'meta.newCreatedAt is before the trip, which started at 2026-07-04T16:00:00.000Z',
        ],
        [
          move(263, uuid(261), '2026-07-08T16:00:01.000Z'),
          'meta.newCreatedAt is after the trip, which ended at 2026-07-08T16:00:00.000Z',
        ],
      ]
      for (const [refused, error] of answers) {
        const result = await produce('events', [...trip, refused])
        expect(result.statusCode).toBe(400)
        expect(parseBody(result).error).toBe(error)
        expect(await state(tripId)).toBeUndefined()
      }

      const moved = await produce('events', [...trip, move(263, uuid(261), '2026-07-05T19:00:00.000Z')])
      expect(parseBody(moved)).toEqual({ accepted: 5, duplicates: 0 })
      expect((await revisionOfEvent(tripId, uuid(261)))?.createdAt).toBe('2026-07-05T19:00:00.000Z')
    })

    it('keeps the stored start of a trip when its trip_start is sent again with an edit', async () => {
      const tripId = 't-batch-again'
      const trip_start = { eventId: uuid(265), type: 'trip_start' as const, tripId, text: 'Maine', meta: imported }
      await post(trip_start)
      await post({ eventId: uuid(266), tripId, createdAt: '2026-07-05T10:00:00.000Z' })
      const result = await produce('events', [
        // a second trip_start for the trip, with a later time, leaves startedAt as it is
        envelopeOf({ ...trip_start, eventId: uuid(267), createdAt: '2026-07-06T00:00:00.000Z' }),
        move(268, uuid(266), '2026-07-05T09:00:00.000Z'),
      ])
      expect(parseBody(result)).toEqual({ accepted: 2, duplicates: 0 })
      expect((await state(tripId))?.startedAt).toBe('2026-07-04T16:00:00.000Z')
    })

    it('puts the v0.1.0 events that follow a trip_start into its trip', async () => {
      const note = JSON.parse(readFixture('legacy-note.json')) as { id: string }
      const location = JSON.parse(readFixture('legacy-location.json')) as { id: string }
      const result = await produce('events', [
        note,
        envelopeOf({ eventId: uuid(270), type: 'trip_start', tripId: 't-batch-v010', createdAt: '2026-12-15T00:00:00.000Z' }),
        location,
        revision('event_edit', 271, location.id),
      ])
      expect(parseBody(result)).toEqual({ accepted: 4, duplicates: 0 })
      expect(sent.map((env) => env.tripId)).toEqual([null, 't-batch-v010', 't-batch-v010', 't-batch-v010'])
      expect(await row(`EV#${location.id.toLowerCase()}`, 'META')).toMatchObject({ tripId: 't-batch-v010' })
      await end('t-batch-v010', 272, { createdAt: '2026-12-15T10:00:00.000Z' })
    })

    it('counts the second of two equal events as a duplicate', async () => {
      const note = envelopeOf({ eventId: uuid(275), tripId: 't-batch', text: 'once' })
      const result = await produce('events', [note, note])
      expect(parseBody(result)).toEqual({ accepted: 1, duplicates: 1 })
      expect(new Set(sent.map((env) => env.seq)).size).toBe(1)
    })
  })

  it('leaves other ledger rows alone', async () => {
    await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: 'ATLAS', sk: 'PUBLISH', x: 1 } }))
    await start('t-other', 80)
    expect(await row('ATLAS', 'PUBLISH')).toMatchObject({ x: 1 })
  })

  describe('trip_delete', () => {
    const tripDelete = (tripId: string, n: number, over: Partial<Envelope> = {}) =>
      post({ eventId: uuid(n), type: 'trip_delete', tripId, createdAt: '2026-12-01T00:00:00.000Z', ...over })

    it('hides the trip with its tombstone and clears the active pointer before Kafka', async () => {
      await start('t-del', 110, { createdAt: '2026-11-01T00:00:00.000Z' })
      expect(await active()).toBe('t-del')
      let before: { state?: Record<string, unknown>; active?: unknown } = {}
      atSend = async () => {
        before = { state: await state('t-del'), active: await active() }
      }
      try {
        expect((await tripDelete('t-del', 111)).statusCode).toBe(202)
      } finally {
        atSend = undefined
      }
      expect(before.state).toMatchObject({
        tripId: 't-del',
        name: 'Maine',
        status: 'live',
        visibility: 'hidden',
        deletedAt: '2026-12-01T00:00:00.000Z',
      })
      expect(before.active).toBeUndefined()
      expect(sent).toEqual([expect.objectContaining({ type: 'trip_delete', tripId: 't-del' })])
    })

    it('keeps the first time through a repeated post and a second trip_delete', async () => {
      await tripDelete('t-del-twice', 112)
      expect(parseBody(await tripDelete('t-del-twice', 112)).duplicate).toBe(true)
      const second = await tripDelete('t-del-twice', 113, { createdAt: '2026-12-05T00:00:00.000Z' })
      expect(parseBody(second).duplicate).toBe(false)
      expect((await state('t-del-twice'))?.deletedAt).toBe('2026-12-01T00:00:00.000Z')
    })

    it('leaves the active pointer of another trip in place', async () => {
      await start('t-still-active', 114, { createdAt: '2026-11-10T00:00:00.000Z' })
      await tripDelete('t-del-other', 115)
      expect(await active()).toBe('t-still-active')
      await end('t-still-active', 116, { createdAt: '2026-11-11T00:00:00.000Z' })
    })

    it('accepts a trip the ledger has not seen, and a late trip_start leaves it inactive and deleted', async () => {
      expect((await tripDelete('t-del-unseen', 117)).statusCode).toBe(202)
      expect(await state('t-del-unseen')).toEqual({
        pk: 'TRIP#t-del-unseen',
        sk: 'STATE',
        tripId: 't-del-unseen',
        visibility: 'hidden',
        deletedAt: '2026-12-01T00:00:00.000Z',
      })
      // sent with "Publish while live" off, so the produce function stores its hold too
      const late = await start('t-del-unseen', 118, {
        createdAt: '2026-11-20T00:00:00.000Z',
        meta: { publishWhileLive: false },
      })
      expect(late.statusCode).toBe(202)
      expect(await active()).toBeUndefined()
      const after = await state('t-del-unseen')
      expect(after).toMatchObject({
        name: 'Maine',
        publishWhileLive: false,
        visibility: 'hidden',
        deletedAt: '2026-12-01T00:00:00.000Z',
      })
      expect(withheldReason(after)).toBe('deleted')
    })

    it('still accepts and produces the events of a deleted trip', async () => {
      await tripDelete('t-del-late', 119)
      const result = await post({ eventId: uuid(120), tripId: 't-del-late', text: 'still capturing' })
      expect(result.statusCode).toBe(202)
      expect(sent).toEqual([expect.objectContaining({ eventId: uuid(120), tripId: 't-del-late' })])
    })
  })

  describe('the owner trip list', () => {
    const trips = (event: ReturnType<typeof apiEvent>) =>
      createTripsHandler({
        ddb,
        s3: new S3Client({}),
        lambda: { send: async () => ({}) } as never,
        cloudFront: new CloudFrontClient({}),
        loadTokens: async () => [{ hash: hashToken('owner'), role: 'owner' }],
        env: { ledgerTable: TABLE, webBucket: 'web', distributionId: 'E1', publisherFn: 'publisher', archiveBucket: 'archive' },
        now: () => new Date((clock += 1000)),
      })(event)
    const owner = { authorization: 'Bearer owner' }
    const list = async () =>
      parseBody(await trips(apiEvent({ method: 'GET', path: '/v1/trips', routeKey: 'GET /v1/trips', headers: owner })))
        .trips as Record<string, unknown>[]
    const one = (tripId: string) =>
      trips(
        apiEvent({
          method: 'GET',
          path: `/v1/trips/${tripId}`,
          routeKey: 'GET /v1/trips/{tripId}',
          pathParameters: { tripId },
          headers: owner,
        }),
      )
    const listed = async (tripId: string) => (await list()).find((trip) => trip.tripId === tripId)

    it('reads a held trip as held, and its release once the owner publishes it', async () => {
      await start('t-list-held', 130, { createdAt: '2026-12-10T00:00:00.000Z', meta: { publishWhileLive: false } })
      const held = {
        tripId: 't-list-held',
        name: 'Maine',
        startedAt: '2026-12-10T00:00:00.000Z',
        endedAt: null,
        status: 'live',
        withheld: 'held',
        holdReleasedAt: null,
      }
      expect(parseBody(await one('t-list-held'))).toEqual(held)
      expect(await listed('t-list-held')).toEqual(held)

      const publish = await trips(
        apiEvent({
          method: 'POST',
          path: '/v1/trips/t-list-held/publish',
          routeKey: 'POST /v1/trips/{tripId}/publish',
          pathParameters: { tripId: 't-list-held' },
          headers: owner,
        }),
      )
      expect(publish.statusCode).toBe(202)
      const released = parseBody(await one('t-list-held'))
      expect(released).toEqual({ ...held, withheld: null, holdReleasedAt: expect.any(String) })
      expect(await listed('t-list-held')).toEqual(released)
      await end('t-list-held', 131, { createdAt: '2026-12-11T00:00:00.000Z' })
    })

    it('leaves out a deleted trip and one without a stored trip_start, and lists the rest newest first', async () => {
      await start('t-list-gone', 132, { createdAt: '2026-12-12T00:00:00.000Z' })
      await post({ eventId: uuid(133), type: 'trip_delete', tripId: 't-list-gone', createdAt: '2026-12-13T00:00:00.000Z' })
      // the graph-writer's row for fixes that arrived before their trip_start
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { pk: 'TRIP#t-list-early', sk: 'STATE' },
          UpdateExpression: 'SET tripId = :tripId, lastEventId = :eventId ADD count_Geo :one',
          ExpressionAttributeValues: { ':tripId': 't-list-early', ':eventId': 'e-early-1', ':one': 1 },
        }),
      )

      const all = await list()
      expect(all.map((trip) => trip.tripId)).not.toContain('t-list-gone')
      expect(all.map((trip) => trip.tripId)).not.toContain('t-list-early')
      expect(all.map((trip) => trip.tripId)).toContain('t-list-held')
      const starts = all.map((trip) => Date.parse(trip.startedAt as string))
      expect(starts).toEqual([...starts].sort((a, b) => b - a))
      expect((await one('t-list-gone')).statusCode).toBe(410)
      expect((await one('t-list-early')).statusCode).toBe(404)
    })
  })

  describe('reading one event', () => {
    const archive = new Map<string, Envelope>()
    /** What the archiver does with each envelope Kafka saw: store it and stamp its receipt. */
    const archiveSent = async () => {
      for (const env of sent) {
        const key = `events/${env.createdAt.slice(0, 10).replaceAll('-', '/')}/${env.eventId}/event.json`
        archive.set(key, env)
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: { pk: `EV#${env.eventId}`, sk: 'META' },
            UpdateExpression: 'SET archivedAt = :at, s3EventKey = :key',
            ExpressionAttributeValues: { ':at': new Date(clock).toISOString(), ':key': key },
          }),
        )
      }
    }
    const archiveReader = {
      send: async (command: GetObjectCommand) => ({
        Body: { transformToString: async () => JSON.stringify(archive.get(command.input.Key ?? '')) },
      }),
    }
    const read = (eventId: string) =>
      createTripsHandler({
        ddb,
        s3: archiveReader as never,
        lambda: { send: async () => ({}) } as never,
        cloudFront: new CloudFrontClient({}),
        loadTokens: async () => [{ hash: hashToken('owner'), role: 'owner' }],
        env: {
          ledgerTable: TABLE,
          webBucket: 'web',
          distributionId: 'E1',
          publisherFn: 'publisher',
          archiveBucket: 'archive',
        },
      })(
        apiEvent({
          method: 'GET',
          path: `/v1/events/${eventId}`,
          routeKey: 'GET /v1/events/{eventId}',
          pathParameters: { eventId },
          headers: { authorization: 'Bearer owner' },
        }),
      )

    it('gives a stray its archived text, then its edit, then no text once deleted', async () => {
      const long = 'A stray note longer than the homepage excerpt keeps. '.repeat(6)
      await post({ eventId: uuid(140), text: long })
      expect((await read(uuid(140))).statusCode).toBe(409)
      await archiveSent()
      expect(parseBody(await read(uuid(140)))).toEqual({
        eventId: uuid(140),
        tripId: null,
        type: 'note',
        text: long,
        createdAt: '2026-07-04T16:00:00.000Z',
        place: null,
        edited: false,
        deleted: false,
      })

      await post({
        eventId: uuid(141),
        type: 'event_edit',
        createdAt: '2026-12-01T00:00:00.000Z',
        text: 'Shorter now.',
        meta: { targetEventId: uuid(140) },
      })
      expect(parseBody(await read(uuid(140)))).toMatchObject({ text: 'Shorter now.', edited: true, deleted: false })

      await post({
        eventId: uuid(142),
        type: 'event_delete',
        createdAt: '2026-12-02T00:00:00.000Z',
        meta: { targetEventId: uuid(140) },
      })
      expect(parseBody(await read(uuid(140)))).toMatchObject({ text: null, place: null, edited: false, deleted: true })
    })

    it('gives the time and place of the newest edit of each, and null once an edit removes the place', async () => {
      const photo = { eventId: uuid(147), type: 'photo' as const }
      await post({ ...photo, text: 'Ferry dock', meta: { latitude: 37.795, longitude: -122.393 } })
      await archiveSent()
      const edit = (n: number, createdAt: string, meta: Envelope['meta']) =>
        post({ eventId: uuid(n), type: 'event_edit', createdAt, meta: { targetEventId: uuid(147), ...meta } })
      expect(parseBody(await read(uuid(147)))).toMatchObject({
        createdAt: '2026-07-04T16:00:00.000Z',
        place: { lat: 37.795, lon: -122.393 },
      })

      await edit(148, '2026-12-02T00:00:00.000Z', { place: { lat: 37.808, lon: -122.41 } })
      // older than the edit that is stored, so only its time counts
      await edit(149, '2026-12-01T00:00:00.000Z', {
        newCreatedAt: '2026-07-04T17:30:00.000+02:00',
        place: { lat: 37.75, lon: -122.45 },
      })
      expect(parseBody(await read(uuid(147)))).toMatchObject({
        text: 'Ferry dock',
        createdAt: '2026-07-04T15:30:00.000Z',
        place: { lat: 37.808, lon: -122.41 },
        edited: false,
      })

      await edit(150, '2026-12-03T00:00:00.000Z', { place: null })
      expect(parseBody(await read(uuid(147)))).toMatchObject({
        createdAt: '2026-07-04T15:30:00.000Z',
        place: null,
      })
    })

    it('reads an event whose client sent its id in capitals, before and after an edit', async () => {
      const sentId = 'ABCDEF01-2345-4789-8BCD-EF0123456789'
      const eventId = sentId.toLowerCase()
      const expectBoth = async (event: object) => {
        for (const id of [sentId, eventId]) expect(parseBody(await read(id))).toMatchObject({ eventId, ...event })
      }
      await post({ eventId: sentId, text: 'sent in capitals' })
      await archiveSent()
      await expectBoth({ text: 'sent in capitals', edited: false })
      await post({
        eventId: uuid(146),
        type: 'event_edit',
        createdAt: '2026-12-01T00:00:00.000Z',
        text: 'edited since',
        meta: { targetEventId: sentId },
      })
      await expectBoth({ text: 'edited since', edited: true })
    })

    it('reads an event whose row a replay wrote after the ledger was lost', async () => {
      const Key = { pk: `EV#${uuid(151)}`, sk: 'META' }
      await post({ eventId: uuid(151), text: 'kept in the archive' })
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key }))
      expect((await read(uuid(151))).statusCode).toBe(404)
      // what `just replay --reset` does to the row of each event it sends
      await ddb.send(new UpdateCommand({ TableName: TABLE, Key, UpdateExpression: 'REMOVE graphedAt' }))
      expect((await read(uuid(151))).statusCode).toBe(409)
      await archiveSent()
      const answer = await read(uuid(151))
      expect(answer.statusCode).toBe(200)
      expect(parseBody(answer)).toMatchObject({
        type: 'note',
        text: 'kept in the archive',
        createdAt: '2026-07-04T16:00:00.000Z',
      })
    })

    it('410s an event of a deleted trip', async () => {
      await start('t-read-gone', 143)
      await post({ eventId: uuid(144), tripId: 't-read-gone', text: 'gone soon' })
      await archiveSent()
      expect(parseBody(await read(uuid(144)))).toMatchObject({ tripId: 't-read-gone', text: 'gone soon' })
      await post({ eventId: uuid(145), type: 'trip_delete', tripId: 't-read-gone' })
      expect((await read(uuid(144))).statusCode).toBe(410)
    })
  })
})
