import { describe, expect, it, beforeEach } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { createS3AssetStore } from '../src/assets.js'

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
