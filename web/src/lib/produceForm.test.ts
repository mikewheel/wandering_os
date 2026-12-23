// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseMultipart } from '../../../services/api/src/multipart'
import {
  buildDeleteEnvelope,
  buildEditEnvelope,
  buildInsertEnvelope,
  buildTripDeleteEnvelope,
  postEvent,
} from './owner'

/** The website's requests to `POST /v1/produce`, read by the parser the API reads them with. */

const NOW = new Date('2026-07-02T20:00:00.000Z')
const TARGET = { tripId: 'trip-123', targetEventId: '53fcfa39-1c55-8849-962c-2ccb499c5009', now: NOW }
/** An event outside every trip. */
const STRAY = { ...TARGET, tripId: null }

/** What the API reads from a form as the browser sends it. */
async function readByApi(form: FormData | undefined) {
  const wire = new Response(form)
  const body = Buffer.from(await wire.arrayBuffer())
  return parseMultipart(wire.headers.get('content-type')!, body, 4 * 1024 * 1024)
}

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
    buildEditEnvelope({ ...STRAY, text: 'Corrected note' }),
    buildDeleteEnvelope(STRAY),
    buildTripDeleteEnvelope({ tripId: 'trip-123', now: NOW }),
  ])('carries the $type event of trip $tripId in the `event` field, and no file', async (envelope) => {
    let form: FormData | undefined
    const fetchImpl: typeof fetch = async (_url, init) => {
      form = init?.body as FormData
      return new Response('{"duplicate":false}', { status: 202 })
    }
    await postEvent({ apiBase: 'https://api.example.com', token: 't', envelope, fetchImpl })

    const { fields, file } = await readByApi(form)
    expect(file).toBeUndefined()
    expect(Object.keys(fields)).toEqual(['event'])
    expect(JSON.parse(fields.event!)).toEqual(envelope)
  })

  it('could not carry the event as a Blob, which the API reads as the attachment', async () => {
    const form = new FormData()
    form.append('event', new Blob([JSON.stringify(buildDeleteEnvelope(TARGET))], { type: 'application/json' }))
    const { fields, file } = await readByApi(form)
    expect(fields.event).toBeUndefined()
    expect(file).toBeDefined()
  })
})
