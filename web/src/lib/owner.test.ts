import { envelopeSchema } from '@wos/shared'
import { describe, expect, it, vi } from 'vitest'
import { buildInsertEnvelope, midpointIso, postInsert, requestPublish, requestUnpublish, type InsertEnvelope } from './owner'

const NOW = new Date('2026-07-02T20:00:00.000Z')

const draft = {
  tripId: 'trip-123',
  text: 'The missing hour: ramen, then a long argument with a parking meter.',
  before: { t: '2026-07-02T11:04:00.000Z' },
  after: { t: '2026-07-02T13:40:00.000Z' },
  now: NOW,
  newId: () => '3f9d3648-1df1-4a70-9df1-51b13f2b1e5a',
}

describe('midpointIso', () => {
  it('is the exact temporal midpoint of the neighbours', () => {
    expect(midpointIso('2026-07-02T11:04:00.000Z', '2026-07-02T13:40:00.000Z')).toBe(
      '2026-07-02T12:22:00.000Z',
    )
  })

  it('is symmetric in its arguments', () => {
    expect(midpointIso('2026-07-02T13:40:00.000Z', '2026-07-02T11:04:00.000Z')).toBe(
      '2026-07-02T12:22:00.000Z',
    )
  })

  it('rejects garbage timestamps', () => {
    expect(() => midpointIso('nope', '2026-07-02T13:40:00.000Z')).toThrow(/unparseable/)
  })
})

describe('buildInsertEnvelope', () => {
  it('builds the PRD §9.4 note: createdAt = midpoint, meta.recalledAt = now', () => {
    const env = buildInsertEnvelope(draft)
    expect(env).toMatchObject({
      schema: 1,
      type: 'note',
      createdAt: '2026-07-02T12:22:00.000Z',
      tripId: 'trip-123',
      streamSessionId: null,
      tzOffsetMin: null,
      text: draft.text,
      meta: { recalledAt: '2026-07-02T20:00:00.000Z' },
    })
  })

  it('parses as a canonical §3.2 envelope (the @wos/shared contract)', () => {
    const parsed = envelopeSchema.safeParse(buildInsertEnvelope(draft))
    expect(parsed.success).toBe(true)
  })

  it('mints a UUID per insert when no id factory is injected', () => {
    const env = buildInsertEnvelope({ ...draft, newId: undefined })
    expect(env.eventId).toMatch(/^[0-9a-f-]{36}$/)
    expect(envelopeSchema.safeParse(env).success).toBe(true)
  })

  it('carries the trip tz offset when provided', () => {
    expect(buildInsertEnvelope({ ...draft, tzOffsetMin: -420 }).tzOffsetMin).toBe(-420)
  })
})

describe('postInsert', () => {
  const envelope: InsertEnvelope = buildInsertEnvelope(draft)

  it('POSTs multipart with the JSON envelope as the `event` part + bearer token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"eventId":"x"}', { status: 202 }))
    await postInsert({ apiBase: 'https://api.example.com/', token: 'tok-1', envelope, fetchImpl })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/produce')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
    const form = init.body as FormData
    const part = form.get('event') as Blob
    expect(part).toBeInstanceOf(Blob)
    expect(JSON.parse(await part.text())).toEqual(envelope)
  })

  it('fails loudly when no apiBase is configured (fixtures/dev mode)', async () => {
    await expect(postInsert({ apiBase: '', token: 't', envelope })).rejects.toThrow(/No API endpoint/)
  })

  it('surfaces the server error verbatim on 4xx', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":"token lacks owner role"}', { status: 403 }))
    await expect(
      postInsert({ apiBase: 'https://api.example.com', token: 't', envelope, fetchImpl }),
    ).rejects.toThrow('Insert failed: token lacks owner role')
  })

  it('falls back to the HTTP status for non-JSON errors', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 }))
    await expect(
      postInsert({ apiBase: 'https://api.example.com', token: 't', envelope, fetchImpl }),
    ).rejects.toThrow('Insert failed: HTTP 502')
  })

  it('turns network failure into a visible, human message', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(
      postInsert({ apiBase: 'https://api.example.com', token: 't', envelope, fetchImpl }),
    ).rejects.toThrow(/Couldn't reach the API/)
  })
})

describe('trip admin: requestPublish / requestUnpublish (owner-only trips surface)', () => {
  const opts = { apiBase: 'https://api.example.com/', token: 'tok-1', tripId: 'sf-jul-2026' }

  it('requestPublish POSTs to /v1/trips/<id>/publish with the bearer and returns the 202 body', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"tripId":"sf-jul-2026","status":"publishing"}', { status: 202 }),
    )
    const result = await requestPublish({ ...opts, fetchImpl })
    expect(result).toEqual({ tripId: 'sf-jul-2026', status: 'publishing' })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/trips/sf-jul-2026/publish')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
  })

  it('requestUnpublish DELETEs /v1/trips/<id> and returns the 202 body', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"tripId":"sf-jul-2026","status":"hidden"}', { status: 202 }),
    )
    const result = await requestUnpublish({ ...opts, fetchImpl })
    expect(result).toEqual({ tripId: 'sf-jul-2026', status: 'hidden' })

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/trips/sf-jul-2026')
    expect(init.method).toBe('DELETE')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
  })

  it('URL-encodes the tripId path segment', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"status":"publishing"}', { status: 202 }))
    await requestPublish({ ...opts, tripId: 'trip with spaces', fetchImpl })
    const [url] = fetchImpl.mock.calls[0] as unknown as [string]
    expect(url).toBe('https://api.example.com/v1/trips/trip%20with%20spaces/publish')
  })

  it('fails loudly when no apiBase is configured (fixtures/dev mode)', async () => {
    await expect(requestPublish({ ...opts, apiBase: '' })).rejects.toThrow(/No API endpoint/)
    await expect(requestUnpublish({ ...opts, apiBase: '' })).rejects.toThrow(/No API endpoint/)
  })

  it('surfaces the server error verbatim on 4xx', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":"trip publishing is owner-only"}', { status: 403 }),
    )
    await expect(requestPublish({ ...opts, fetchImpl })).rejects.toThrow(
      'Publish failed: trip publishing is owner-only',
    )
    await expect(requestUnpublish({ ...opts, fetchImpl })).rejects.toThrow(
      'Unpublish failed: trip publishing is owner-only',
    )
  })

  it('falls back to the HTTP status for non-JSON errors', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>bad</html>', { status: 502 }))
    await expect(requestPublish({ ...opts, fetchImpl })).rejects.toThrow('Publish failed: HTTP 502')
  })

  it('turns network failure into a visible, human message', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(requestUnpublish({ ...opts, fetchImpl })).rejects.toThrow(/Couldn't reach the API/)
  })

  it('gives up after 35 s without an answer, and says the request may have gone through', async () => {
    vi.useFakeTimers()
    try {
      // A request the network holds: it settles only when its signal aborts.
      const fetchImpl = vi.fn(
        (_url: URL | RequestInfo, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            )
          }),
      )
      let outcome: unknown = 'pending'
      const run = requestUnpublish({ ...opts, fetchImpl }).then(
        () => (outcome = 'resolved'),
        (err: unknown) => (outcome = err),
      )
      await vi.advanceTimersByTimeAsync(34_999)
      expect(outcome).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toBeInstanceOf(Error)
      expect((outcome as Error).message).toBe(
        'No answer from the API at https://api.example.com/ in 35 s — the request may still have gone through, and trying again is safe.',
      )
      await run
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops its timer once the answer arrives', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => new Response('{"status":"hidden"}', { status: 202 }))
      await requestUnpublish({ ...opts, fetchImpl })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
