import { envelopeSchema, type WithheldReason } from '@wos/shared'
import { describe, expect, it, vi } from 'vitest'
import { sentEvent } from '../test-produce'
import {
  browserOffsetMin,
  buildDeleteEnvelope,
  buildEditEnvelope,
  buildInsertEnvelope,
  buildTripDeleteEnvelope,
  midpointIso,
  failureOf,
  goesBetween,
  OwnerRequestError,
  postEvent,
  postInsert,
  publishBody,
  requestEvent,
  requestPublish,
  requestTrip,
  requestTrips,
  requestUnpublish,
  saysTripDeleted,
  tripHasEnded,
  type InsertEnvelope,
  type OwnerEnvelope,
  type OwnerEvent,
  type OwnerTrip,
} from './owner'

const NOW = new Date('2026-07-02T20:00:00.000Z')

// Ids from web/public/fixtures/sf-archived: the trip and its "Badge pickup" photo.
const TRIP_ID = '0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b'
const PHOTO_ID = '53fcfa39-1c55-8849-962c-2ccb499c5009'
const EDIT_ID = '6b0f6a8e-2f4c-4d0a-9a43-0c5a8f1d2e77'
const DELETE_ID = 'c2d5e8f1-7a3b-4c6d-8e9f-0a1b2c3d4e5f'
const SEQ = '01KDZ7X6M3QW8E5R2T9Y4V1P0N'
const TOKEN = 'owner-secret-for-tests'

/** The message of the Error a promise rejects with. */
async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (err) {
    return (err as Error).message
  }
  throw new Error('expected the promise to reject')
}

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

describe('goesBetween', () => {
  const at = (time: string) => ({ t: `2026-07-02T${time}Z` })
  const note = '2026-07-02T12:22:00.000Z'

  it('finds a note in the gap that has its time, wider or narrower than the one it was written for', () => {
    expect(goesBetween(note, at('11:04:00.000'), at('13:40:00.000'))).toBe(true)
    expect(goesBetween(note, at('08:00:00.000'), at('13:40:00.000'))).toBe(true)
    expect(goesBetween(note, at('12:21:59.999'), at('12:22:00.001'))).toBe(true)
  })

  it('leaves it out of the gaps before and after', () => {
    expect(goesBetween(note, at('08:00:00.000'), at('11:04:00.000'))).toBe(false)
    expect(goesBetween(note, at('13:40:00.000'), at('14:00:00.000'))).toBe(false)
  })

  it('counts a neighbor at the same time, as between two events of one moment', () => {
    expect(goesBetween(note, at('12:22:00.000'), at('12:22:00.000'))).toBe(true)
    expect(goesBetween(note, at('11:04:00.000'), at('12:22:00.000'))).toBe(true)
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

  it('POSTs multipart with the JSON envelope as the `event` field + bearer token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"eventId":"x"}', { status: 202 }))
    await postInsert({ apiBase: 'https://api.example.com/', token: 'tok-1', envelope, fetchImpl })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/produce')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
    expect(sentEvent(init)).toEqual(envelope)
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
    ).rejects.toThrow(/^Insert: couldn't reach the API/)
  })
})

