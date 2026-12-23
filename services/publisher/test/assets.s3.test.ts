import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  type Tag,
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
    const onMade = vi.fn(() => expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2))
    const asset = await store.publishPhoto('trips/trip-1', 'ev-1', 'assets/ev-1/attachment.jpg', onMade)

    expect(onMade).toHaveBeenCalledOnce()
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
    const onMade = vi.fn()
    const asset = await store.publishPhoto('trips/trip-1', 'ev-2', 'assets/ev-2/attachment.jpg', onMade)
    expect(onMade).not.toHaveBeenCalled()
    expect(asset).toEqual({ src: 'assets/ev-2.jpg', thumb: 'assets/ev-2.thumb.jpg', w: 1600, h: 1200 })
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })

  it('a missing or corrupt original degrades to a null asset, never a failed publish', async () => {
    s3Mock.on(GetObjectCommand).rejects(new Error('NoSuchKey'))
    const store = createS3AssetStore({ s3, assetsBucket: 'assets', webBucket: 'web' })
    const onMade = vi.fn()
    await expect(store.publishPhoto('trips/trip-1', 'ev-3', 'assets/gone.jpg', onMade)).resolves.toBeNull()

    s3Mock.reset()
    s3Mock.on(GetObjectCommand).resolves({ Body: body(Buffer.from('not a jpeg')) })
    await expect(store.publishPhoto('trips/trip-1', 'ev-4', 'assets/bad.jpg', onMade)).resolves.toBeNull()
    expect(onMade).not.toHaveBeenCalled()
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

/** A copy of a video whose cover art is `cover`, labeled as a JPEG. */
async function withCoverArt(bytes: Buffer, cover: Buffer): Promise<Buffer> {
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() })
  const conversion = await Conversion.init({
    input: new Input({ source: new BufferSource(bytes), formats: [MP4] }),
    output,
    copy: { mode: 'forced' },
    tags: { images: [{ data: new Uint8Array(cover), mimeType: 'image/jpeg', kind: 'coverFront' }] },
    showWarnings: false,
  })
  await conversion.execute()
  return Buffer.from(output.target.buffer!)
}

const IMMUTABLE = 'public, max-age=31536000, immutable'

