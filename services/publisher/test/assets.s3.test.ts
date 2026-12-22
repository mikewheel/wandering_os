import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeEach } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { BufferSource, BufferTarget, Conversion, Input, MP4, Mp4OutputFormat, Output } from 'mediabunny'
import { createLogger } from '@wos/shared'
import { assetKeysFor, createS3AssetStore } from '../src/assets.js'
import { MAX_MEDIA_BYTES, MEDIA_PIPELINE_VERSION, boxesOutsideAllowlist } from '../src/media.js'
import { publishedMediaSchema } from '../src/schema.js'

const s3Mock = mockClient(S3Client)
const s3 = new S3Client({})

const body = (buf: Buffer) =>
  ({ transformToByteArray: async () => new Uint8Array(buf) }) as never

describe('S3 asset store (assets bucket → web bucket)', () => {
  beforeEach(() => s3Mock.reset())

  it('re-encodes and writes web + thumb under trips/<tripId>/assets/', async () => {
    const original = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .jpeg()
      .toBuffer()
    s3Mock.on(GetObjectCommand).resolves({ Body: body(original) })
    s3Mock.on(PutObjectCommand).resolves({})

    const store = createS3AssetStore({ s3, assetsBucket: 'assets', webBucket: 'web' })
    const asset = await store.publishPhoto('trips/trip-1', 'ev-1', 'assets/ev-1/attachment.jpg')

    expect(asset).toEqual({ src: 'assets/ev-1.jpg', thumb: 'assets/ev-1.thumb.jpg', w: 1600, h: 1067 })
    const puts = s3Mock.commandCalls(PutObjectCommand).map((c) => c.args[0].input)
    expect(puts.map((p) => p.Key).sort()).toEqual([
      'trips/trip-1/assets/ev-1.jpg',
      'trips/trip-1/assets/ev-1.thumb.jpg',
    ])
    for (const put of puts) {
      expect(put.Bucket).toBe('web')
      expect(put.ContentType).toBe('image/jpeg')
      expect(put.CacheControl).toContain('immutable')
    }
    // dims ride object metadata so skipExisting can answer without re-encoding
    const webPut = puts.find((p) => p.Key === 'trips/trip-1/assets/ev-1.jpg')!
    expect(webPut.Metadata).toEqual({ w: '1600', h: '1067' })
  })

  it('skipExisting reuses an already-published asset without touching the original', async () => {
    s3Mock.on(HeadObjectCommand).resolves({ Metadata: { w: '1600', h: '1200' } })
    const store = createS3AssetStore({
      s3,
      assetsBucket: 'assets',
      webBucket: 'web',
      skipExisting: true,
    })
    const asset = await store.publishPhoto('trips/trip-1', 'ev-2', 'assets/ev-2/attachment.jpg')
    expect(asset).toEqual({ src: 'assets/ev-2.jpg', thumb: 'assets/ev-2.thumb.jpg', w: 1600, h: 1200 })
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })

  it('a missing or corrupt original degrades to a null asset, never a failed publish', async () => {
    s3Mock.on(GetObjectCommand).rejects(new Error('NoSuchKey'))
    const store = createS3AssetStore({ s3, assetsBucket: 'assets', webBucket: 'web' })
    await expect(store.publishPhoto('trips/trip-1', 'ev-3', 'assets/gone.jpg')).resolves.toBeNull()

    s3Mock.reset()
    s3Mock.on(GetObjectCommand).resolves({ Body: body(Buffer.from('not a jpeg')) })
    await expect(store.publishPhoto('trips/trip-1', 'ev-4', 'assets/bad.jpg')).resolves.toBeNull()
  })
})

const fixture = (name: string): Buffer =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name))

/** The start of a recording, up to the end of the frame that holds `seconds`. */
async function cutAt(bytes: Buffer, seconds: number): Promise<Buffer> {
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() })
  const conversion = await Conversion.init({
    input: new Input({ source: new BufferSource(bytes), formats: [MP4] }),
    output,
    trim: { end: seconds },
    copy: { mode: 'forced' },
    showWarnings: false,
  })
  await conversion.execute()
  return Buffer.from(output.target.buffer!)
}

const IMMUTABLE = 'public, max-age=31536000, immutable'