describe('buildEditEnvelope', () => {
  const edit = { tripId: TRIP_ID, targetEventId: PHOTO_ID, text: 'Corrected caption', now: NOW, newId: () => EDIT_ID }

  it('builds an event_edit that names its target', () => {
    expect(buildEditEnvelope(edit)).toEqual({
      schema: 1,
      eventId: EDIT_ID,
      type: 'event_edit',
      createdAt: '2026-07-02T20:00:00.000Z',
      tzOffsetMin: null,
      tripId: TRIP_ID,
      streamSessionId: null,
      text: 'Corrected caption',
      meta: { targetEventId: PHOTO_ID },
    })
  })

  it('parses with envelopeSchema, an empty text that clears a caption included', () => {
    expect(envelopeSchema.safeParse(buildEditEnvelope(edit)).success).toBe(true)
    const cleared = envelopeSchema.safeParse(buildEditEnvelope({ ...edit, text: '' }))
    expect(cleared.success).toBe(true)
    expect(cleared.data?.text).toBe('')
  })

  it('mints a new UUID per edit when no id factory is injected', () => {
    const first = buildEditEnvelope({ ...edit, newId: undefined })
    const second = buildEditEnvelope({ ...edit, newId: undefined })
    expect(first.eventId).not.toBe(second.eventId)
    expect(envelopeSchema.safeParse(first).success).toBe(true)
  })

  it('moves the event in time and place with text: null, which leaves the text as it is', () => {
    const moved = buildEditEnvelope({
      ...edit,
      text: null,
      t: '2026-06-26T17:03:41.469Z',
      place: [-122.4058, 37.8024],
    })
    expect(moved).toEqual({
      schema: 1,
      eventId: EDIT_ID,
      type: 'event_edit',
      createdAt: '2026-07-02T20:00:00.000Z',
      tzOffsetMin: null,
      tripId: TRIP_ID,
      streamSessionId: null,
      text: null,
      meta: {
        targetEventId: PHOTO_ID,
        newCreatedAt: '2026-06-26T17:03:41.469Z',
        place: { lat: 37.8024, lon: -122.4058 },
      },
    })
    const parsed = envelopeSchema.safeParse(moved)
    expect(parsed.success).toBe(true)
    expect(parsed.data?.meta).toEqual(moved.meta)
  })

  it('removes the place with place: null', () => {
    const removed = buildEditEnvelope({ ...edit, text: null, place: null })
    expect(removed.meta).toEqual({ targetEventId: PHOTO_ID, place: null })
    expect(envelopeSchema.safeParse(removed).success).toBe(true)
  })

  it('names only the fields that change', () => {
    expect(Object.keys(buildEditEnvelope(edit).meta)).toEqual(['targetEventId'])
    const timeOnly = buildEditEnvelope({ ...edit, text: null, t: '2026-06-26T17:03:41.469Z' })
    expect(timeOnly.text).toBeNull()
    expect(Object.keys(timeOnly.meta)).toEqual(['targetEventId', 'newCreatedAt'])
    expect(envelopeSchema.safeParse(timeOnly).success).toBe(true)
  })

  it('carries a new text, time and place in one event', () => {
    const all = buildEditEnvelope({ ...edit, t: '2026-06-26T17:03:41.469Z', place: [-122.4058, 37.8024] })
    expect(all.text).toBe('Corrected caption')
    expect(all.meta).toEqual({
      targetEventId: PHOTO_ID,
      newCreatedAt: '2026-06-26T17:03:41.469Z',
      place: { lat: 37.8024, lon: -122.4058 },
    })
    expect(envelopeSchema.safeParse(all).success).toBe(true)
  })

  it('refuses an edit that changes nothing, which the API would refuse too', () => {
    expect(() => buildEditEnvelope({ ...edit, text: null })).toThrow('An edit needs a new text, time or place.')
  })
})

describe('buildDeleteEnvelope', () => {
  const removal = { tripId: TRIP_ID, targetEventId: PHOTO_ID, now: NOW, newId: () => DELETE_ID }

  it('builds an event_delete with no text that names its target', () => {
    expect(buildDeleteEnvelope(removal)).toEqual({
      schema: 1,
      eventId: DELETE_ID,
      type: 'event_delete',
      createdAt: '2026-07-02T20:00:00.000Z',
      tzOffsetMin: null,
      tripId: TRIP_ID,
      streamSessionId: null,
      text: null,
      meta: { targetEventId: PHOTO_ID },
    })
  })

  it('parses with envelopeSchema', () => {
    const parsed = envelopeSchema.safeParse(buildDeleteEnvelope(removal))
    expect(parsed.success).toBe(true)
    expect(parsed.data?.meta).toEqual({ targetEventId: PHOTO_ID })
  })

  it('mints a UUID per delete when no id factory is injected', () => {
    const env = buildDeleteEnvelope({ ...removal, newId: undefined })
    expect(env.eventId).not.toBe(DELETE_ID)
    expect(envelopeSchema.safeParse(env).success).toBe(true)
  })
})

describe('a change to a stray, which has no trip', () => {
  const STRAY_ID = '7a1f4b3c-0d2e-4f56-8a9b-1c2d3e4f5a6b'

  it('builds an edit and a delete with a null tripId that parse with envelopeSchema', () => {
    const edit = buildEditEnvelope({ tripId: null, targetEventId: STRAY_ID, text: 'Ferry dock', now: NOW, newId: () => EDIT_ID })
    const removal = buildDeleteEnvelope({ tripId: null, targetEventId: STRAY_ID, now: NOW, newId: () => DELETE_ID })
    expect(edit).toMatchObject({ type: 'event_edit', tripId: null, meta: { targetEventId: STRAY_ID } })
    expect(removal).toMatchObject({ type: 'event_delete', tripId: null, meta: { targetEventId: STRAY_ID } })
    expect(envelopeSchema.safeParse(edit).success).toBe(true)
    expect(envelopeSchema.safeParse(removal).success).toBe(true)
  })
})

