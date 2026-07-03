import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { MAX_IMAGE_EDGE_PX, createS3ImageFetcher, downscaleToImageBlock } from '../src/images.js'

const testJpeg = (width: number, height: number): Promise<Buffer> =>
  sharp({
    create: { width, height, channels: 3, background: { r: 210, g: 80, b: 40 } },
  })
    .jpeg()
    .toBuffer()

describe('downscaleToImageBlock (PRD §8.1 step 2 — photo asks must SEE the image)', () => {
  it('downscales the longest edge to ≤ 1568 px, preserving aspect ratio', async () => {
    const block = await downscaleToImageBlock(await testJpeg(4000, 2200))
    expect(block.mediaType).toBe('image/jpeg')
    const meta = await sharp(Buffer.from(block.base64, 'base64')).metadata()
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(MAX_IMAGE_EDGE_PX)
    expect(meta.width).toBe(1568)
    expect(meta.height!).toBeGreaterThanOrEqual(861)
    expect(meta.height!).toBeLessThanOrEqual(863) // 2200 × 1568/4000 ≈ 862
  })

  it('handles portrait orientation (height is the long edge)', async () => {
    const block = await downscaleToImageBlock(await testJpeg(1000, 3000))
    const meta = await sharp(Buffer.from(block.base64, 'base64')).metadata()
    expect(meta.height).toBe(1568)
    expect(meta.width!).toBeLessThanOrEqual(1568)
  })

  it('never enlarges an image already under the cap', async () => {
    const block = await downscaleToImageBlock(await testJpeg(320, 240))
    const meta = await sharp(Buffer.from(block.base64, 'base64')).metadata()
    expect(meta.width).toBe(320)
    expect(meta.height).toBe(240)
  })

  it('produces the Anthropic base64 image block shape', async () => {
    const block = await downscaleToImageBlock(await testJpeg(100, 100))
    expect(block).toEqual({
      mediaType: 'image/jpeg',
      base64: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/) as string,
    })
    // base64 round-trips to a decodable JPEG
    const decoded = Buffer.from(block.base64, 'base64')
    expect(decoded.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8])) // JPEG SOI marker
  })
})

describe('createS3ImageFetcher', () => {
  const s3Mock = mockClient(S3Client)

  it('fetches the asset from S3 and returns the downscaled block', async () => {
    const bytes = await testJpeg(2000, 1000)
    s3Mock.reset()
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => new Uint8Array(bytes) } as never,
    })
    const fetchImage = createS3ImageFetcher(new S3Client({}), 'wos-assets')
    const block = await fetchImage('assets/abc/attachment.jpg')
    const meta = await sharp(Buffer.from(block.base64, 'base64')).metadata()
    expect(meta.width).toBe(1568)
    expect(s3Mock.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({
      Bucket: 'wos-assets',
      Key: 'assets/abc/attachment.jpg',
    })
  })

  it('throws on an empty body (→ retry → DLT, no partial reply)', async () => {
    s3Mock.reset()
    s3Mock.on(GetObjectCommand).resolves({ Body: undefined })
    const fetchImage = createS3ImageFetcher(new S3Client({}), 'wos-assets')
    await expect(fetchImage('assets/abc/attachment.jpg')).rejects.toThrow(/empty asset body/)
  })
})
