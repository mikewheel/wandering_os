import { describe, expect, it, vi } from 'vitest'
import {
  fixtureTripLinks,
  loadTripLinks,
  publishedTripLinks,
  type TripLink,
} from './tripIndex'

const publishedIndex = {
  trips: [
    {
      id: 'jp-2026',
      name: 'Japan · Jul 2026',
      startedAt: '2026-07-01T09:00:00.000Z',
      endedAt: null,
      status: 'live',
    },
    {
      id: 'sf-2026',
      name: 'SF · Jun 2026',
      startedAt: '2026-06-20T09:00:00.000Z',
      endedAt: '2026-06-26T18:00:00.000Z',
      status: 'archived',
    },
  ],
}

const LIVE_NOW = Date.parse('2026-07-01T10:00:00.000Z')

const fixturesIndex = {
  trips: [
    { path: 'fixtures/sf-archived', name: 'SF · Jun 2026 (fixture)', status: 'archived' },
    { path: 'fixtures/sf-live', name: 'SF · Jul 2026 (fixture)', status: 'live' },
  ],
}

describe('publishedTripLinks', () => {
  it('does not call a trip live after 6 hours of silence', () => {
    const [jp] = publishedIndex.trips
    const statusAt = (now: string, over: object = {}) =>
      publishedTripLinks({ trips: [{ ...jp, ...over }] }, Date.parse(now))[0]!.status
    expect(statusAt('2026-07-01T14:00:00.000Z')).toBe('live')
    expect(statusAt('2026-07-03T14:00:00.000Z')).toBe('archived')
    expect(
      statusAt('2026-07-03T14:00:00.000Z', { lastEventAt: '2026-07-03T13:00:00.000Z' }),
    ).toBe('live')
  })

  it('maps the publisher index onto switcher links under trips/<id>', () => {
    expect(publishedTripLinks(publishedIndex, LIVE_NOW)).toEqual<TripLink[]>([
      {
        path: 'trips/jp-2026',
        name: 'Japan · Jul 2026',
        status: 'live',
        startedAt: '2026-07-01T09:00:00.000Z',
        endedAt: null,
      },
      {
        path: 'trips/sf-2026',
        name: 'SF · Jun 2026',
        status: 'archived',
        startedAt: '2026-06-20T09:00:00.000Z',
        endedAt: '2026-06-26T18:00:00.000Z',
      },
    ])
  })

  it('drops malformed rows and never copies unexpected fields', () => {
    const links = publishedTripLinks({
      trips: [
        { id: 'ok', name: 'Ok', startedAt: '2026-07-01T09:00:00.000Z', endedAt: null, status: 'live', deviceId: 'leak' },
        { id: '', name: 'no id' },
        { name: 'no id at all' },
        42,
      ],
    }, LIVE_NOW)
    expect(links).toHaveLength(1)
    expect(links[0]).toEqual({
      path: 'trips/ok',
      name: 'Ok',
      status: 'live',
      startedAt: '2026-07-01T09:00:00.000Z',
      endedAt: null,
    })
    expect(JSON.stringify(links)).not.toContain('deviceId')
  })

  it('returns [] for junk documents', () => {
    expect(publishedTripLinks(null)).toEqual([])
    expect(publishedTripLinks('nope')).toEqual([])
    expect(publishedTripLinks({ trips: 'nope' })).toEqual([])
  })
})

describe('fixtureTripLinks', () => {
  it('parses the committed fixtures shape', () => {
    expect(fixtureTripLinks(fixturesIndex).map((t) => t.path)).toEqual([
      'fixtures/sf-archived',
      'fixtures/sf-live',
    ])
    expect(fixtureTripLinks(fixturesIndex)[1]!.status).toBe('live')
  })

  it('tolerates absence and junk', () => {
    expect(fixtureTripLinks(null)).toEqual([])
    expect(fixtureTripLinks({ trips: [{ path: '', name: 'x' }] })).toEqual([])
  })
})

describe('loadTripLinks', () => {
  const jsonResponse = (body: unknown) =>
    ({ ok: true, json: async () => body }) as Response

  /** Answers `trips/index.json` with `published` (404 without one), and `fixtures/index.json` with the sample trips. */
  const serve = (published?: unknown) =>
    vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith('fixtures/index.json')
        ? jsonResponse(fixturesIndex)
        : published === undefined
          ? ({ ok: false } as Response)
          : jsonResponse(published),
    ) as unknown as typeof fetch

  it('lists the published trips, without the sample trips', async () => {
    const fetchFn = serve(publishedIndex)
    const links = await loadTripLinks('/', 'fixtures/sf-archived', fetchFn)
    expect(links.map((t) => t.path)).toEqual(['trips/jp-2026', 'trips/sf-2026'])
    expect(vi.mocked(fetchFn).mock.calls).toEqual([['/trips/index.json']])
  })

  it("lists the sample trips on a sample trip's page when no trip is published", async () => {
    const samples = ['fixtures/sf-archived', 'fixtures/sf-live']
    const page = 'fixtures/sf-live'
    expect((await loadTripLinks('/', page, serve())).map((t) => t.path)).toEqual(samples)
    expect((await loadTripLinks('/', page, serve({ trips: [] }))).map((t) => t.path)).toEqual(samples)
  })

  it.each<[string, () => Promise<Response>]>([
    ['the request fails', async () => Promise.reject(new TypeError('Load failed'))],
    ['the server answers 503', async () => new Response('', { status: 503 })],
    ['the answer is cut off', async () => new Response('{"trips":[{"id":"jp')],
  ])("lists no sample trip on a published trip's page when %s", async (_, answer) => {
    const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith('fixtures/index.json') ? jsonResponse(fixturesIndex) : answer(),
    ) as unknown as typeof fetch
    expect(await loadTripLinks('/', 'trips/jp-2026', fetchFn)).toEqual([])
    expect(vi.mocked(fetchFn).mock.calls).toEqual([['/trips/index.json']])
  })

  it('returns [] when both fetches fail outright', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    await expect(loadTripLinks('/', 'fixtures/sf-archived', fetchFn)).resolves.toEqual([])
  })
})