describe('buildTripDeleteEnvelope', () => {
  const TRIP_DELETE_ID = '9e8d7c6b-5a49-4f38-9e27-d16c05b4a392'
  const removal = { tripId: TRIP_ID, now: NOW, newId: () => TRIP_DELETE_ID }

  it('builds a trip_delete for the trip, with no text, an empty meta and the browser offset', () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(420)
    try {
      expect(buildTripDeleteEnvelope(removal)).toEqual({
        schema: 1,
        eventId: TRIP_DELETE_ID,
        type: 'trip_delete',
        createdAt: '2026-07-02T20:00:00.000Z',
        tzOffsetMin: -420,
        tripId: TRIP_ID,
        streamSessionId: null,
        text: null,
        meta: {},
      })
    } finally {
      offset.mockRestore()
    }
  })

  it('parses with envelopeSchema', () => {
    const parsed = envelopeSchema.safeParse(buildTripDeleteEnvelope(removal))
    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({ type: 'trip_delete', tripId: TRIP_ID, text: null, meta: {} })
  })

  it('mints a UUID per delete when no id factory is injected', () => {
    const env = buildTripDeleteEnvelope({ ...removal, newId: undefined })
    expect(env.eventId).not.toBe(TRIP_DELETE_ID)
    expect(envelopeSchema.safeParse(env).success).toBe(true)
  })

  it('reads the offset east of UTC, with no negative zero in UTC', () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset')
    try {
      offset.mockReturnValue(-60)
      expect(browserOffsetMin(NOW)).toBe(60)
      offset.mockReturnValue(0)
      expect(Object.is(browserOffsetMin(NOW), 0)).toBe(true)
    } finally {
      offset.mockRestore()
    }
  })
})

