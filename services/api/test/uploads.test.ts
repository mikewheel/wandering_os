import { describe, expect, it } from 'vitest'
import { hashToken, type TokenEntry } from '@wos/shared'
import {
  createUploadsHandler,
  createUploadsS3Client,
  type UploadsDeps,
} from '../src/uploads.js'
import { apiEvent, parseBody } from './helpers.js'

const OWNER = 'owner-token'
const FRIEND = 'friend-token'
const tokens: TokenEntry[] = [
  { hash: hashToken(OWNER), role: 'owner' },
  { hash: hashToken(FRIEND), role: 'friend' },
]

const EVENT_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const MB = 1024 * 1024

// The production client configuration, with offline credentials: signing needs no network.
const makeDeps = (): UploadsDeps => ({
  s3: createUploadsS3Client({
    region: 'us-east-1',
    credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'SECRETTEST' },
  }),
  loadTokens: async () => tokens,
  env: { assetsBucket: 'wos-assets' },
  now: () => new Date('2026-12-22T08:15:00.000Z'),
})

const post = (body: unknown, token: string | null = OWNER) =>
  apiEvent({
    path: '/v1/uploads',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    isBase64Encoded: false,
  })

const video = { eventId: EVENT_ID, contentType: 'video/mp4', bytes: 48_211_234 }

describe('POST /v1/uploads: auth (only the owner uploads)', () => {
  it('401s a missing token', async () => {
    const result = await createUploadsHandler(makeDeps())(post(video, null))
    expect(result.statusCode).toBe(401)
    expect(parseBody(result).error).toMatch(/token/i)
  })

  it('403s a friend token', async () => {
    const result = await createUploadsHandler(makeDeps())(post(video, FRIEND))
    expect(result.statusCode).toBe(403)
    expect(parseBody(result).error).toMatch(/owner/i)
  })
})

describe('POST /v1/uploads: malformed requests', () => {
  it.each([
    ['a body that is not JSON', '{not json'],
    ['a JSON array', []],
    ['an eventId that is not a UUID', { ...video, eventId: '../../assets/x' }],
    ['a missing eventId', { contentType: 'video/mp4', bytes: 10 }],
    ['a missing contentType', { eventId: EVENT_ID, bytes: 10 }],
    ['bytes of 0', { ...video, bytes: 0 }],
    ['negative bytes', { ...video, bytes: -5 }],
    ['fractional bytes', { ...video, bytes: 10.5 }],
    ['bytes as a string', { ...video, bytes: '10' }],
  ])('400s %s', async (_label, body) => {
    const result = await createUploadsHandler(makeDeps())(post(body))
    expect(result.statusCode).toBe(400)
    expect(parseBody(result).error).toBe(
      'upload request needs eventId (a UUID), contentType and bytes (a positive integer)',
    )
  })
})

describe('POST /v1/uploads: accepted types and size caps', () => {
  it.each(['video/webm', 'text/html', 'image/gif', 'constructor', '__proto__'])(
    '415s %s and lists what is accepted',
    async (contentType) => {
      const result = await createUploadsHandler(makeDeps())(post({ ...video, contentType }))
      expect(result.statusCode).toBe(415)
      const message = parseBody(result).error as string
      expect(message).toContain(`content type ${contentType} is not accepted`)
      for (const accepted of [
        'image/jpeg',
        'image/png',
        'image/heic',
        'video/mp4',
        'video/quicktime',
        'video/x-m4v',
        'audio/mp4',
        'audio/m4a',
        'audio/x-m4a',
        'application/octet-stream',
      ]) {
        expect(message).toContain(accepted)
      }
    },
  )

  it.each([
    ['video/mp4', 250 * MB],
    ['video/quicktime', 250 * MB],
    ['audio/mp4', 250 * MB],
    ['application/octet-stream', 250 * MB],
    ['image/jpeg', 50 * MB],
    ['image/heic', 50 * MB],
  ])('%s: 200 at the cap, 413 one byte over', async (contentType, cap) => {
    const handler = createUploadsHandler(makeDeps())
    const atCap = await handler(post({ eventId: EVENT_ID, contentType, bytes: cap }))
    expect(atCap.statusCode).toBe(200)

    const over = await handler(post({ eventId: EVENT_ID, contentType, bytes: cap + 1 }))
    expect(over.statusCode).toBe(413)
    expect(parseBody(over).error).toContain(`the cap is ${cap / MB} MB`)
  })

  it('states the size of a refused file, rounded up so it never reads as the cap', async () => {
    const handler = createUploadsHandler(makeDeps())
    const far = await handler(post({ ...video, bytes: 312 * MB }))
    expect(parseBody(far).error).toBe(
      'attachment is 312 MB — the cap is 250 MB; trim or compress it, or keep the original in Photos',
    )
    const near = await handler(post({ ...video, bytes: 250 * MB + 1 }))
    expect(parseBody(near).error).toMatch(/^attachment is 250\.1 MB — the cap is 250 MB/)
  })

  it('accepts a one-byte file', async () => {
    const result = await createUploadsHandler(makeDeps())(post({ ...video, bytes: 1 }))
    expect(result.statusCode).toBe(200)
  })
})