describe('S3 asset store: voice notes and videos', () => {
  beforeEach(() => s3Mock.reset())

  /** The upload in the assets bucket. */
  const original = (bytes: Buffer, size = bytes.length): void => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: size })
    s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).resolves({ Body: body(bytes) })
  }
  /** What the web bucket already holds under the media key. */
  const published = (metadata?: Record<string, string>): void => {
    if (metadata) s3Mock.on(HeadObjectCommand, { Bucket: 'web' }).resolves({ Metadata: metadata })
    else s3Mock.on(HeadObjectCommand, { Bucket: 'web' }).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }))
  }
  const storeWithLog = (skipExisting = false) => {
    const lines: Record<string, unknown>[] = []
    const log = createLogger('publisher', (line) => lines.push(JSON.parse(line) as Record<string, unknown>))
    const store = createS3AssetStore({ s3, assetsBucket: 'assets', webBucket: 'web', skipExisting, log })
    return { store, lines }
  }
  const puts = () => s3Mock.commandCalls(PutObjectCommand).map((call) => call.args[0].input)

  it('lists every file one event can have in the web bucket', () => {
    expect(assetKeysFor('trips/trip-1', 'ev-1')).toEqual([
      'trips/trip-1/assets/ev-1.jpg',
      'trips/trip-1/assets/ev-1.thumb.jpg',
      'trips/trip-1/assets/ev-1.m4a',
      'trips/trip-1/assets/ev-1.mp4',
    ])
  })

  it('publishes a cleaned voice note as assets/<eventId>.m4a with its duration', async () => {
    original(fixture('tone.m4a'))
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const { store } = storeWithLog()

    const files = await store.publishMedia!('trips/trip-1', 'ev-1', 'assets/ev-1/attachment.m4a', 'audio')

    expect(files).toEqual({ media: { kind: 'audio', src: 'assets/ev-1.m4a', durationSec: 3 }, poster: null })
    expect(puts()).toHaveLength(1)
    const [put] = puts()
    expect(put).toMatchObject({
      Bucket: 'web',
      Key: 'trips/trip-1/assets/ev-1.m4a',
      ContentType: 'audio/mp4',
      CacheControl: IMMUTABLE,
      Metadata: { v: MEDIA_PIPELINE_VERSION, d: '3' },
    })
    expect(boxesOutsideAllowlist(put!.Body as Uint8Array)).toEqual([])
  })

  it('gives a voice note shorter than 0.05 s the duration of 0.1 s, the shortest the schema accepts', async () => {
    original(await cutAt(fixture('tone.m4a'), 0.02)) // one frame, about 0.022 s
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const { store } = storeWithLog()

    const files = await store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')

    expect(files!.media).toEqual({ kind: 'audio', src: 'assets/ev-1.m4a', durationSec: 0.1 })
    expect(publishedMediaSchema.safeParse(files!.media).success).toBe(true)
    expect(puts().map((put) => put.Metadata)).toEqual([{ v: MEDIA_PIPELINE_VERSION, d: '0.1' }])
  })

  it('publishes a video with its cover art as the poster, putting the video last', async () => {
    original(fixture('clip-cover.mp4'))
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const { store } = storeWithLog()

    const files = await store.publishMedia!('atlas', 'ev-2', 'assets/ev-2/attachment.mp4', 'video')

    expect(files).toEqual({
      media: { kind: 'video', src: 'assets/ev-2.mp4', durationSec: 3, w: 320, h: 240 },
      poster: { src: 'assets/ev-2.jpg', thumb: 'assets/ev-2.thumb.jpg', w: 320, h: 240 },
    })
    expect(puts().map((put) => [put.Key, put.ContentType])).toEqual([
      ['atlas/assets/ev-2.jpg', 'image/jpeg'],
      ['atlas/assets/ev-2.thumb.jpg', 'image/jpeg'],
      ['atlas/assets/ev-2.mp4', 'video/mp4'],
    ])
    expect(puts().at(-1)!.Metadata).toEqual({
      v: MEDIA_PIPELINE_VERSION,
      d: '3',
      w: '320',
      h: '240',
      pw: '320',
      ph: '240',
    })
  })

  it('answers from the metadata of a file this version published, without reading the original', async () => {
    const { store } = storeWithLog()
    published({ v: MEDIA_PIPELINE_VERSION, d: '10.7' })
    await expect(store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toEqual({
      media: { kind: 'audio', src: 'assets/ev-1.m4a', durationSec: 10.7 },
      poster: null,
    })

    s3Mock.reset()
    published({ v: MEDIA_PIPELINE_VERSION, d: '3', w: '320', h: '240', pw: '320', ph: '240' })
    await expect(store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')).resolves.toEqual({
      media: { kind: 'video', src: 'assets/ev-2.mp4', durationSec: 3, w: 320, h: 240 },
      poster: { src: 'assets/ev-2.jpg', thumb: 'assets/ev-2.thumb.jpg', w: 320, h: 240 },
    })
    expect(s3Mock.commandCalls(HeadObjectCommand)[0]!.args[0].input.Key).toBe('trips/trip-1/assets/ev-2.mp4')
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(puts()).toHaveLength(0)
  })

  it('publishes again a file from another version, or one whose metadata it cannot read', async () => {
    for (const metadata of [{ v: '0', d: '3' }, { v: MEDIA_PIPELINE_VERSION, d: 'x' }]) {
      s3Mock.reset()
      original(fixture('tone.m4a'))
      published(metadata)
      s3Mock.on(PutObjectCommand).resolves({})
      const { store } = storeWithLog(true)
      await expect(store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toMatchObject({
        media: { durationSec: 3 },
      })
      expect(puts().map((put) => put.Metadata)).toEqual([{ v: MEDIA_PIPELINE_VERSION, d: '3' }])
    }
  })

  it('a missing original, a codec it cannot copy and an oversized original publish no file and say why', async () => {
    published()
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }))
    const missing = storeWithLog()
    await expect(missing.store.publishMedia!('trips/trip-1', 'ev-1', 'raw/gone', 'audio')).resolves.toBeNull()
    expect(missing.lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'media publish failed — event publishes without its file',
        pageDir: 'trips/trip-1',
        eventId: 'ev-1',
        s3Key: 'raw/gone',
        kind: 'audio',
        err: 'NotFound: NotFound',
      }),
    ])

    s3Mock.reset()
    published()
    original(fixture('clip-hevc.mov'))
    const hevc = storeWithLog()
    await expect(hevc.store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')).resolves.toBeNull()
    expect(hevc.lines[0]!.err).toBe('MediaRejected: cannot copy the video track (hvc1, cannot_copy)')

    s3Mock.reset()
    published()
    original(fixture('tone.m4a'), MAX_MEDIA_BYTES + 1)
    const large = storeWithLog()
    await expect(large.store.publishMedia!('trips/trip-1', 'ev-3', 'raw', 'audio')).resolves.toBeNull()
    expect(large.lines[0]!.err).toBe(
      `MediaRejected: the original is ${MAX_MEDIA_BYTES + 1} bytes, over the limit of ${MAX_MEDIA_BYTES}`,
    )
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(puts()).toHaveLength(0)
  })

  /** Keys deleted from the web bucket. */
  const deletes = () => s3Mock.commandCalls(DeleteObjectCommand).map((call) => call.args[0].input.Key)
  /** Reads of the media object in the web bucket. */
  const reads = () => s3Mock.commandCalls(HeadObjectCommand, { Bucket: 'web' }).length
  /** An S3 error that a retry would clear, such as a 500 the SDK stopped retrying. */
  const passingFault = () =>
    Object.assign(new Error('We encountered an internal error. Please try again.'), { name: 'InternalError' })
  /** An upload that cannot be read this time. */
  const unreachableOriginal = (): void => {
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: 100 })
    s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).rejects(passingFault())
  }
  const OLD_AUDIO = { v: '0', d: '3' }
  const OLD_VIDEO = { v: '0', d: '3', w: '320', h: '240', pw: '320', ph: '240' }

  it('removes the copy another version published when the cleaner refuses the file or it is too large', async () => {
    published(OLD_AUDIO)
    original(Buffer.from('not a recording'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    const audio = storeWithLog()
    await expect(audio.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-1.m4a'])
    expect(audio.lines).toEqual([
      expect.objectContaining({ level: 'warn', msg: 'media publish failed — event publishes without its file' }),
      expect.objectContaining({
        level: 'warn',
        msg: 'stale media removed',
        pageDir: 'trips/trip-1',
        eventId: 'ev-1',
        removed: ['trips/trip-1/assets/ev-1.m4a'],
      }),
    ])

    // a video takes its poster with it
    s3Mock.reset()
    published(OLD_VIDEO)
    original(fixture('clip-hevc.mov'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('atlas', 'ev-2', 'raw', 'video')).resolves.toBeNull()
    expect(deletes()).toEqual(['atlas/assets/ev-2.mp4', 'atlas/assets/ev-2.jpg', 'atlas/assets/ev-2.thumb.jpg'])

    // an original over the limit is refused before it is downloaded
    s3Mock.reset()
    published(OLD_AUDIO)
    original(fixture('tone.m4a'), MAX_MEDIA_BYTES + 1)
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-3', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-3.m4a'])
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
  })

  it('removes a copy that is still stale when it is read again after a passing S3 error', async () => {
    published(OLD_VIDEO)
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')).resolves.toBeNull()

    expect(reads()).toBe(2)
    expect(deletes()).toEqual([
      'trips/trip-1/assets/ev-2.mp4',
      'trips/trip-1/assets/ev-2.jpg',
      'trips/trip-1/assets/ev-2.thumb.jpg',
    ])
    expect(lines.map((line) => [line.msg, line.err])).toEqual([
      ['media publish failed — event publishes without its file', 'InternalError: We encountered an internal error. Please try again.'],
      ['stale media removed', undefined],
    ])
  })

  it('keeps the copy that another publish of this version stored after this one read the bucket', async () => {
    // This publish finds the old copy; another publisher replaces it before this one fails.
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_AUDIO })
      .resolves({ Metadata: { v: MEDIA_PIPELINE_VERSION, d: '3' } })
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})
    const audio = storeWithLog()
    await expect(audio.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual([])
    expect(audio.lines.map((line) => line.msg)).toEqual(['media publish failed — event publishes without its file'])

    // a video keeps its poster as well
    s3Mock.reset()
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_VIDEO })
      .resolves({ Metadata: { ...OLD_VIDEO, v: MEDIA_PIPELINE_VERSION } })
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('atlas', 'ev-2', 'raw', 'video')).resolves.toBeNull()
    expect(deletes()).toEqual([])
  })

  it('removes nothing when the stale copy is gone by the time it is read again', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_AUDIO })
      .rejects(Object.assign(new Error('NotFound'), { name: 'NotFound' }))
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})

    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(reads()).toBe(2)
    expect(deletes()).toEqual([])
  })

  it('fails the publish when the stale copy cannot be read again', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_AUDIO })
      .rejects(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }))
    original(Buffer.from('not a recording'))
    s3Mock.on(DeleteObjectCommand).resolves({})

    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).rejects.toThrow(
      'Access Denied',
    )
    expect(deletes()).toEqual([])
  })

  it('counts a copy whose first read failed as stale', async () => {
    // the read fails, the copy is made all the same
    s3Mock.on(HeadObjectCommand, { Bucket: 'web' }).rejects(passingFault())
    original(fixture('tone.m4a'))
    s3Mock.on(PutObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toMatchObject({
      media: { kind: 'audio', durationSec: 3 },
    })
    expect(puts().map((put) => put.Key)).toEqual(['trips/trip-1/assets/ev-1.m4a'])

    // the read fails, the copy fails, and a second read finds an old copy
    s3Mock.reset()
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .rejectsOnce(passingFault())
      .resolves({ Metadata: OLD_AUDIO })
    original(Buffer.from('not a recording'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-1.m4a'])
  })

  it('removes nothing that no earlier publish stored, and fails when a stale copy stays', async () => {
    published()
    original(Buffer.from('not a recording'))
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(reads()).toBe(1)
    expect(deletes()).toEqual([])

    s3Mock.reset()
    published({ v: '0', d: '3' })
    original(Buffer.from('not a recording'))
    s3Mock.on(DeleteObjectCommand).rejects(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }))
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).rejects.toThrow(
      'Access Denied',
    )
  })
})