describe('postEvent', () => {
  const edit = buildEditEnvelope({
    tripId: TRIP_ID,
    targetEventId: PHOTO_ID,
    text: 'Corrected caption',
    now: NOW,
    newId: () => EDIT_ID,
  })
  const removal = buildDeleteEnvelope({ tripId: TRIP_ID, targetEventId: PHOTO_ID, now: NOW, newId: () => DELETE_ID })
  const insert = buildInsertEnvelope(draft)
  const apiBase = 'https://api.example.com'
  const answer = (status: number, body: string) => vi.fn<typeof fetch>(async () => new Response(body, { status }))

  it('POSTs the envelope as the multipart field `event` with the bearer token, and returns the 202 body', async () => {
    const fetchImpl = answer(202, JSON.stringify({ eventId: EDIT_ID, duplicate: false, seq: SEQ }))
    const result = await postEvent({ apiBase: `${apiBase}/`, token: TOKEN, envelope: edit, fetchImpl })
    expect(result).toEqual({ eventId: EDIT_ID, duplicate: false, seq: SEQ })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/produce')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    expect(sentEvent(init)).toEqual(edit)
  })

  // The dialogs keep the envelope for a retry; OwnerEdit.test.tsx and OwnerMode.test.tsx check that.
  it('sends an envelope unchanged on every call, and returns the duplicate answer to a repeat', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"error":"internal error — event kept in outbox, retry later"}', { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ eventId: DELETE_ID, duplicate: true, seq: SEQ }), { status: 202 }))
    const opts = { apiBase, token: TOKEN, envelope: removal, fetchImpl }

    await expect(postEvent(opts)).rejects.toThrow()
    await expect(postEvent(opts)).resolves.toEqual({ eventId: DELETE_ID, duplicate: true, seq: SEQ })
    const sent = fetchImpl.mock.calls.map(([, init]) => sentEvent<OwnerEnvelope>(init).eventId)
    expect(sent).toEqual([DELETE_ID, DELETE_ID])
  })

  it('returns an empty object for a 202 without a JSON body', async () => {
    const fetchImpl = answer(202, '')
    await expect(postEvent({ apiBase, token: TOKEN, envelope: edit, fetchImpl })).resolves.toEqual({})
  })

  it('sends a trip_delete and words its refusal like the other deletes', async () => {
    const tripDelete = buildTripDeleteEnvelope({ tripId: TRIP_ID, now: NOW, newId: () => DELETE_ID })
    const sent = answer(202, JSON.stringify({ eventId: DELETE_ID, duplicate: false, seq: SEQ }))
    await postEvent({ apiBase, token: TOKEN, envelope: tripDelete, fetchImpl: sent })
    expect(sentEvent(sent.mock.calls[0]![1])).toEqual(tripDelete)

    const refused = answer(403, '{"error":"owner token required"}')
    expect(await messageOf(postEvent({ apiBase, token: TOKEN, envelope: tripDelete, fetchImpl: refused }))).toBe(
      'Delete failed: owner token required. Check the owner token in the gear menu.',
    )
  })

  it.each([
    {
      name: 'a 400 gives the server reason',
      envelope: edit,
      status: 400,
      body: '{"error":"a trip_end event cannot be edited"}',
      message: 'Edit failed: a trip_end event cannot be edited',
    },
    {
      name: 'a 400 for an empty trip name',
      envelope: edit,
      status: 400,
      body: '{"error":"a trip needs a name"}',
      message: 'Edit failed: a trip needs a name',
    },
    {
      name: 'a 401 says where to fix the token',
      envelope: removal,
      status: 401,
      body: '{"error":"missing or invalid bearer token"}',
      message: 'Delete failed: missing or invalid bearer token. Check the owner token in the gear menu.',
    },
    {
      name: 'a 403 says where to fix the token',
      envelope: edit,
      status: 403,
      body: '{"error":"only the owner token can produce events"}',
      message: 'Edit failed: only the owner token can produce events. Check the owner token in the gear menu.',
    },
    {
      name: 'a 500 leaves out the server text about an outbox the page does not have',
      envelope: edit,
      status: 500,
      body: '{"error":"internal error — event kept in outbox, retry later"}',
      message: 'Edit failed: HTTP 500 from the server. Trying again is safe.',
    },
    {
      name: 'a 502 without a JSON body',
      envelope: removal,
      status: 502,
      body: '<html>bad gateway</html>',
      message: 'Delete failed: HTTP 502 from the server. Trying again is safe.',
    },
    {
      name: 'a 413 without a JSON body gives the status',
      envelope: edit,
      status: 413,
      body: 'too large',
      message: 'Edit failed: HTTP 413',
    },
    {
      name: 'an insert names itself',
      envelope: insert,
      status: 400,
      body: '{"error":"text is required"}',
      message: 'Insert failed: text is required',
    },
  ])('$name', async ({ envelope, status, body, message }) => {
    const failure = await messageOf(postEvent({ apiBase, token: TOKEN, envelope, fetchImpl: answer(status, body) }))
    expect(failure).toBe(message)
    expect(failure).not.toContain(TOKEN)
  })

  it('fails without a request when no apiBase is configured (fixtures/dev mode)', async () => {
    const fetchImpl = answer(202, '{}')
    expect(await messageOf(postEvent({ apiBase: '', token: TOKEN, envelope: edit, fetchImpl }))).toBe(
      'No API endpoint configured — set VITE_API_BASE (or ?api=) to enable this.',
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sends to a path on the page’s origin by its full address', async () => {
    const fetchImpl = answer(202, '{}')
    await postEvent({ apiBase: '/mock-api/', token: TOKEN, envelope: edit, fetchImpl })
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${location.origin}/mock-api/v1/produce`)
  })

  it.each(['//api.attacker.example', '/\\api.attacker.example', '\\\\api.attacker.example', '/\t/api.attacker.example'])(
    'sends nothing to a base without a scheme that names another host: %j',
    async (base) => {
      const fetchImpl = answer(202, '{}')
      const failure = await messageOf(postEvent({ apiBase: base, token: TOKEN, envelope: edit, fetchImpl }))
      expect(failure).toBe(
        'The API address must be a full URL or a path on this site — set VITE_API_BASE (or ?api=) to one.',
      )
      expect(fetchImpl).not.toHaveBeenCalled()
    },
  )

  it('names the action and says a retry is safe when the API cannot be reached, since the request may have got through', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed')
    })
    const failure = await messageOf(postEvent({ apiBase, token: TOKEN, envelope: removal, fetchImpl }))
    expect(failure).toBe(
      "Delete: couldn't reach the API at https://api.example.com — if the request got through, trying again is safe.",
    )
    expect(failure).not.toContain(TOKEN)
  })

  it('gives up after 35 s without an answer, and says the request may have gone through', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn<typeof fetch>(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            )
          }),
      )
      let outcome: unknown = 'pending'
      const run = postEvent({ apiBase, token: TOKEN, envelope: edit, fetchImpl }).then(
        () => (outcome = 'resolved'),
        (err: unknown) => (outcome = err),
      )
      await vi.advanceTimersByTimeAsync(34_999)
      expect(outcome).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect((outcome as Error).message).toBe(
        'Edit: no answer from the API at https://api.example.com in 35 s — the request may still have gone through, and trying again is safe.',
      )
      await run
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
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

  it('sends nothing to a base without a scheme that names another host', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"status":"publishing"}', { status: 202 }))
    const elsewhere = { ...opts, apiBase: '//api.attacker.example', fetchImpl }
    await expect(requestPublish(elsewhere)).rejects.toThrow(/must be a full URL or a path on this site/)
    await expect(requestUnpublish(elsewhere)).rejects.toThrow(/must be a full URL or a path on this site/)
    expect(fetchImpl).not.toHaveBeenCalled()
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
    await expect(requestPublish({ ...opts, fetchImpl })).rejects.toThrow(/^Publish: couldn't reach the API/)
    await expect(requestUnpublish({ ...opts, fetchImpl })).rejects.toThrow(/^Unpublish: couldn't reach the API/)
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
        'Unpublish: no answer from the API at https://api.example.com/ in 35 s — the request may still have gone through, and trying again is safe.',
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

describe('a page that is left while an owner request runs', () => {
  const opts = { apiBase: 'https://api.example.com', token: TOKEN }
  /** Whether the browser is told to go on with the request that `send` makes. */
  const outlivesThePage = async (send: (fetchImpl: typeof fetch) => Promise<unknown>): Promise<boolean> => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 202 }))
    // The empty body is no answer to a read; the request is what counts here.
    await send(fetchImpl).catch(() => {})
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    return fetchImpl.mock.calls[0]![1]?.keepalive === true
  }
  const edit = (text: string) =>
    buildEditEnvelope({ tripId: TRIP_ID, targetEventId: PHOTO_ID, text, now: NOW, newId: () => EDIT_ID })

  it('ends no change with the page', async () => {
    const trip = { ...opts, tripId: TRIP_ID }
    const envelope = edit('Corrected caption')
    expect(await outlivesThePage((fetchImpl) => postEvent({ ...opts, envelope, fetchImpl }))).toBe(true)
    expect(await outlivesThePage((fetchImpl) => requestPublish({ ...trip, fetchImpl }))).toBe(true)
    expect(await outlivesThePage((fetchImpl) => requestUnpublish({ ...trip, fetchImpl }))).toBe(true)
  })

  it('lets what the page only reads go with it', async () => {
    expect(await outlivesThePage((fetchImpl) => requestTrip({ ...opts, tripId: TRIP_ID, fetchImpl }))).toBe(false)
    expect(await outlivesThePage((fetchImpl) => requestTrips({ ...opts, fetchImpl }))).toBe(false)
    expect(await outlivesThePage((fetchImpl) => requestEvent({ ...opts, eventId: PHOTO_ID, fetchImpl }))).toBe(false)
  })

  // The browser refuses to send more than 64 KiB that way, and it counts bytes.
  it.each([
    { name: 'a long note', text: 'a'.repeat(30_000), outlives: true },
    { name: 'a text near the limit', text: 'a'.repeat(40_000), outlives: false },
    { name: 'a text of 60,000 bytes in 20,000 characters', text: '海'.repeat(20_000), outlives: false },
  ])('asks for it only within what the browser sends: $name', async ({ text, outlives }) => {
    expect(await outlivesThePage((fetchImpl) => postEvent({ ...opts, envelope: edit(text), fetchImpl }))).toBe(outlives)
  })
})

describe('requestTrips (the owner trip list)', () => {
  const opts = { apiBase: 'https://api.example.com/', token: 'tok-1' }
  const HELD: OwnerTrip = {
    tripId: 'lisbon-dec-2026',
    name: 'Lisbon',
    startedAt: '2026-12-18T09:00:00.000Z',
    endedAt: null,
    status: 'live',
    withheld: 'held',
    holdReleasedAt: null,
  }
  const HIDDEN: OwnerTrip = {
    tripId: 'sf-jul-2026',
    name: 'SF · Jul 2026',
    startedAt: '2026-07-01T16:00:00.000Z',
    endedAt: '2026-07-03T02:00:00.000Z',
    status: 'archived',
    withheld: 'hidden',
    holdReleasedAt: null,
  }
  const PUBLIC: OwnerTrip = {
    tripId: 'oakland-jun-2026',
    name: 'Oakland',
    startedAt: '2026-06-14T17:00:00.000Z',
    endedAt: '2026-06-14T23:00:00.000Z',
    status: 'archived',
    withheld: null,
    holdReleasedAt: '2026-06-14T18:00:00.000Z',
  }
  const answer = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }))

  it('GETs /v1/trips with the bearer, past the browser cache, and returns the trips in order', async () => {
    const fetchImpl = answer({ trips: [HELD, HIDDEN, PUBLIC] })
    expect(await requestTrips({ ...opts, fetchImpl })).toEqual([HELD, HIDDEN, PUBLIC])

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/trips')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect(init.body).toBeUndefined()
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
  })

  it('keeps the fields of the list alone, and skips a row without an id or a start', async () => {
    const fetchImpl = answer({
      trips: [
        { ...HIDDEN, tz: 'America/Los_Angeles', summary: 'Fog.' },
        { ...HELD, tripId: undefined },
        { ...HELD, startedAt: 7 },
        'not a trip',
        null,
      ],
    })
    expect(await requestTrips({ ...opts, fetchImpl })).toEqual([HIDDEN])
  })

  it('leaves out a trip that the answer does not say friends see or not', async () => {
    const fetchImpl = answer({ trips: [{ ...HELD, withheld: 'embargoed' }, HIDDEN, { ...PUBLIC, withheld: undefined }] })
    expect(await requestTrips({ ...opts, fetchImpl })).toEqual([HIDDEN])
  })

  it('reads an unknown status as archived, and a missing name as the id', async () => {
    const fetchImpl = answer({
      trips: [{ tripId: 't-1', startedAt: HIDDEN.startedAt, status: 'paused', withheld: null }],
    })
    expect(await requestTrips({ ...opts, fetchImpl })).toEqual([
      {
        tripId: 't-1',
        name: 't-1',
        startedAt: HIDDEN.startedAt,
        endedAt: null,
        status: 'archived',
        withheld: null,
        holdReleasedAt: null,
      },
    ])
  })

  it('fails when the answer holds no list of trips', async () => {
    await expect(requestTrips({ ...opts, fetchImpl: answer({ trips: 'none' }) })).rejects.toThrow(
      'Trip list failed: the API sent no list of trips',
    )
    await expect(requestTrips({ ...opts, fetchImpl: answer(null) })).rejects.toThrow(
      'Trip list failed: the API sent no list of trips',
    )
  })

  it('says to check the token when the API refuses it, and carries the status', async () => {
    const forbidden = await requestTrips({
      ...opts,
      fetchImpl: answer({ error: 'trips are owner-only' }, 403),
    }).catch((err: unknown) => err)
    expect(forbidden).toBeInstanceOf(OwnerRequestError)
    expect((forbidden as OwnerRequestError).status).toBe(403)
    expect((forbidden as Error).message).toBe(
      'Trip list failed: trips are owner-only. Check the owner token in the gear menu.',
    )

    const missing = await requestTrips({
      ...opts,
      fetchImpl: answer({ error: 'missing or invalid bearer token' }, 401),
    }).catch((err: unknown) => err)
    expect((missing as OwnerRequestError).status).toBe(401)
    expect((missing as Error).message).toBe(
      'Trip list failed: missing or invalid bearer token. Check the owner token in the gear menu.',
    )
  })

  it('carries the status of any other answer that is not 2xx', async () => {
    const failure = await requestTrips({
      ...opts,
      fetchImpl: answer({ error: 'internal error' }, 500),
    }).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(OwnerRequestError)
    expect((failure as OwnerRequestError).status).toBe(500)
    expect((failure as Error).message).toBe('Trip list failed: internal error')
  })

  it('fails without a request when no apiBase is configured, and on a network failure without a status', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(requestTrips({ ...opts, apiBase: '', fetchImpl })).rejects.toThrow(/No API endpoint/)
    expect(fetchImpl).not.toHaveBeenCalled()
    const offline = await requestTrips({ ...opts, fetchImpl }).catch((err: unknown) => err)
    expect((offline as Error).message).toMatch(/^Trip list: couldn't reach the API/)
    expect(offline).not.toBeInstanceOf(OwnerRequestError)
  })
})

describe('requestEvent (one event\'s current text)', () => {
  const STRAY_ID = '7a1f4b3c-0d2e-4f56-8a9b-1c2d3e4f5a6b'
  const opts = { apiBase: 'https://api.example.com/', token: 'tok-1', eventId: STRAY_ID }
  const STRAY: OwnerEvent = {
    eventId: STRAY_ID,
    tripId: null,
    type: 'note',
    text: 'Oakland ferry dock, the whole note.',
    edited: false,
    deleted: false,
  }
  const answer = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }))

  it('GETs /v1/events/<id> with the bearer, past the browser cache, and returns the event', async () => {
    const fetchImpl = answer(STRAY)
    expect(await requestEvent({ ...opts, fetchImpl })).toEqual(STRAY)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`https://api.example.com/v1/events/${STRAY_ID}`)
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
  })

  it('keeps the six fields alone, and reads a deleted event with no text', async () => {
    const fetchImpl = answer({ ...STRAY, text: null, deleted: true, meta: { lat: 1 } })
    expect(await requestEvent({ ...opts, fetchImpl })).toEqual({ ...STRAY, text: null, deleted: true })
  })

  it('URL-encodes the event id', async () => {
    const fetchImpl = answer(STRAY)
    await requestEvent({ ...opts, eventId: 'a/b', fetchImpl })
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://api.example.com/v1/events/a%2Fb')
  })

  it('fails when the answer is not an event', async () => {
    for (const body of [null, { ...STRAY, edited: 'yes' }, { ...STRAY, text: 7 }, { ...STRAY, eventId: undefined }]) {
      await expect(requestEvent({ ...opts, fetchImpl: answer(body) })).rejects.toThrow(
        'Loading the text failed: the API sent no event',
      )
    }
  })

  it('says to check the token when the API refuses it, and carries the status', async () => {
    const refused = await requestEvent({
      ...opts,
      fetchImpl: answer({ error: 'events are owner-only' }, 403),
    }).catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(OwnerRequestError)
    expect((refused as OwnerRequestError).status).toBe(403)
    expect((refused as Error).message).toBe(
      'Loading the text failed: events are owner-only. Check the owner token in the gear menu.',
    )
  })

  it('asks to try again later when the archive does not have the event yet', async () => {
    expect(await messageOf(requestEvent({ ...opts, fetchImpl: answer({ error: 'not archived yet' }, 409) }))).toBe(
      'Loading the text failed: not archived yet. Try again in a minute.',
    )
    expect(await messageOf(requestEvent({ ...opts, fetchImpl: answer({ error: `no event ${STRAY_ID}` }, 404) }))).toBe(
      `Loading the text failed: no event ${STRAY_ID}`,
    )
  })

  it('names what it was loading when the API cannot be reached', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    expect(await messageOf(requestEvent({ ...opts, fetchImpl }))).toMatch(/^Loading the text: couldn't reach the API/)
  })
})

