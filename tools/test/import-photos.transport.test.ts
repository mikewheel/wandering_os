import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { uuidFromSha256, type Envelope } from '@wos/shared'
import {
  UPLOAD_LONG_EDGE_PX,
  compressPhoto,
  planImport,
  uploadPlan,
  type ImportPlan,
  type ParsedPhoto,
} from '../src/import-photos.js'

const photo = (file: string, createdAt: string): ParsedPhoto => {
  const bytes = Buffer.from(`bytes-of-${file}`)
  return {
    file: `/photos/${file}`,
    eventId: uuidFromSha256(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    createdAt,
    tzOffsetMin: 0,
    caption: null,
  }
}

const makePlan = (count: number): ImportPlan =>
  planImport(
    Array.from({ length: count }, (_, i) =>
      photo(`p${String(i).padStart(2, '0')}.jpg`, `2023-09-14T08:${String(i).padStart(2, '0')}:00.000Z`),
    ),
    { name: 'Iceland · Sep 2023', importedAt: '2026-07-02T12:00:00.000Z' },
  )

interface Captured {
  envelope: Envelope
  hasAttachment: boolean
  filename: string | null
  auth: string | null
}

/** Fake fetch that records multipart posts and tracks in-flight concurrency. */
function fakeProduce(opts: { duplicate?: boolean; status?: number; error?: string } = {}) {
  const calls: Captured[] = []
  let inFlight = 0
  let maxInFlight = 0
  const fetchImpl = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    const form = init?.body as FormData
    const envelope = JSON.parse(form.get('event') as string) as Envelope
    const attachment = form.get('attachment')
    const headers = init?.headers as Record<string, string>
    calls.push({
      envelope,
      hasAttachment: attachment !== null,
      filename: attachment instanceof File ? attachment.name : null,
      auth: headers.authorization ?? null,
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    inFlight -= 1
    const status = opts.status ?? 202
    const body =
      status < 400
        ? { eventId: envelope.eventId, duplicate: opts.duplicate ?? false }
        : { error: opts.error ?? 'nope' }
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
  return { calls, fetchImpl, maxInFlight: () => maxInFlight }
}

const tinyAttachment = async () => ({
  data: new Uint8Array([0xff, 0xd8, 0xff]),
  filename: 'photo.jpg',
  contentType: 'image/jpeg',
})

describe('uploadPlan transport (PRD §3.1 multipart, §10.1 ordering)', () => {
  it('sends trip_start first, photos chronologically, trip_end last, with the bearer token', async () => {
    const { calls, fetchImpl } = fakeProduce()
    const plan = makePlan(5)
    const summary = await uploadPlan(plan, {
      endpoint: 'https://api.example.com/v1/produce',
      token: 'owner-token',
      fetchImpl,
      loadAttachment: tinyAttachment,
    })

    expect(summary).toEqual({ sent: 7, duplicates: 0 })
    expect(calls[0]!.envelope.type).toBe('trip_start')
    expect(calls[calls.length - 1]!.envelope.type).toBe('trip_end')
    expect(calls[0]!.auth).toBe('Bearer owner-token')

    const photoCalls = calls.filter((c) => c.envelope.type === 'photo')
    expect(photoCalls).toHaveLength(5)
    const dispatchTimes = photoCalls.map((c) => c.envelope.createdAt)
    expect(dispatchTimes).toEqual([...dispatchTimes].sort())
    // markers carry no attachment; photos carry the `attachment` part
    expect(calls[0]!.hasAttachment).toBe(false)
    expect(photoCalls.every((c) => c.hasAttachment && c.filename === 'photo.jpg')).toBe(true)
  })

  it('caps in-flight requests at the configured concurrency', async () => {
    const { fetchImpl, maxInFlight } = fakeProduce()
    await uploadPlan(makePlan(12), {
      endpoint: 'https://api.example.com/v1/produce',
      token: 't',
      concurrency: 3,
      fetchImpl,
      loadAttachment: tinyAttachment,
    })
    expect(maxInFlight()).toBeLessThanOrEqual(3)
    expect(maxInFlight()).toBeGreaterThan(1) // it actually parallelizes
  })

  it('treats 202 duplicate:true as success — the idempotent re-run is a no-op', async () => {
    const { fetchImpl } = fakeProduce({ duplicate: true })
    const summary = await uploadPlan(makePlan(3), {
      endpoint: 'https://api.example.com/v1/produce',
      token: 't',
      fetchImpl,
      loadAttachment: tinyAttachment,
    })
    expect(summary).toEqual({ sent: 5, duplicates: 5 })
  })

  it('surfaces the produce error body on non-2xx', async () => {
    const { fetchImpl } = fakeProduce({ status: 401, error: 'missing or invalid bearer token' })
    await expect(
      uploadPlan(makePlan(1), {
        endpoint: 'https://api.example.com/v1/produce',
        token: 'bad',
        fetchImpl,
        loadAttachment: tinyAttachment,
      }),
    ).rejects.toThrow(/HTTP 401 — missing or invalid bearer token/)
  })
})

describe('compressPhoto (the Optimized upload variant — original stays local)', () => {
  it('caps the long edge at 2048 px and comes out smaller than the original', async () => {
    // Noise compresses poorly, so the size comparison is meaningful.
    const raw = randomBytes(3000 * 2000 * 3)
    const original = await sharp(raw, { raw: { width: 3000, height: 2000, channels: 3 } })
      .jpeg({ quality: 95 })
      .toBuffer()

    const compressed = await compressPhoto(original)
    expect(compressed.data.length).toBeLessThan(original.length)

    const probe = await sharp(compressed.data).metadata()
    expect(probe.format).toBe('jpeg')
    expect(Math.max(probe.width!, probe.height!)).toBe(UPLOAD_LONG_EDGE_PX)
    expect(probe.width).toBeLessThanOrEqual(UPLOAD_LONG_EDGE_PX)
    expect(probe.height).toBeLessThanOrEqual(UPLOAD_LONG_EDGE_PX)
    expect(compressed).toMatchObject({ width: probe.width, height: probe.height })
  })

  it('never enlarges an image already under the cap', async () => {
    const small = await sharp({
      create: { width: 640, height: 480, channels: 3, background: '#446688' },
    })
      .jpeg()
      .toBuffer()
    const compressed = await compressPhoto(small)
    expect(compressed.width).toBe(640)
    expect(compressed.height).toBe(480)
  })
})
