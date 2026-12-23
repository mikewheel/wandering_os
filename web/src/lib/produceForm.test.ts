// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseMultipart } from '../../../services/api/src/multipart'
import { buildDeleteEnvelope, buildEditEnvelope, buildInsertEnvelope, postEvent } from './owner'

/**
 * The website's requests to `POST /v1/produce`, read by the parser the API
 * reads them with. Every other test of owner mode answers from a mock.
 */

const NOW = new Date('2026-07-02T20:00:00.000Z')
const TARGET = { tripId: 'trip-123', targetEventId: '53fcfa39-1c55-8849-962c-2ccb499c5009', now: NOW }

describe('the form the website posts to /v1/produce', () => {
  // Node's own FormData, because jsdom's cannot be turned into a request body.
  beforeEach(() => {
    vi.stubGlobal('location', new URL('https://example.com/'))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    buildInsertEnvelope({
      tripId: 'trip-123',
      text: 'Café, “quoted”\nand a second line',
      before: { t: '2026-07-02T10:00:00.000Z' },
      after: { t: '2026-07-02T11:00:00.000Z' },
      now: NOW,
    }),
    buildEditEnvelope({ ...TARGET, text: 'Corrected caption', place: [-122.4663, 37.7705] }),
    buildDeleteEnvelope(TARGET),
  ])('carries the $type event in the `event` field, and no file', async (envelope) => {
    let form: FormData | undefined
    const fetchImpl: typeof fetch = async (_url, init) => {
      form = init?.body as FormData
      return new Response('{"duplicate":false}', { status: 202 })
    }
    await postEvent({ apiBase: 'https://api.example.com', token: 't', envelope, fetchImpl })

    const wire = new Response(form)
    const body = Buffer.from(await wire.arrayBuffer())
    const { fields, file } = await parseMultipart(wire.headers.get('content-type')!, body, 4 * 1024 * 1024)
    expect(file).toBeUndefined()
    expect(Object.keys(fields)).toEqual(['event'])
    expect(JSON.parse(fields.event!)).toEqual(envelope)
  })
})