describe('requestTrip (one trip of the owner list)', () => {
  const opts = { apiBase: 'https://api.example.com', token: 'tok-1', tripId: 'lisbon-dec-2026' }
  const HELD: OwnerTrip = {
    tripId: 'lisbon-dec-2026',
    name: 'Lisbon',
    startedAt: '2026-12-18T09:00:00.000Z',
    endedAt: null,
    status: 'live',
    withheld: 'held',
    holdReleasedAt: null,
  }
  const answer = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }))

  it('GETs /v1/trips/<id> with the bearer, past the browser cache, and returns the trip', async () => {
    const fetchImpl = answer({ ...HELD, summary: 'never sent' })
    expect(await requestTrip({ ...opts, fetchImpl })).toEqual(HELD)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/trips/lisbon-dec-2026')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1')
  })

  // The key of a reason that the API gains is missing here, which fails the type check.
  const REASONS: Record<Exclude<WithheldReason, 'deleted'>, true> = { hidden: true, held: true }
  it.each([null, ...Object.keys(REASONS)])('reads why friends do not see the trip: %s', async (withheld) => {
    expect((await requestTrip({ ...opts, fetchImpl: answer({ ...HELD, withheld }) })).withheld).toBe(withheld)
  })

  it.each([['another reason', 'embargoed'], ['a deleted trip', 'deleted'], ['no reason', undefined], ['no text', false]])(
    'fails when the answer does not say whether friends see the trip: %s',
    async (_case, withheld) => {
      await expect(requestTrip({ ...opts, fetchImpl: answer({ ...HELD, withheld }) })).rejects.toThrow(
        'Reading the trip failed: the API sent no trip',
      )
    },
  )

  it('fails on an answer that is not a trip, and carries the status of a refusal', async () => {
    await expect(requestTrip({ ...opts, fetchImpl: answer({ name: 'no id' }) })).rejects.toThrow(
      'Reading the trip failed: the API sent no trip',
    )
    const gone = await requestTrip({ ...opts, fetchImpl: answer({ error: 'this trip was deleted' }, 410) }).catch(
      (err: unknown) => err,
    )
    expect((gone as OwnerRequestError).status).toBe(410)
    expect((gone as Error).message).toBe('Reading the trip failed: this trip was deleted')
  })
})

