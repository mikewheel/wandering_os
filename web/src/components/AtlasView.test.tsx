import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewerConfig } from '../config'
import { parseAtlasData, type AtlasStrayEntry } from '../lib/atlas'
import { AtlasView, strayPopupContent } from './AtlasView'
import { OWNER_TOKEN_KEY } from './OwnerMode'
import { OWNER_LIST_POLL_MS } from './OwnerTripList'

// jsdom has no WebGL: the map fails to start, as it does in such a browser,
// and the side panel renders on its own.
vi.mock('../lib/maplibre', () => {
  class NoWebGl {
    constructor() {
      throw new Error('WebGL is not available')
    }
  }
  return { maplibregl: { Map: NoWebGl, Marker: NoWebGl, Popup: NoWebGl, NavigationControl: NoWebGl } }
})

const CONFIG: ViewerConfig = {
  mode: 'atlas',
  styleUrl: 'osm',
  apiBase: '',
  mcpUrl: '',
  tripPath: 'fixtures/sf-archived',
}

const ATLAS = {
  schema: 'atlas.v1',
  generatedAt: '2026-07-06T12:00:00.000Z',
  trips: [],
  strays: [
    {
      eventId: 'n1',
      type: 'note',
      t: '2026-06-14T18:22:00.000Z',
      coords: [-122.27, 37.8],
      text: 'Oakland ferry dock',
      asset: null,
      thumb: null,
    },
    {
      eventId: 'p1',
      type: 'photo',
      t: '2026-06-20T19:05:00.000Z',
      coords: [-122.48, 37.83],
      text: 'Bridge errand. Fog won.',
      asset: 'assets/p1.jpg',
      thumb: 'assets/p1.thumb.jpg',
    },
    {
      eventId: 'a1',
      type: 'audio',
      t: '2026-06-28T04:40:00.000Z',
      coords: null,
      text: 'Sound of rain',
      asset: null,
      thumb: null,
      media: { kind: 'audio', src: 'assets/a1.m4a', durationSec: 10.7 },
    },
    {
      eventId: 'v1',
      type: 'video',
      t: '2026-06-29T04:40:00.000Z',
      coords: [-122.39, 37.79],
      text: 'Ferry leaving',
      asset: 'assets/v1.jpg',
      thumb: 'assets/v1.thumb.jpg',
      media: { kind: 'video', src: 'assets/v1.mp4', durationSec: 42, w: 1280, h: 720 },
    },
  ],
}

const strays = parseAtlasData(ATLAS).strays
const stray = (id: string): AtlasStrayEntry => strays.find((s) => s.eventId === id)!

describe('AtlasView stray list', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/atlas/data.json'
          ? ({ ok: true, status: 200, json: async () => ATLAS } as unknown as Response)
          : ({ ok: false, status: 404 } as unknown as Response),
      ),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('gives a stray voice note and a stray video a player under their row', async () => {
    render(<AtlasView config={CONFIG} />)
    await screen.findByText('Sound of rain')

    const voiceNote = screen.getByLabelText('Voice note: Sound of rain')
    expect(voiceNote.tagName).toBe('AUDIO')
    expect(voiceNote.hasAttribute('controls')).toBe(true)
    expect(voiceNote.getAttribute('src')).toBe('/atlas/assets/a1.m4a')
    expect(voiceNote.getAttribute('preload')).toBe('none')

    const video = screen.getByLabelText('Video: Ferry leaving')
    expect(video.tagName).toBe('VIDEO')
    expect(video.getAttribute('src')).toBe('/atlas/assets/v1.mp4')
    expect(video.getAttribute('poster')).toBe('/atlas/assets/v1.thumb.jpg')
    expect(video.getAttribute('preload')).toBe('none')

    // a row is a button, which may not hold controls: the player sits beside it
    expect(voiceNote.closest('button, .atlas-stray-row')).toBeNull()
    expect(video.closest('button, .atlas-stray-row')).toBeNull()
    expect(document.querySelectorAll('audio, video')).toHaveLength(2)
  })

  it('lists the strays beside a message in place of the map when the map cannot start', async () => {
    render(<AtlasView config={CONFIG} />)

    expect(await screen.findByText(/^Map unavailable in this browser/)).toBeTruthy()
    expect(screen.queryByLabelText('Basemap style')).toBeNull()
    expect(screen.getByText('Oakland ferry dock')).toBeTruthy()
  })

  it('shows the length of a stray recording in its row', async () => {
    render(<AtlasView config={CONFIG} />)
    expect((await screen.findByText(/^Audio · 0:11 · /)).textContent).toMatch(/no location$/)
    expect(screen.getByText(/^Video · 0:42 · /)).toBeTruthy()
    expect(screen.getByText(/^Note · /)).toBeTruthy()
  })
})

/**
 * The browser storage the owner token is kept in. Node 25 and later define
 * their own `localStorage`, which hides jsdom's, so each test gets this one.
 */
function memoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  }
}

describe('AtlasView without a map of trips', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not say that nothing is published, because the request may have failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Load failed'))))
    render(<AtlasView config={CONFIG} />)

    const text = (await screen.findByRole('alert')).textContent
    expect(text).toContain("Couldn't load the trips. Reload the page to try again.")
    expect(text).toContain('If none is published yet, try')
  })
})

