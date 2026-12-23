import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newSeq } from '@wos/shared'
import type { HiddenTripResult } from '@wos/publisher'
import { parseArgs, publish, tripUrl, withheldMessage } from '../src/publish.js'

describe('publish CLI plumbing (PRD §9.2)', () => {
  it('parses --trip and --from-archive', () => {
    expect(parseArgs([])).toEqual({ fromArchive: false, atlas: false })
    expect(parseArgs(['--trip', 'abc'])).toEqual({ trip: 'abc', fromArchive: false, atlas: false })
    expect(parseArgs(['--trip', 'abc', '--from-archive'])).toEqual({
      trip: 'abc',
      fromArchive: true,
      atlas: false,
    })
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument')
  })

  it('parses --atlas (full homepage backfill, PRD §9.7) — no --trip required', () => {
    expect(parseArgs(['--atlas'])).toEqual({ fromArchive: false, atlas: true })
    expect(parseArgs(['--atlas', '--from-archive'])).toEqual({ fromArchive: true, atlas: true })
  })

  it('says a held trip is held until it ends, and how to release it (PRD §9.3)', () => {
    const message = withheldMessage({ tripId: 't1', reason: 'held', deletedObjects: 0 })
    expect(message).toBe(
      'NOT published: t1 is held until it ends, because it started with "Publish while live" off. ' +
        'Removed 0 residual object(s). trip_end publishes it; ' +
        'POST /v1/trips/t1/publish releases it now and it then publishes live.',
    )
  })

  it('says a hidden trip is hidden, and how to un-hide it', () => {
    expect(withheldMessage({ tripId: 't1', reason: 'hidden', deletedObjects: 2 })).toBe(
      'NOT published: t1 is hidden (unpublished). Removed 2 residual object(s). ' +
        'Re-publish from the phone (POST /v1/trips/t1/publish) to un-hide.',
    )
  })

  it('says a deleted trip was deleted, without the advice for a hidden trip', () => {
    expect(withheldMessage({ tripId: 't1', reason: 'deleted', deletedObjects: 3 })).toBe(
      'NOT published: t1 was deleted by a trip_delete. Removed 3 residual object(s). ' +
        'A deleted trip cannot be published again.',
    )
  })

  it('names a reason added to the shared rule later, without the advice for a hidden trip', () => {
    const reason = 'expired' as HiddenTripResult['reason']
    expect(withheldMessage({ tripId: 't1', reason, deletedObjects: 1 })).toBe(
      'NOT published: t1 is withheld (expired). Removed 1 residual object(s).',
    )
  })

  it('prints the CloudFront URL when WOS_WEB_URL is set, an s3 hint otherwise', () => {
    expect(tripUrl('t1', { WOS_WEB_URL: 'https://blog.example/' })).toBe(
      'https://blog.example/trips/t1/',
    )
    expect(tripUrl('t1', { WOS_WEB_BUCKET: 'bucket' })).toContain('s3://bucket/trips/t1/')
  })
})

/**
 * `just publish` end to end over mocked AWS clients. The archive has a note in
 * each of three trips: one the ledger holds, a visible one, and one whose
 * trip_start has not arrived. The web bucket keeps what the CLI writes.
 */