describe('what the site knows of a trip in the owner list', () => {
  const trip = (over: Partial<OwnerTrip>): OwnerTrip => ({
    tripId: 'lisbon-dec-2026',
    name: 'Lisbon',
    startedAt: '2026-12-18T09:00:00.000Z',
    endedAt: null,
    status: 'live',
    withheld: null,
    holdReleasedAt: null,
    ...over,
  })
  const ENDED = { status: 'archived' as const, endedAt: '2026-12-20T09:00:00.000Z' }

  it('lets a trip be deleted once it has ended, and not while it is live or held', () => {
    expect(tripHasEnded(trip({ ...ENDED, withheld: 'hidden' }))).toBe(true)
    expect(tripHasEnded(trip({ ...ENDED }))).toBe(true)
    expect(tripHasEnded(trip({ withheld: 'hidden' }))).toBe(false)
    expect(tripHasEnded(trip({ withheld: 'held' }))).toBe(false)
    // an imported trip is archived from its start; a hold still keeps it
    expect(tripHasEnded(trip({ status: 'archived', withheld: 'held' }))).toBe(false)
  })

  it('says what publishing does to a trip that is held, live or ended', () => {
    expect(publishBody(trip({ withheld: 'held' }))).toBe(
      'It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back.',
    )
    // the API reads a trip that is both hidden and held as hidden
    expect(publishBody(trip({ withheld: 'hidden' }))).toBe('It will show on the site while it is live.')
    expect(publishBody(trip({ ...ENDED, withheld: 'hidden' }))).toBe('It will show on the site.')
  })

  it('covers a live and an ended trip in one text when the page knows nothing about it', () => {
    expect(publishBody(null)).toBe('It will show on the site at once, even if it is still live.')
  })
})