describe('AtlasView owner mode', () => {
  const API = 'https://api.example.com'
  const OWNER_CONFIG: ViewerConfig = { ...CONFIG, apiBase: API }
  const HELD = {
    tripId: 'lisbon-dec-2026',
    name: 'Lisbon',
    startedAt: '2026-12-18T09:00:00.000Z',
    endedAt: null,
    status: 'live',
    withheld: 'held',
    holdReleasedAt: null,
  }
  /** What `atlas/data.json` holds. */
  let atlasBody: object
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/atlas/data.json') return { ok: true, status: 200, json: async () => atlasBody } as unknown as Response
    if (url === `${API}/v1/trips`) return new Response(JSON.stringify({ trips: [HELD] }), { status: 200 })
    return { ok: false, status: 404 } as unknown as Response
  })
  const apiCalls = () => fetchMock.mock.calls.filter(([url]) => url.startsWith(API))
  const ownerList = () => screen.queryByRole('region', { name: 'Hidden and held trips' })

  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
    atlasBody = ATLAS
    fetchMock.mockClear()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows a visitor the owner gear, and asks the API for nothing', async () => {
    render(<AtlasView config={OWNER_CONFIG} />)
    await screen.findByText('Oakland ferry dock')

    expect(screen.getByRole('button', { name: 'Owner mode' })).toBeTruthy()
    expect(ownerList()).toBeNull()
    expect(apiCalls()).toEqual([])
  })

  it('lists the hidden and held trips for the owner under the map, ahead of the side panel', async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
    render(<AtlasView config={OWNER_CONFIG} />)

    const owner = await screen.findByRole('region', { name: 'Hidden and held trips' })
    expect(within(owner).getByRole('link', { name: 'Lisbon' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Owner mode (on)' })).toBeTruthy()
    const map = screen.getByRole('region', { name: 'World map' })
    expect(map.compareDocumentPosition(owner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(owner.compareDocumentPosition(screen.getByRole('complementary')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(apiCalls()).toHaveLength(1)
  })

  it('asks for the list once the owner saves a token in the gear, and drops it on Sign out', async () => {
    render(<AtlasView config={OWNER_CONFIG} />)
    await screen.findByText('Oakland ferry dock')

    fireEvent.click(screen.getByRole('button', { name: 'Owner mode' }))
    expect(screen.getByText('Lists the hidden and held trips on this page, with Re-publish.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: 'owner-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('region', { name: 'Hidden and held trips' })).toBeTruthy()
    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe('owner-secret')

    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(ownerList()).toBeNull()
    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBeNull()
    expect(apiCalls()).toHaveLength(1)
  })

  it('asks for no list on a page without an API address', async () => {
    localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
    render(<AtlasView config={CONFIG} />)
    await screen.findByText('Oakland ferry dock')

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/atlas/data.json'])
    expect(ownerList()).toBeNull()
  })

  describe('as time passes', () => {
    const LIVE_TRIP = {
      id: 'lisbon-dec-2026',
      name: 'Lisbon',
      status: 'live',
      startedAt: '2026-12-18T09:00:00.000Z',
      endedAt: null,
      lastEventAt: '2026-12-20T11:58:00.000Z',
      bbox: null,
      route: null,
      counts: { events: 12, photos: 3 },
    }
    /** Moves the clock on and lets the requests it sets off settle. */
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
    const listCalls = () => apiCalls().filter(([url]) => url === `${API}/v1/trips`)

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'))
      localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('asks for the list again every 30 s while a trip on the atlas is live', async () => {
      atlasBody = { ...ATLAS, trips: [LIVE_TRIP] }
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await advance(0)
      expect(ownerList()).not.toBeNull()
      expect(listCalls()).toHaveLength(1)

      await advance(OWNER_LIST_POLL_MS)
      expect(listCalls()).toHaveLength(2)
      await advance(OWNER_LIST_POLL_MS)
      expect(listCalls()).toHaveLength(3)
    })

    it('asks for the list once while no trip on the atlas is live', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await advance(0)
      expect(ownerList()).not.toBeNull()

      await advance(3 * OWNER_LIST_POLL_MS)
      expect(listCalls()).toHaveLength(1)
    })
  })
})

describe('strayPopupContent', () => {
  it('plays a stray voice note in its popup', () => {
    const root = strayPopupContent(stray('a1'), '/atlas/')
    const player = root.querySelector('audio')!
    expect(player.getAttribute('aria-label')).toBe('Voice note: Sound of rain')
    expect(player.hasAttribute('controls')).toBe(true)
    expect(player.getAttribute('src')).toBe('/atlas/assets/a1.m4a')
    expect(player.getAttribute('preload')).toBe('metadata')
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('Sound of rain')
  })

  it('plays a stray video in its popup, behind its thumbnail', () => {
    const root = strayPopupContent(stray('v1'), '/atlas/')
    const player = root.querySelector('video')!
    expect(player.getAttribute('aria-label')).toBe('Video: Ferry leaving')
    expect(player.hasAttribute('controls')).toBe(true)
    expect(player.hasAttribute('playsinline')).toBe(true)
    expect(player.getAttribute('src')).toBe('/atlas/assets/v1.mp4')
    expect(player.getAttribute('poster')).toBe('/atlas/assets/v1.thumb.jpg')
    expect(player.getAttribute('preload')).toBe('none')
    expect(player.getAttribute('width')).toBe('1280')
    expect(player.getAttribute('height')).toBe('720')
    expect(root.querySelector('img')).toBeNull()
  })

  it('shows a stray photo as its thumbnail, and a note as text', () => {
    const photo = strayPopupContent(stray('p1'), '/atlas/')
    expect(photo.querySelector('img')!.getAttribute('src')).toBe('/atlas/assets/p1.thumb.jpg')
    expect(photo.querySelector('audio, video')).toBeNull()
    const note = strayPopupContent(stray('n1'), '/atlas/')
    expect(note.querySelector('img, audio, video')).toBeNull()
    expect(note.textContent).toContain('Oakland ferry dock')
  })
})