describe('POST /v1/uploads: the presigned link', () => {
  it('signs a one-hour PUT for uploads/<eventId>/attachment.<ext>, bound to the size and type', async () => {
    const result = await createUploadsHandler(makeDeps())(post(video))
    expect(result.statusCode).toBe(200)
    const body = parseBody(result) as {
      uploadKey: string
      url: string
      method: string
      headers: Record<string, string>
      expiresAt: string
    }
    expect(body.uploadKey).toBe(`uploads/${EVENT_ID}/attachment.mp4`)
    expect(body.method).toBe('PUT')
    expect(body.headers).toEqual({ 'content-type': 'video/mp4' })
    expect(body.expiresAt).toBe('2026-12-22T09:15:00.000Z')

    const url = new URL(body.url)
    expect(url.protocol).toBe('https:')
    expect(url.hostname).toContain('wos-assets')
    expect(url.pathname).toBe(`/uploads/${EVENT_ID}/attachment.mp4`)
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261222T081500Z')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600')
    // S3 refuses a PUT whose length or type differs from the signed ones
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host')
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy()
  })

  it('carries no checksum parameter, which would bind the link to an empty body', async () => {
    const result = await createUploadsHandler(makeDeps())(post(video))
    const names = [...new URL(parseBody(result).url as string).searchParams.keys()].map((name) =>
      name.toLowerCase(),
    )
    expect(names.filter((name) => name.startsWith('x-amz-checksum'))).toEqual([])
    expect(names.filter((name) => name.startsWith('x-amz-sdk-checksum'))).toEqual([])
  })

  it('signs a different link for a different size', async () => {
    const handler = createUploadsHandler(makeDeps())
    const signatureFor = async (bytes: number) =>
      new URL(parseBody(await handler(post({ ...video, bytes }))).url as string).searchParams.get(
        'X-Amz-Signature',
      )
    expect(await signatureFor(1000)).not.toBe(await signatureFor(1001))
  })

  it('signs a different link for a different content type with the same key', async () => {
    const handler = createUploadsHandler(makeDeps())
    const urlFor = async (contentType: string) =>
      new URL(parseBody(await handler(post({ ...video, contentType }))).url as string)
    const [mp4, m4a] = [await urlFor('audio/mp4'), await urlFor('audio/x-m4a')]
    expect(mp4.pathname).toBe(m4a.pathname)
    expect(mp4.searchParams.get('X-Amz-Signature')).not.toBe(m4a.searchParams.get('X-Amz-Signature'))
  })

  it('lowercases the content type it signs and returns', async () => {
    const handler = createUploadsHandler(makeDeps())
    const result = await handler(post({ ...video, contentType: ' Video/MP4 ' }))
    expect(result.statusCode).toBe(200)
    expect(parseBody(result)).toMatchObject({
      uploadKey: `uploads/${EVENT_ID}/attachment.mp4`,
      headers: { 'content-type': 'video/mp4' },
    })
    // S3 compares the PUT's content-type with the signed one, case included, so
    // the link must be the one signed for the type the client is told to send
    const normalized = await handler(post({ ...video, contentType: 'video/mp4' }))
    expect(parseBody(result).url).toBe(parseBody(normalized).url)
  })

  it.each([
    ['image/jpeg', 'jpg'],
    ['image/png', 'png'],
    ['image/heic', 'heic'],
    ['video/mp4', 'mp4'],
    ['video/quicktime', 'mov'],
    ['video/x-m4v', 'm4v'],
    ['audio/mp4', 'm4a'],
    ['audio/m4a', 'm4a'],
    ['audio/x-m4a', 'm4a'],
    ['application/octet-stream', 'bin'],
  ])('%s uploads to attachment.%s', async (contentType, ext) => {
    const result = await createUploadsHandler(makeDeps())(
      post({ eventId: EVENT_ID, contentType, bytes: 16 }),
    )
    expect(result.statusCode).toBe(200)
    expect(parseBody(result).uploadKey).toBe(`uploads/${EVENT_ID}/attachment.${ext}`)
  })

  it('uses the eventId exactly as given, so the event must carry the same string', async () => {
    const upper = EVENT_ID.toUpperCase()
    const result = await createUploadsHandler(makeDeps())(post({ ...video, eventId: upper }))
    expect(parseBody(result).uploadKey).toBe(`uploads/${upper}/attachment.mp4`)
  })
})

describe('POST /v1/uploads: failures', () => {
  it('500s when the token list cannot be read', async () => {
    const deps = makeDeps()
    deps.loadTokens = async () => {
      throw new Error('ssm down')
    }
    const result = await createUploadsHandler(deps)(post(video))
    expect(result.statusCode).toBe(500)
  })
})