describe('S3 asset store: voice notes and videos', () => {
  beforeEach(() => s3Mock.reset())

  /**
   * The upload in the assets bucket, and the tags of each upload by key,
   * which it returns. A tag write replaces the whole set, as in S3.
   */
  const original = (bytes: Buffer, size = bytes.length, tags = new Map<string, Tag[]>()): Map<string, Tag[]> => {
    s3Mock
      .on(GetObjectTaggingCommand, { Bucket: 'assets' })
      .callsFake((input: { Key: string }) => ({ TagSet: tags.get(input.Key) ?? [] }))
    s3Mock
      .on(PutObjectTaggingCommand, { Bucket: 'assets' })
      .callsFake((input: { Key: string; Tagging: { TagSet: Tag[] } }) => {
        tags.set(input.Key, input.Tagging.TagSet)
        return {}
      })
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: size })
    s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).resolves({ Body: body(bytes) })
    return tags
  }
  /** The tag that records a refusal by this pipeline version. */
  const REFUSED = { Key: 'wos-media-refused', Value: MEDIA_PIPELINE_VERSION }
  /** What a read of any key in the web bucket finds: `metadata` with the ETag `"published"`, or no object. */
  const published = (metadata?: Record<string, string>): void => {
    if (metadata) s3Mock.on(HeadObjectCommand, { Bucket: 'web' }).resolves({ Metadata: metadata, ETag: '"published"' })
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
    // the poster carries the pipeline version, so a stale copy's removal can tell it apart
    expect(puts().slice(0, 2).map((put) => put.Metadata)).toEqual([
      { v: MEDIA_PIPELINE_VERSION, w: '320', h: '240' },
      { v: MEDIA_PIPELINE_VERSION, w: '320', h: '240' },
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

  it('publishes a video without cover art with no poster, and reuses it from its metadata', async () => {
    original(fixture('clip-h264.mov'))
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const { store, lines } = storeWithLog()

    const files = await store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')

    expect(files).toEqual({
      media: { kind: 'video', src: 'assets/ev-2.mp4', durationSec: 3, w: 320, h: 240 },
      poster: null,
    })
    expect(puts().map((put) => [put.Key, put.ContentType, put.Metadata])).toEqual([
      ['trips/trip-1/assets/ev-2.mp4', 'video/mp4', { v: MEDIA_PIPELINE_VERSION, d: '3', w: '320', h: '240' }],
    ])
    expect(lines).toEqual([])

    // the next publish answers from that metadata, without reading the original
    const stored = puts()[0]!.Metadata
    s3Mock.reset()
    published(stored)
    await expect(store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')).resolves.toEqual(files)
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(puts()).toHaveLength(0)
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
    // the video, then the two JPEGs of the poster it names
    expect(s3Mock.commandCalls(HeadObjectCommand).map((call) => call.args[0].input.Key)).toEqual([
      'trips/trip-1/assets/ev-2.mp4',
      'trips/trip-1/assets/ev-2.jpg',
      'trips/trip-1/assets/ev-2.thumb.jpg',
    ])
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(puts()).toHaveLength(0)
  })

  it('tells of a file it made once it is stored, and of none that it found, refused or could not store', async () => {
    const onMade = vi.fn(() => expect(puts()).toHaveLength(3)) // the two JPEGs of the poster, then the video
    const publish = (kind: 'audio' | 'video') => {
      published(kind === 'audio' ? { v: '0', d: '3' } : undefined)
      return storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', kind, onMade)
    }
    original(fixture('clip-cover.mp4'))
    s3Mock.on(PutObjectCommand).resolves({})
    await publish('video')
    expect(onMade).toHaveBeenCalledOnce()
    onMade.mockClear()

    original(fixture('clip-hevc.mov'))
    await expect(publish('video')).resolves.toBeNull()

    original(fixture('tone.m4a'))
    s3Mock.on(PutObjectCommand).rejects(new Error('SlowDown'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(publish('audio')).resolves.toBeNull()

    s3Mock.reset()
    published({ v: MEDIA_PIPELINE_VERSION, d: '3' })
    await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'audio', onMade)).resolves.not.toBeNull()
    expect(onMade).not.toHaveBeenCalled()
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
    // the first request for the original reads its tags, and S3 answers NoSuchKey for a missing key
    s3Mock
      .on(GetObjectTaggingCommand, { Bucket: 'assets' })
      .rejects(Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' }))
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
        err: 'NoSuchKey: The specified key does not exist.',
      }),
    ])
    expect(s3Mock.commandCalls(HeadObjectCommand, { Bucket: 'assets' })).toHaveLength(0)
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0)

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
    s3Mock.on(GetObjectTaggingCommand, { Bucket: 'assets' }).resolves({ TagSet: [] })
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: 100 })
    s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).rejects(passingFault())
  }
  const OLD_AUDIO = { v: '0', d: '3' }
  const OLD_VIDEO = { v: '0', d: '3', w: '320', h: '240', pw: '320', ph: '240' }
  /** A video and its poster as another version stored them, under `trips/t/assets/`. */
  const oldVideoSet = (): Map<string, Record<string, string>> =>
    new Map<string, Record<string, string>>([
      ['trips/t/assets/ev.mp4', OLD_VIDEO],
      ['trips/t/assets/ev.jpg', { v: '0', w: '320', h: '240' }],
      ['trips/t/assets/ev.thumb.jpg', { v: '0', w: '320', h: '240' }],
    ])
  /** The errors S3 answers a conditional DELETE with: the object changed, it is being written, or it is gone. */
  const preconditionFailed = () =>
    Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
      name: 'PreconditionFailed',
      $metadata: { httpStatusCode: 412 },
    })
  const conditionalConflict = () =>
    Object.assign(new Error('A conflicting conditional operation is currently in progress against this resource.'), {
      name: 'ConditionalRequestConflict',
      $metadata: { httpStatusCode: 409 },
    })
  const noSuchKey = () =>
    Object.assign(new Error('The specified key does not exist.'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    })
  /** The name the SDK gives a 404 that has no body. */
  const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
  /**
   * The ETag S3 gives an object stored by one PUT with SSE-S3, as the blog
   * bucket is: the MD5 of its bytes. Its metadata plays no part.
   */
  const etagOf = (bytes: Uint8Array): string => `"${createHash('md5').update(bytes).digest('hex')}"`
  /** Bytes that another version stored under `key`, which this version does not write. */
  const oldBytes = (key: string): Buffer => Buffer.from(`another version's copy of ${key}`)
  /** Bytes that this version stores, which differ from `oldBytes`. */
  const NEW_BYTES = Buffer.from("this version's copy")
  /**
   * The web bucket in memory, from key to metadata, so that two stores can
   * take turns. `bodies` holds the bytes of each object, and an object seeded
   * without them holds `oldBytes`. A DELETE must send an ETag as `IfMatch`,
   * which S3 checks against `etagOf` the object's bytes: 412 for another
   * ETag, 404 for an object that is gone. A PUT of a video waits for
   * `upload`, and `onPut` sees every key once it is stored. `beforeDelete`
   * runs as a DELETE arrives, before the check, with `store`. A DELETE
   * throws what `deleteFault` returns. Returns `store`, which puts an object
   * as another publisher would.
   */
  type Store = (key: string, metadata: Record<string, string>, bytes: Uint8Array) => void
  const memoryWebBucket = (
    objects: Map<string, Record<string, string>>,
    {
      bodies = new Map<string, Uint8Array>(),
      upload = Promise.resolve(),
      onPut = () => {},
      beforeDelete = () => {},
      deleteFault = () => undefined,
    }: {
      bodies?: Map<string, Uint8Array>
      upload?: Promise<void>
      onPut?: (key: string) => void
      beforeDelete?: (key: string, store: Store) => void
      deleteFault?: (key: string) => Error | undefined
    } = {},
  ): Store => {
    for (const key of objects.keys()) if (!bodies.has(key)) bodies.set(key, oldBytes(key))
    const store: Store = (key, metadata, bytes) => {
      objects.set(key, metadata)
      bodies.set(key, bytes)
    }
    s3Mock.on(HeadObjectCommand, { Bucket: 'web' }).callsFake((input: { Key: string }) => {
      const metadata = objects.get(input.Key)
      if (!metadata) throw Object.assign(new Error('NotFound'), { name: 'NotFound' })
      return { Metadata: metadata, ETag: etagOf(bodies.get(input.Key)!) }
    })
    s3Mock
      .on(PutObjectCommand, { Bucket: 'web' })
      .callsFake(async (input: { Key: string; Body: Uint8Array; Metadata?: Record<string, string> }) => {
        if (input.Key.endsWith('.mp4')) await upload
        store(input.Key, input.Metadata ?? {}, input.Body)
        onPut(input.Key)
        return {}
      })
    s3Mock.on(DeleteObjectCommand, { Bucket: 'web' }).callsFake((input: { Key: string; IfMatch?: string }) => {
      if (input.IfMatch === undefined) throw new Error(`a delete of ${input.Key} without If-Match`)
      beforeDelete(input.Key, store)
      const fault = deleteFault(input.Key)
      if (fault) throw fault
      if (!objects.has(input.Key)) throw noSuchKey()
      if (etagOf(bodies.get(input.Key)!) !== input.IfMatch) throw preconditionFailed()
      objects.delete(input.Key)
      bodies.delete(input.Key)
      return {}
    })
    return store
  }
  /** Each DELETE sent, as its key and the ETag it was conditional on. */
  const conditionalDeletes = () =>
    s3Mock.commandCalls(DeleteObjectCommand).map((call) => [call.args[0].input.Key, call.args[0].input.IfMatch])

  it('removes the copy another version published when the cleaner refuses the file or it is too large', async () => {
    published(OLD_AUDIO)
    original(Buffer.from('not a recording'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    const audio = storeWithLog()
    await expect(audio.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-1.m4a'])
    expect(audio.lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'stale media removed',
        pageDir: 'trips/trip-1',
        eventId: 'ev-1',
        removed: ['trips/trip-1/assets/ev-1.m4a'],
      }),
      expect.objectContaining({ level: 'warn', msg: 'media publish failed — event publishes without its file' }),
    ])

    // a video takes its poster with it, the video last
    s3Mock.reset()
    published(OLD_VIDEO)
    original(fixture('clip-hevc.mov'))
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('atlas', 'ev-2', 'raw', 'video')).resolves.toBeNull()
    expect(deletes()).toEqual(['atlas/assets/ev-2.jpg', 'atlas/assets/ev-2.thumb.jpg', 'atlas/assets/ev-2.mp4'])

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
    const web = oldVideoSet()
    memoryWebBucket(web)
    unreachableOriginal()
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'video')).resolves.toBeNull()

    // the video is read once to find it stale, and again just before the delete
    expect(s3Mock.commandCalls(HeadObjectCommand, { Bucket: 'web', Key: 'trips/t/assets/ev.mp4' })).toHaveLength(2)
    expect(deletes()).toEqual(['trips/t/assets/ev.jpg', 'trips/t/assets/ev.thumb.jpg', 'trips/t/assets/ev.mp4'])
    expect(web.size).toBe(0)
    expect(lines.map((line) => [line.msg, line.err])).toEqual([
      ['stale media removed', undefined],
      ['media publish failed — event publishes without its file', 'InternalError: We encountered an internal error. Please try again.'],
    ])
  })

  it('keeps and publishes the copy that another publish of this version stored after this one read the bucket', async () => {
    // This publish finds the old copy; another publisher replaces it before this one fails.
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_AUDIO })
      .resolves({ Metadata: { v: MEDIA_PIPELINE_VERSION, d: '3' } })
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})
    const audio = storeWithLog()
    await expect(audio.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toEqual({
      media: { kind: 'audio', src: 'assets/ev-1.m4a', durationSec: 3 },
      poster: null,
    })
    expect(deletes()).toEqual([])
    expect(audio.lines.map((line) => [line.msg, line.err])).toEqual([
      [
        'media publish failed — event publishes the copy another publish stored',
        'InternalError: We encountered an internal error. Please try again.',
      ],
    ])

    // a video keeps its poster as well
    s3Mock.reset()
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_VIDEO })
      .resolves({ Metadata: { ...OLD_VIDEO, v: MEDIA_PIPELINE_VERSION } })
    unreachableOriginal()
    s3Mock.on(DeleteObjectCommand).resolves({})
    await expect(storeWithLog().store.publishMedia!('atlas', 'ev-2', 'raw', 'video')).resolves.toEqual({
      media: { kind: 'video', src: 'assets/ev-2.mp4', durationSec: 3, w: 320, h: 240 },
      poster: { src: 'assets/ev-2.jpg', thumb: 'assets/ev-2.thumb.jpg', w: 320, h: 240 },
    })
    expect(deletes()).toEqual([])
  })

  it('keeps the poster that another publish of this version put while its video was still uploading', async () => {
    const web = oldVideoSet()
    let finishUpload = (): void => {}
    let posterStored = (): void => {}
    const posterPut = new Promise<void>((resolve) => (posterStored = resolve))
    memoryWebBucket(web, {
      upload: new Promise((resolve) => (finishUpload = resolve)),
      onPut: (key) => key.endsWith('.thumb.jpg') && posterStored(),
    })
    s3Mock.on(GetObjectTaggingCommand, { Bucket: 'assets' }).resolves({ TagSet: [] })
    s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: 100 })
    s3Mock.on(GetObjectCommand, { Bucket: 'assets', Key: 'raw' }).resolves({ Body: body(fixture('clip-cover.mp4')) })
    // this publish cannot read the original, and fails once the other one has put its poster
    s3Mock.on(GetObjectCommand, { Bucket: 'assets', Key: 'raw-unreachable' }).callsFake(async () => {
      await posterPut
      throw passingFault()
    })

    const other = storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video')
    await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw-unreachable', 'video')).resolves.toBeNull()
    finishUpload()
    const files = await other

    // the other publish's set is whole, so the poster its video names exists
    expect(files!.poster).toEqual({ src: 'assets/ev.jpg', thumb: 'assets/ev.thumb.jpg', w: 320, h: 240 })
    expect([...web.keys()].sort()).toEqual([
      'trips/t/assets/ev.jpg',
      'trips/t/assets/ev.mp4',
      'trips/t/assets/ev.thumb.jpg',
    ])
    for (const metadata of web.values()) expect(metadata.v).toBe(MEDIA_PIPELINE_VERSION)
  })

  it('deletes a stale poster before its video, so the next publish finishes a removal cut short', async () => {
    const web = oldVideoSet()
    let throttled = true
    const slowDown = Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown' })
    memoryWebBucket(web, { deleteFault: (key) => (throttled && key.endsWith('/ev.jpg') ? slowDown : undefined) })
    original(fixture('clip-hevc.mov'))

    await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video')).rejects.toThrow(
      'Please reduce your request rate.',
    )
    // the stale video stays, so the copy still reads as stale
    expect(web.get('trips/t/assets/ev.mp4')).toEqual(OLD_VIDEO)

    throttled = false
    await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video')).resolves.toBeNull()
    expect([...web.keys()]).toEqual([])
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

  it('publishes a video whose cover art cannot be decoded without a poster, and says why', async () => {
    // a JPEG header followed by bytes no decoder reads
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)])
    original(await withCoverArt(fixture('clip-cover.mp4'), broken))
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video')).resolves.toEqual({
      media: { kind: 'video', src: 'assets/ev-2.mp4', durationSec: 3, w: 320, h: 240 },
      poster: null,
    })
    expect(puts().map((put) => [put.Key, put.Metadata])).toEqual([
      ['trips/trip-1/assets/ev-2.mp4', { v: MEDIA_PIPELINE_VERSION, d: '3', w: '320', h: '240' }],
    ])
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'video poster failed — video publishes without a poster',
        pageDir: 'trips/trip-1',
        eventId: 'ev-2',
        s3Key: 'raw',
        err: expect.stringContaining('corrupt header'),
      }),
    ])
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0)
  })

  it('removes the poster another version stored when the new copy has none', async () => {
    const web = oldVideoSet()
    memoryWebBucket(web)
    original(fixture('clip-h264.mov'))
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'video')).resolves.toMatchObject({ poster: null })
    expect([...web.entries()]).toEqual([
      ['trips/t/assets/ev.mp4', { v: MEDIA_PIPELINE_VERSION, d: '3', w: '320', h: '240' }],
    ])
    expect(lines).toEqual([
      expect.objectContaining({
        msg: 'stale media removed',
        removed: ['trips/t/assets/ev.jpg', 'trips/t/assets/ev.thumb.jpg'],
      }),
    ])
  })

  const CURRENT_AUDIO = { v: MEDIA_PIPELINE_VERSION, d: '3' }
  const CURRENT_POSTER = { v: MEDIA_PIPELINE_VERSION, w: '320', h: '240' }
  const CURRENT_VIDEO = { ...OLD_VIDEO, v: MEDIA_PIPELINE_VERSION }
  /** What an event publishes from `CURRENT_VIDEO` under `trips/t/assets/ev.mp4` when its poster is incomplete. */
  const VIDEO_WITHOUT_POSTER = {
    media: { kind: 'video', src: 'assets/ev.mp4', durationSec: 3, w: 320, h: 240 },
    poster: null,
  }

  it('deletes a stale copy that is unchanged since its read, on the ETag of that read', async () => {
    const web = new Map([['trips/t/assets/ev.m4a', OLD_AUDIO]])
    memoryWebBucket(web)
    original(Buffer.from('not a recording'))
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'audio')).resolves.toBeNull()
    expect(conditionalDeletes()).toEqual([['trips/t/assets/ev.m4a', etagOf(oldBytes('trips/t/assets/ev.m4a'))]])
    expect(web.size).toBe(0)
    expect(lines.map((line) => [line.msg, line.removed])).toEqual([
      ['stale media removed', ['trips/t/assets/ev.m4a']],
      ['media publish failed — event publishes without its file', undefined],
    ])
  })

  it('keeps a stale copy that another publish of this version replaced with other bytes before the delete, and publishes the new copy', async () => {
    const web = new Map([['trips/t/assets/ev.m4a', OLD_AUDIO]])
    memoryWebBucket(web, { beforeDelete: (key, store) => store(key, CURRENT_AUDIO, NEW_BYTES) })
    unreachableOriginal()
    const audio = storeWithLog()

    await expect(audio.store.publishMedia!('trips/t', 'ev', 'raw', 'audio')).resolves.toEqual({
      media: { kind: 'audio', src: 'assets/ev.m4a', durationSec: 3 },
      poster: null,
    })
    expect(web.get('trips/t/assets/ev.m4a')).toEqual(CURRENT_AUDIO)
    // read to find it stale, again before the delete, and once more after the 412
    expect(reads()).toBe(3)
    expect(audio.lines.map((line) => line.msg)).toEqual([
      'media publish failed — event publishes the copy another publish stored',
    ])

    // the other publish stores a whole video set after this one deleted the old poster
    s3Mock.reset()
    const set = oldVideoSet()
    memoryWebBucket(set, {
      beforeDelete: (key, store) => {
        if (!key.endsWith('.mp4')) return
        store('trips/t/assets/ev.jpg', CURRENT_POSTER, NEW_BYTES)
        store('trips/t/assets/ev.thumb.jpg', CURRENT_POSTER, NEW_BYTES)
        store(key, { ...OLD_VIDEO, v: MEDIA_PIPELINE_VERSION }, NEW_BYTES)
      },
    })
    unreachableOriginal()
    const video = storeWithLog()

    await expect(video.store.publishMedia!('trips/t', 'ev', 'raw', 'video')).resolves.toEqual({
      media: { kind: 'video', src: 'assets/ev.mp4', durationSec: 3, w: 320, h: 240 },
      poster: { src: 'assets/ev.jpg', thumb: 'assets/ev.thumb.jpg', w: 320, h: 240 },
    })
    expect([...set.keys()].sort()).toEqual([
      'trips/t/assets/ev.jpg',
      'trips/t/assets/ev.mp4',
      'trips/t/assets/ev.thumb.jpg',
    ])
    for (const metadata of set.values()) expect(metadata.v).toBe(MEDIA_PIPELINE_VERSION)
    expect(video.lines.map((line) => [line.msg, line.removed])).toEqual([
      ['stale media removed', ['trips/t/assets/ev.jpg', 'trips/t/assets/ev.thumb.jpg']],
      ['media publish failed — event publishes the copy another publish stored', undefined],
    ])
  })

  it('keeps a stale file whose delete meets a write of the same key, and publishes the copy that write stored', async () => {
    const web = new Map([['trips/t/assets/ev.m4a', OLD_AUDIO]])
    memoryWebBucket(web, {
      beforeDelete: (key, store) => store(key, CURRENT_AUDIO, NEW_BYTES),
      deleteFault: () => conditionalConflict(),
    })
    unreachableOriginal()
    const audio = storeWithLog()

    await expect(audio.store.publishMedia!('trips/t', 'ev', 'raw', 'audio')).resolves.toEqual({
      media: { kind: 'audio', src: 'assets/ev.m4a', durationSec: 3 },
      poster: null,
    })
    expect(web.get('trips/t/assets/ev.m4a')).toEqual(CURRENT_AUDIO)
    expect(audio.lines.map((line) => line.msg)).toEqual([
      'media publish failed — event publishes the copy another publish stored',
    ])

    // a poster JPEG that another publish is writing stays, and the removal goes on
    s3Mock.reset()
    const set = oldVideoSet()
    memoryWebBucket(set, {
      beforeDelete: (key, store) => key.endsWith('/ev.jpg') && store(key, CURRENT_POSTER, NEW_BYTES),
      deleteFault: (key) => (key.endsWith('/ev.jpg') ? conditionalConflict() : undefined),
    })
    unreachableOriginal()
    const video = storeWithLog()

    await expect(video.store.publishMedia!('trips/t', 'ev', 'raw', 'video')).resolves.toBeNull()
    expect([...set.entries()]).toEqual([['trips/t/assets/ev.jpg', CURRENT_POSTER]])
    expect(video.lines.map((line) => [line.msg, line.removed])).toEqual([
      ['stale media removed', ['trips/t/assets/ev.thumb.jpg', 'trips/t/assets/ev.mp4']],
      ['media publish failed — event publishes without its file', undefined],
    ])
  })

  it('reports nothing removed when another publish deleted the stale copy first', async () => {
    for (const gone of [noSuchKey, notFound]) {
      s3Mock.reset()
      const web = new Map([['trips/t/assets/ev.m4a', OLD_AUDIO]])
      memoryWebBucket(web, { beforeDelete: (key) => web.delete(key), deleteFault: gone })
      unreachableOriginal()
      const { store, lines } = storeWithLog()

      await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'audio'), gone.name).resolves.toBeNull()
      expect(lines.map((line) => line.msg), gone.name).toEqual([
        'media publish failed — event publishes without its file',
      ])
    }
  })

  it('reuses a video from its metadata only while both poster JPEGs of this version are in the bucket', async () => {
    for (const [poster, jpegs] of [
      ['a missing thumb', [['trips/t/assets/ev.jpg', CURRENT_POSTER]]],
      [
        'a JPEG from another version',
        [
          ['trips/t/assets/ev.jpg', { ...CURRENT_POSTER, v: '0' }],
          ['trips/t/assets/ev.thumb.jpg', CURRENT_POSTER],
        ],
      ],
    ] as const) {
      s3Mock.reset()
      const web = new Map<string, Record<string, string>>([['trips/t/assets/ev.mp4', CURRENT_VIDEO], ...jpegs])
      memoryWebBucket(web)
      original(fixture('clip-cover.mp4'))

      await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video'), poster).resolves.toMatchObject({
        poster: { src: 'assets/ev.jpg', thumb: 'assets/ev.thumb.jpg', w: 320, h: 240 },
      })
      // the original is cleaned again, and the whole set stored
      expect(s3Mock.commandCalls(GetObjectCommand), poster).toHaveLength(1)
      expect(puts().map((put) => put.Key), poster).toEqual([
        'trips/t/assets/ev.jpg',
        'trips/t/assets/ev.thumb.jpg',
        'trips/t/assets/ev.mp4',
      ])
      for (const metadata of web.values()) expect(metadata.v, poster).toBe(MEDIA_PIPELINE_VERSION)
    }
  })

  it('keeps a video of this version whose poster is incomplete when no copy is made, and publishes it without a poster', async () => {
    const mp4 = 'trips/t/assets/ev.mp4'
    const jpg = 'trips/t/assets/ev.jpg'
    const thumb = 'trips/t/assets/ev.thumb.jpg'
    const copyStored = 'media publish failed — event publishes the copy another publish stored'
    const refusedOriginal = (): void => void original(fixture('clip-hevc.mov'), undefined, new Map([['raw', [REFUSED]]]))
    // the removal deletes only a JPEG of another version, and the video stays
    const cases: [string, [string, Record<string, string>][], () => void, string[], string[]][] = [
      ['a missing JPEG', [[thumb, CURRENT_POSTER]], unreachableOriginal, [], [copyStored]],
      [
        'a JPEG from another version',
        [[jpg, { ...CURRENT_POSTER, v: '0' }], [thumb, CURRENT_POSTER]],
        unreachableOriginal,
        [jpg],
        ['stale media removed', copyStored],
      ],
      ['a file refused earlier', [[thumb, CURRENT_POSTER]], refusedOriginal, [], []],
    ]
    for (const [poster, jpegs, seedOriginal, removed, messages] of cases) {
      s3Mock.reset()
      const web = new Map<string, Record<string, string>>([[mp4, CURRENT_VIDEO], ...jpegs])
      memoryWebBucket(web)
      seedOriginal()
      const { store, lines } = storeWithLog()

      await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'video'), poster).resolves.toEqual(VIDEO_WITHOUT_POSTER)
      expect(deletes(), poster).toEqual(removed)
      expect([...web.keys()].sort(), poster).toEqual([mp4, thumb])
      expect(lines.map((line) => line.msg), poster).toEqual(messages)
    }
  })

  it('stores the set again after a removal deleted the poster that another publish put with the same bytes', async () => {
    const jpg = 'trips/t/assets/ev.jpg'
    const thumb = 'trips/t/assets/ev.thumb.jpg'
    const mp4 = 'trips/t/assets/ev.mp4'
    // The other publish puts its poster between this one's read of the old
    // poster and its delete, and its video either after this publish or
    // before this one reads the video again. A video of this version that
    // the read finds stays, and the event publishes it without a poster.
    for (const [when, atTheDelete, afterwards, removed, files] of [
      ['its video after this publish', [jpg, thumb], [mp4], [jpg, mp4], null],
      ['its video before this publish reads it again', [jpg, thumb, mp4], [], [jpg], VIDEO_WITHOUT_POSTER],
    ] as const) {
      s3Mock.reset()
      const web = new Map<string, Record<string, string>>()
      const bodies = new Map<string, Uint8Array>()
      let race = (_key: string): void => {}
      const store = memoryWebBucket(web, { bodies, beforeDelete: (key) => race(key) })
      s3Mock.on(GetObjectTaggingCommand, { Bucket: 'assets' }).resolves({ TagSet: [] })
      s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: 100 })
      s3Mock.on(GetObjectCommand, { Bucket: 'assets', Key: 'raw' }).resolves({ Body: body(fixture('clip-cover.mp4')) })
      s3Mock.on(GetObjectCommand, { Bucket: 'assets', Key: 'raw-unreachable' }).rejects(passingFault())

      // the set this version stores, then the same bytes marked as another version's
      await storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video')
      const current = new Map([...web].map(([key, metadata]) => [key, { metadata, bytes: bodies.get(key)! }] as const))
      const storeCurrent = (key: string): void => store(key, current.get(key)!.metadata, current.get(key)!.bytes)
      for (const [key, metadata] of web) web.set(key, { ...metadata, v: '0' })

      race = (key) => key === jpg && atTheDelete.forEach(storeCurrent)
      const removal = storeWithLog()
      await expect(removal.store.publishMedia!('trips/t', 'ev', 'raw-unreachable', 'video'), when).resolves.toEqual(files)
      // S3 compares bytes, so the delete of the old poster took the poster of this version
      expect(removal.lines[0], when).toMatchObject({ msg: 'stale media removed', removed })
      afterwards.forEach(storeCurrent)

      // the next publish finds the poster missing and cleans the original again
      s3Mock.resetHistory()
      await expect(storeWithLog().store.publishMedia!('trips/t', 'ev', 'raw', 'video'), when).resolves.toMatchObject({
        poster: { src: 'assets/ev.jpg', thumb: 'assets/ev.thumb.jpg', w: 320, h: 240 },
      })
      expect(s3Mock.commandCalls(GetObjectCommand), when).toHaveLength(1)
      expect([...web.keys()].sort(), when).toEqual([jpg, mp4, thumb])
      for (const metadata of web.values()) expect(metadata.v, when).toBe(MEDIA_PIPELINE_VERSION)
    }
  })

  /** Each request this store sent, in order, as `<operation> <bucket>`. */
  const requests = (): string[] =>
    s3Mock.calls().map((call) => {
      const command = call.args[0] as unknown as { constructor: { name: string }; input: { Bucket: string } }
      return `${command.constructor.name.replace(/Command$/, '')} ${command.input.Bucket}`
    })

  it("records a refusal in the original's tags, and a later publish leaves the original unread and logs below warning level", async () => {
    const tooLarge = `the original is ${MAX_MEDIA_BYTES + 1} bytes, over the limit of ${MAX_MEDIA_BYTES}`
    for (const [name, size, kind, reason, reads] of [
      [
        'clip-hevc.mov',
        undefined,
        'video',
        'cannot copy the video track (hvc1, cannot_copy)',
        ['HeadObject assets', 'GetObject assets'],
      ],
      ['tone.m4a', MAX_MEDIA_BYTES + 1, 'audio', tooLarge, ['HeadObject assets']],
    ] as const) {
      s3Mock.reset()
      published()
      const tags = original(fixture(name), size)
      const first = storeWithLog()
      await expect(first.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', kind)).resolves.toBeNull()
      // the tags are read before the original, and the refusal is added to them
      expect(requests()).toEqual(['HeadObject web', 'GetObjectTagging assets', ...reads, 'PutObjectTagging assets'])
      expect(tags.get('raw')).toEqual([REFUSED])
      expect(first.lines.map((line) => [line.level, line.msg, line.err])).toEqual([
        ['warn', 'media publish failed — event publishes without its file', `MediaRejected: ${reason}`],
      ])

      s3Mock.resetHistory()
      const later = storeWithLog()
      await expect(later.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', kind)).resolves.toBeNull()
      expect(requests()).toEqual(['HeadObject web', 'GetObjectTagging assets'])
      expect(later.lines).toEqual([
        {
          level: 'info',
          component: 'publisher',
          msg: 'media refused earlier — event publishes without its file',
          time: expect.any(String),
          pageDir: 'trips/trip-1',
          eventId: 'ev-1',
          s3Key: 'raw',
          kind,
        },
      ])
    }
  })

  it("keeps the original's other tags, and cleans again a file that another pipeline version refused", async () => {
    const PROJECT = { Key: 'project', Value: 'wandering-os' }
    const OLD_REFUSAL = { Key: 'wos-media-refused', Value: '0' }
    published()
    const tags = original(Buffer.from('not a recording'), undefined, new Map([['raw', [PROJECT, OLD_REFUSAL]]]))
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(1)
    expect(tags.get('raw')).toEqual([PROJECT, REFUSED])

    // a file that this version accepts is published, and its tags stay as they were
    s3Mock.reset()
    published()
    s3Mock.on(PutObjectCommand).resolves({})
    const accepted = original(fixture('tone.m4a'), undefined, new Map([['raw', [OLD_REFUSAL]]]))
    await expect(storeWithLog().store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toMatchObject({
      media: { kind: 'audio', durationSec: 3 },
    })
    expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(0)
    expect(accepted.get('raw')).toEqual([OLD_REFUSAL])
  })

  it('records nothing for a failure that is not a refusal', async () => {
    const failures: [string, () => void][] = [
      ['an S3 error on the download', () => s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).rejects(passingFault())],
      [
        'a connection that drops during the download',
        () =>
          s3Mock.on(GetObjectCommand, { Bucket: 'assets' }).resolves({
            Body: {
              transformToByteArray: async () => {
                throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
              },
            } as never,
          }),
      ],
      [
        'a copy that holds a box outside the allowlist',
        () => {
          const init = Conversion.init
          vi.spyOn(Conversion, 'init').mockImplementation((options) =>
            init.call(Conversion, { ...options, tags: (tags) => tags }),
          )
        },
      ],
    ]
    for (const [failure, inject] of failures) {
      s3Mock.reset()
      published()
      const tags = original(fixture('clip-h264.mov'))
      inject()
      try {
        const { store, lines } = storeWithLog()
        await expect(store.publishMedia!('trips/trip-1', 'ev-2', 'raw', 'video'), failure).resolves.toBeNull()
        expect(lines.map((line) => line.msg), failure).toEqual(['media publish failed — event publishes without its file'])
        expect(s3Mock.commandCalls(PutObjectTaggingCommand), failure).toHaveLength(0)
        expect(tags.size, failure).toBe(0)
      } finally {
        vi.restoreAllMocks()
      }
    }
  })

  it('leaves the original unread when its tags cannot be read', async () => {
    published()
    original(fixture('tone.m4a'))
    s3Mock.on(GetObjectTaggingCommand, { Bucket: 'assets' }).rejects(passingFault())
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(requests()).toEqual(['HeadObject web', 'GetObjectTagging assets'])
    expect(lines.map((line) => [line.msg, line.err])).toEqual([
      [
        'media publish failed — event publishes without its file',
        'InternalError: We encountered an internal error. Please try again.',
      ],
    ])
  })

  it('a failed tag write says that the next publish reads the file again, and the publish goes on as before', async () => {
    published(OLD_AUDIO)
    original(Buffer.from('not a recording'))
    s3Mock
      .on(PutObjectTaggingCommand, { Bucket: 'assets' })
      .rejects(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }))
    s3Mock.on(DeleteObjectCommand).resolves({})
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    // the copy another version stored is removed all the same
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-1.m4a'])
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'media refusal not recorded — the next publish reads the file again',
        pageDir: 'trips/trip-1',
        eventId: 'ev-1',
        s3Key: 'raw',
        kind: 'audio',
        err: 'AccessDenied: Access Denied',
      }),
      expect.objectContaining({ level: 'warn', msg: 'stale media removed' }),
      expect.objectContaining({
        level: 'warn',
        msg: 'media publish failed — event publishes without its file',
        err: expect.stringMatching(/^MediaRejected: unreadable file: /),
      }),
    ])
  })

  it('removes the copy another version stored for a file refused earlier, and publishes a copy of this version', async () => {
    published(OLD_AUDIO)
    original(fixture('tone.m4a'), undefined, new Map([['raw', [REFUSED]]]))
    s3Mock.on(DeleteObjectCommand).resolves({})
    const refused = storeWithLog()
    await expect(refused.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toBeNull()
    expect(deletes()).toEqual(['trips/trip-1/assets/ev-1.m4a'])
    expect(s3Mock.commandCalls(HeadObjectCommand, { Bucket: 'assets' })).toHaveLength(0)
    expect(refused.lines.map((line) => [line.level, line.msg])).toEqual([
      ['warn', 'stale media removed'],
      ['info', 'media refused earlier — event publishes without its file'],
    ])

    // another publish stored a copy of this version since the first read, which the event publishes
    s3Mock.reset()
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'web' })
      .resolvesOnce({ Metadata: OLD_AUDIO })
      .resolves({ Metadata: { v: MEDIA_PIPELINE_VERSION, d: '3' } })
    original(fixture('tone.m4a'), undefined, new Map([['raw', [REFUSED]]]))
    const stored = storeWithLog()
    await expect(stored.store.publishMedia!('trips/trip-1', 'ev-1', 'raw', 'audio')).resolves.toEqual({
      media: { kind: 'audio', src: 'assets/ev-1.m4a', durationSec: 3 },
      poster: null,
    })
    expect(deletes()).toEqual([])
    expect(stored.lines).toEqual([])
  })

  it('fails the publish, naming the event, when the copy another version stored for a file refused earlier cannot be removed', async () => {
    const web = oldVideoSet()
    const slowDown = Object.assign(new Error('Please reduce your request rate.'), { name: 'SlowDown' })
    memoryWebBucket(web, { deleteFault: (key) => (key.endsWith('/ev.jpg') ? slowDown : undefined) })
    original(fixture('clip-hevc.mov'), undefined, new Map([['raw', [REFUSED]]]))
    const { store, lines } = storeWithLog()

    await expect(store.publishMedia!('trips/t', 'ev', 'raw', 'video')).rejects.toThrow('Please reduce your request rate.')
    // the stale video stays, so the next publish finishes the removal
    expect(web.get('trips/t/assets/ev.mp4')).toEqual(OLD_VIDEO)
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    expect(lines).toEqual([
      {
        level: 'info',
        component: 'publisher',
        msg: 'media refused earlier — event publishes without its file',
        time: expect.any(String),
        pageDir: 'trips/t',
        eventId: 'ev',
        s3Key: 'raw',
        kind: 'video',
      },
    ])
  })
})