describe('just publish over trips that friends may not see yet', () => {
  const HELD = 'test-held-1'
  const VISIBLE = 'test-visible-1'
  const EARLY = 'test-early-1'
  const rows: Record<string, object> = {
    [`TRIP#${HELD}`]: { tripId: HELD, startedAt: '2026-07-10T09:00:00.000Z', publishWhileLive: false },
    [`TRIP#${VISIBLE}`]: { tripId: VISIBLE, startedAt: '2026-07-11T09:00:00.000Z' },
  }
  const s3 = mockClient(S3Client)
  const ddb = mockClient(DynamoDBDocumentClient)
  const web = new Map<string, string>()
  const archive = new Map(
    [
      [HELD, '0197d2a6-0000-4000-8000-000000000001'],
      [VISIBLE, '0197d2a6-0000-4000-8000-000000000002'],
      [EARLY, '0197d2a6-0000-4000-8000-000000000003'],
    ].map(([tripId, eventId], i) => [
      `events/2026/07/10/${eventId}/event.json`,
      JSON.stringify({
        schema: 1,
        eventId,
        type: 'note',
        createdAt: `2026-07-1${i}T12:00:00.000Z`,
        tzOffsetMin: -420,
        tripId,
        streamSessionId: null,
        text: `a note in ${tripId}`,
        meta: {},
        seq: newSeq(Date.parse('2026-07-10T12:00:00.000Z') + i),
      }),
    ]),
  )
  let printed: string[]

  beforeEach(() => {
    web.clear()
    s3.reset()
    ddb.reset()
    s3.on(ListObjectsV2Command).callsFake(({ Bucket, Prefix }) => ({
      Contents: [...(Bucket === 'test-archive' ? archive : web).keys()]
        .filter((Key) => Key.startsWith(Prefix ?? ''))
        .map((Key) => ({ Key })),
    }))
    s3.on(GetObjectCommand).callsFake(({ Bucket, Key }) => {
      const body = (Bucket === 'test-archive' ? archive : web).get(Key)
      if (body === undefined) throw Object.assign(new Error(`no ${Key}`), { name: 'NoSuchKey' })
      return { ETag: '"1"', Body: { transformToString: async () => body } }
    })
    s3.on(PutObjectCommand).callsFake(({ Key, Body }: PutObjectCommandInput) => {
      web.set(Key!, String(Body))
      return { ETag: '"1"' }
    })
    ddb.on(GetCommand, { TableName: 'test-zones' }).resolves({ Item: { zones: [] } })
    ddb.on(GetCommand, { TableName: 'test-ledger' }).callsFake(({ Key }) => ({ Item: rows[Key.pk] }))
    ddb.on(QueryCommand).resolves({ Items: [] })
    vi.stubEnv('WOS_WEB_BUCKET', 'test-web')
    vi.stubEnv('WOS_ASSETS_BUCKET', 'test-assets')
    vi.stubEnv('WOS_ZONES_TABLE', 'test-zones')
    vi.stubEnv('WOS_ARCHIVE_BUCKET', 'test-archive')
    vi.stubEnv('WOS_LEDGER_TABLE', 'test-ledger')
    printed = []
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void printed.push(String(line)))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('--trip says the trip is held and writes nothing', async () => {
    await publish(['--trip', HELD, '--from-archive'])
    expect(printed).toContain(withheldMessage({ tripId: HELD, reason: 'held', deletedObjects: 0 }))
    expect([...web.keys()]).toEqual([])
  })

  describe('with a graph that does not answer', () => {
    const sockets: Socket[] = []
    let silent: Server

    beforeEach(async () => {
      silent = createServer((socket) => void sockets.push(socket.on('error', () => {})))
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
      vi.stubEnv('WOS_GRAPH_URI', `bolt://127.0.0.1:${(silent.address() as AddressInfo).port}`)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    afterEach(() => {
      vi.useRealTimers()
      for (const socket of sockets.splice(0)) socket.destroy()
      silent.close()
    })

    it('waits five seconds, then publishes from the archive', async () => {
      const published = vi.fn()
      void publish(['--trip', VISIBLE]).then(published, published)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(published).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      expect(published.mock.calls).toEqual([[undefined]])
      expect(JSON.parse(web.get(`trips/${VISIBLE}/data.json`)!).events).toMatchObject([
        { text: `a note in ${VISIBLE}` },
      ])
    })

    it('waits as long as the driver does when no archive is set', async () => {
      vi.stubEnv('WOS_ARCHIVE_BUCKET', '')
      const ended = vi.fn()
      void publish(['--trip', VISIBLE]).then(ended, ended)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(ended).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(String(ended.mock.calls)).toContain('Connection acquisition timed out in 60000 ms')
      expect([...web.keys()]).toEqual([])
    })
  })

  it('--atlas leaves out the held trip and the one without a trip_start', async () => {
    await publish(['--atlas', '--from-archive'])
    const atlas = JSON.parse(web.get('atlas/data.json')!) as { trips: { id: string }[] }
    expect(atlas.trips.map((trip) => trip.id)).toEqual([VISIBLE])
  })
})