describe('failureOf', () => {
  it.each([
    ['Delete failed: HTTP 502', 'Delete of the trip failed: HTTP 502'],
    ["Delete: couldn't reach the API at X", "Delete of the trip: couldn't reach the API at X"],
    ['No API endpoint configured', 'Delete of the trip: No API endpoint configured'],
  ])('says what the action was about: %s', (message, named) => {
    expect(failureOf(message, 'Delete', 'the trip')).toBe(named)
  })
})

describe('OwnerRequestError', () => {
  it('is the Error a refused trip admin request rejects with, with its status', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":"this trip was deleted"}', { status: 410 }),
    )
    const gone = await requestPublish({
      apiBase: 'https://api.example.com',
      token: 'tok-1',
      tripId: 'sf-jul-2026',
      fetchImpl,
    }).catch((err: unknown) => err)
    expect(gone).toBeInstanceOf(OwnerRequestError)
    expect(gone).toBeInstanceOf(Error)
    expect((gone as OwnerRequestError).status).toBe(410)
    expect((gone as Error).message).toBe('Publish failed: this trip was deleted')
  })
})

describe('saysTripDeleted', () => {
  it.each([
    ['a 410', new OwnerRequestError('Publish failed: this trip was deleted', 410), true],
    ['another refusal', new OwnerRequestError('Publish failed: forbidden', 403), false],
    ['no answer', new Error("Publish: couldn't reach the API at X"), false],
  ])('reads %s', (_case, err, deleted) => {
    expect(saysTripDeleted(err)).toBe(deleted)
  })
})
