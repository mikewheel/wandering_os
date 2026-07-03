import { describe, expect, it } from 'vitest'
import { S3Client } from '@aws-sdk/client-s3'
import { createS3Presigner } from '../src/presign.js'

const s3 = new S3Client({
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'SECRETTEST' },
})

describe('createS3Presigner (§7.3: 15-min TTL, asset objects only)', () => {
  it('signs a GET for the asset key with the default 900 s expiry', async () => {
    const presign = createS3Presigner(s3, 'wos-assets')
    const url = new URL(await presign('assets/trip-1/photo.jpg'))
    expect(url.hostname).toContain('wos-assets')
    expect(url.pathname).toBe('/assets/trip-1/photo.jpg')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900')
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy()
  })

  it('honors a custom TTL', async () => {
    const presign = createS3Presigner(s3, 'wos-assets', 60)
    const url = new URL(await presign('assets/x.jpg'))
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60')
  })
})
