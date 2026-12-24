import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ViewerConfig } from '../config'
import { parseAtlasData, type AtlasStrayEntry } from '../lib/atlas'
import { formatDayTime } from '../lib/format'
import { OVERLAY_TTL_MS, REFETCH_DELAYS_MS } from '../lib/ownerChanges'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import { AtlasView, refreshStrayPopup, strayPopupContent } from './AtlasView'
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
    expect(
      screen.getByText('Lists the hidden and held trips on this page, and unlocks Edit and Delete on the stray captures.'),
    ).toBeTruthy()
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

describe('AtlasView owner mode: strays', () => {
  const API = 'https://api.example.com'
  const OWNER_CONFIG: ViewerConfig = { ...CONFIG, apiBase: API }
  /** The note's whole text, longer than the 200 characters the atlas keeps. */
  const FULL_TEXT = `${'Oakland ferry dock at dusk, with gulls on every post. '.repeat(5)}The end.`
  const LONG_ATLAS = {
    ...ATLAS,
    strays: ATLAS.strays.map((s) => (s.eventId === 'n1' ? { ...s, text: FULL_TEXT.slice(0, 200) } : s)),
  }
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
  /** What `atlas/data.json` holds. */
  let atlasBody: object
  /** The API's next answer to an event, which the test gives. */
  let heldAnswer: Promise<Response> | null = null
  const holdAnswer = () => {
    let respond!: (res: Response) => void
    heldAnswer = new Promise((resolve) => (respond = resolve))
    return (status: number) => act(async () => respond(new Response('{"duplicate":false}', { status })))
  }
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/atlas/data.json') return { ok: true, status: 200, json: async () => atlasBody } as unknown as Response
    if (url === `${API}/v1/trips`) return new Response(JSON.stringify({ trips: [] }), { status: 200 })
    if (url === `${API}/v1/events/n1`) {
      const answer = { eventId: 'n1', tripId: null, type: 'note', text: FULL_TEXT, edited: false, deleted: false }
      return new Response(JSON.stringify(answer), { status: 200 })
    }
    if (url === `${API}/v1/produce`) {
      const held = heldAnswer
      heldAnswer = null
      return held ?? new Response(JSON.stringify({ duplicate: false }), { status: 202 })
    }
    return { ok: false, status: 404 } as unknown as Response
  })
  const strayList = () => screen.getByRole('region', { name: 'Stray captures' })
  const rowOf = (eventId: string) => strayList().querySelector<HTMLElement>(`li[data-event-id="${eventId}"]`)
  const ownerButtons = (eventId: string) =>
    within(within(rowOf(eventId)!).getByRole('group', { name: 'Owner actions' }))
      .getAllByRole('button')
      .map((b) => b.textContent)
  const facts = () => document.querySelector('.trip-facts')!.textContent
  const sentEnvelope = () => sentEvent(fetchMock.mock.calls.find(([url]) => url === `${API}/v1/produce`)?.[1])

  async function renderOwner(config: ViewerConfig = OWNER_CONFIG) {
    localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
    render(<AtlasView config={config} />)
    await screen.findByText('Bridge errand. Fog won.')
  }

  // jsdom has none.
  const scrollIntoView = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
    atlasBody = LONG_ATLAS
    fetchMock.mockClear()
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    scrollIntoView.mockReset()
  })

  it('offers a visitor no Edit or Delete on the strays', async () => {
    render(<AtlasView config={OWNER_CONFIG} />)
    await screen.findByText('Bridge errand. Fog won.')
    expect(within(strayList()).queryByRole('group', { name: 'Owner actions' })).toBeNull()
  })

  it('offers none on a page without an API address', async () => {
    await renderOwner(CONFIG)
    expect(within(strayList()).queryByRole('group', { name: 'Owner actions' })).toBeNull()
  })

  it('offers the owner Edit and Delete on each stray, described by the stray', async () => {
    await renderOwner()

    expect(ownerButtons('n1')).toEqual(['Edit note', 'Delete note'])
    expect(ownerButtons('p1')).toEqual(['Edit caption', 'Delete photo'])
    expect(ownerButtons('a1')).toEqual(['Edit caption', 'Delete voice note'])
    expect(ownerButtons('v1')).toEqual(['Edit caption', 'Delete video'])
    const describedBy = within(rowOf('p1')!).getByRole('button', { name: 'Edit caption' }).getAttribute('aria-describedby')
    expect(document.getElementById(describedBy!)?.textContent).toBe('Bridge errand. Fog won.')
  })

  it('edits a stray from its whole text, and the row shows an excerpt of the new text at once', async () => {
    await renderOwner()
    await act(async () => fireEvent.click(within(rowOf('n1')!).getByRole('button', { name: 'Edit note' })))

    const dialog = screen.getByRole('dialog', { name: 'Edit note' })
    const field = within(dialog).getByRole('textbox', { name: 'Note' }) as HTMLTextAreaElement
    expect(field.value).toBe(FULL_TEXT)
    const edited = `${FULL_TEXT} Written up later.`
    fireEvent.change(field, { target: { value: edited } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))

    expect(sentEnvelope()).toMatchObject({ type: 'event_edit', tripId: null, text: edited })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(rowOf('n1')!).getByText(edited.slice(0, 200))).toBeTruthy()
    expect(within(rowOf('n1')!).getByRole('status').textContent).toBe(
      'Saved. The public homepage shows it within two minutes.',
    )
  })

  async function deleteStray(eventId: string, button: string) {
    fireEvent.click(within(rowOf(eventId)!).getByRole('button', { name: button }))
    waitToConfirm()
    await act(async () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' })))
  }

  it('deletes a stray: its row and its count go at once, and focus moves to the heading', async () => {
    await renderOwner()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    expect(facts()).toBe('0 trips · 4 stray captures')
    await deleteStray('p1', 'Delete photo')

    expect(sentEnvelope()).toMatchObject({ type: 'event_delete', tripId: null, meta: { targetEventId: 'p1' } })
    expect(rowOf('p1')).toBeNull()
    expect(screen.queryByText('Bridge errand. Fog won.')).toBeNull()
    expect(facts()).toBe('0 trips · 3 stray captures')
    const note = within(strayList()).getByText(
      `Deleted: “Bridge errand. Fog won.” · ${formatDayTime(stray('p1').t)}. The public homepage drops it within two minutes.`,
    )
    expect(note.getAttribute('role')).toBe('status')
    expect(document.activeElement).toBe(within(strayList()).getByRole('heading', { name: 'Stray captures' }))
  })

  it('scrolls no further than it takes to show the heading and the line about a delete', async () => {
    await renderOwner()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await deleteStray('p1', 'Delete photo')
    expect(scrollIntoView.mock.contexts).toEqual([
      within(strayList()).getByRole('heading', { name: 'Stray captures' }),
      within(strayList()).getByText(/^Deleted: “Bridge errand/),
    ])
    expect(scrollIntoView.mock.calls).toEqual([[{ block: 'nearest' }], [{ block: 'nearest' }]])
  })

  it("scrolls the line about a delete clear of the app's tab bar, which covers the end of its web view", async () => {
    // The Blog tab: the web view is 758 px high, the bar covers the last 83, and only the root's clientHeight leaves them out.
    const root = document.documentElement
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: Object.assign(new EventTarget(), { height: 758, scale: 1 }) })
    Object.defineProperty(root, 'clientHeight', { configurable: true, value: 675 })
    onTestFinished(() => {
      Reflect.deleteProperty(window, 'visualViewport')
      Reflect.deleteProperty(root, 'clientHeight')
    })
    const padding = () => root.style.getPropertyValue('scroll-padding-bottom')
    const during: string[] = []
    await renderOwner()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    scrollIntoView.mockImplementation(() => during.push(padding()))
    await deleteStray('p1', 'Delete photo')
    expect(during).toEqual(['83px', '83px'])
    expect(padding()).toBe('')
  })

  describe('a dialog closed while its request runs', () => {
    const heading = () => within(strayList()).getByRole('heading', { name: 'Stray captures' })
    /** The line under the heading. */
    const line = () => within(strayList()).getAllByRole('status').find((el) => el.closest('li') === null)!.textContent
    const button = (eventId: string, name: string) => within(rowOf(eventId)!).getByRole('button', { name })
    const closeDialog = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('alertdialog')).toBeNull()
    }
    /** Saves another text for the note. */
    const saveNote = async (text: string) => {
      await act(async () => fireEvent.click(button('n1', 'Edit note')))
      fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: text } })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
    }
    const NAME = `“Bridge errand. Fog won.” · ${formatDayTime(stray('p1').t)}`

    beforeEach(async () => {
      await renderOwner()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    it('says under the heading what is saved, and that it is, as the row does', async () => {
      const answer = holdAnswer()
      await saveNote('Gulls on every post.')
      closeDialog()
      expect(line()).toMatch(/^Saving “Oakland ferry dock at dusk, .+” · .+…$/)
      expect(within(rowOf('n1')!).queryByText('Gulls on every post.')).toBeNull()

      await answer(202)
      expect(line()).toMatch(/^Saved: “Oakland .+” · .+\. The public homepage shows it within two minutes\.$/)
      expect(within(rowOf('n1')!).getByText('Gulls on every post.')).toBeTruthy()
      expect(within(rowOf('n1')!).getByRole('status').textContent).toBe(
        'Saved. The public homepage shows it within two minutes.',
      )
    })

    it.each([
      ['on the heading, when the button of the stray had it', () => {}, heading],
      ['where the owner has moved it', () => button('n1', 'Edit note').focus(), () => button('n1', 'Edit note')],
      [
        'nowhere, when a tap on the page had taken it off the button',
        () => act(() => (document.activeElement as HTMLElement).blur()),
        () => document.body,
      ],
    ])('deletes the stray, and the focus is then %s', async (_case, move, focused) => {
      const answer = holdAnswer()
      await deleteStray('p1', 'Delete photo')
      closeDialog()
      expect(document.activeElement).toBe(button('p1', 'Delete photo'))
      expect(line()).toBe(`Deleting ${NAME}…`)
      move()
      await answer(202)
      expect(rowOf('p1')).toBeNull()
      expect(line()).toBe(`Deleted: ${NAME}. The public homepage drops it within two minutes.`)
      expect(document.activeElement).toBe(focused())
    })

    it('leaves the focus off the page when an edit goes through after a tap on the page', async () => {
      const answer = holdAnswer()
      await saveNote('Gulls on every post.')
      closeDialog()
      act(() => (document.activeElement as HTMLElement).blur())
      await answer(202)
      expect(within(rowOf('n1')!).getByText('Gulls on every post.')).toBeTruthy()
      expect(document.activeElement).toBe(document.body)
    })

    it('says why it failed until the dialog shows again, beside what became of the change before', async () => {
      await deleteStray('a1', 'Delete voice note')
      const answer = holdAnswer()
      await deleteStray('p1', 'Delete photo')
      closeDialog()
      await answer(503)
      const [failed, before] = line()!.split('\n')
      expect(failed).toBe(`Delete of ${NAME} failed: HTTP 503 from the server. Trying again is safe.`)
      expect(before).toMatch(/^Deleted: “Sound of rain”/)

      fireEvent.click(button('p1', 'Delete photo'))
      expect(screen.getByRole('alert').textContent).toMatch(/^Delete failed: HTTP 503/)
      expect(line()).toBe(before)
    })

    it('reads the atlas again after a lost answer, and drops the failure once the atlas has the edit', async () => {
      const answer = holdAnswer()
      await saveNote('Gulls on every post.')
      closeDialog()
      await answer(503)
      expect(line()).toMatch(/^Edit of /)
      const strays = LONG_ATLAS.strays.map((s) => (s.eventId === 'n1' ? { ...s, text: 'Gulls on every post.' } : s))
      atlasBody = { ...LONG_ATLAS, strays }
      await act(() => vi.advanceTimersByTimeAsync(REFETCH_DELAYS_MS[0]!))
      expect(within(rowOf('n1')!).getByText('Gulls on every post.')).toBeTruthy()
      expect(line()).toBe('')
    })

    it('says nothing after a sign-out', async () => {
      const answer = holdAnswer()
      await deleteStray('p1', 'Delete photo')
      closeDialog()
      fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
      await answer(503)
      expect(within(strayList()).queryByRole('status')).toBeNull()
      expect(screen.queryByRole('alertdialog')).toBeNull()

      // Signed in again, the owner finds no request that still runs.
      fireEvent.click(screen.getByRole('button', { name: 'Owner mode' }))
      fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: 'owner-secret' } })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
      expect(line()).toBe('')
    })

    it('drops the failure of an edit with its stray', async () => {
      const answer = holdAnswer()
      await saveNote('Gulls on every post.')
      closeDialog()
      await answer(503)
      expect(line()).toMatch(/^Edit of /)
      await deleteStray('n1', 'Delete note')
      expect(line()).toMatch(/^Deleted: “Oakland .+two minutes\.$/)
    })

    it('says in the row that a second edit runs, in place of Saved for the first', async () => {
      await saveNote('Gulls on every post.')
      const row = () => [...rowOf('n1')!.querySelectorAll('.atlas-stray-owner-status')].map((el) => el.textContent)
      expect(row()).toEqual(['Saved. The public homepage shows it within two minutes.'])
      holdAnswer()
      await saveNote('Gulls on most posts.')
      closeDialog()
      expect(row()).toEqual(['', 'Saving…'])
    })
  })

  describe('a question to the bot', () => {
    const QUESTION = { ...ATLAS.strays[0]!, eventId: 'q1', text: '@bot where am I?', t: '2026-06-15T18:22:00.000Z' }
    const REPLY = {
      ...QUESTION,
      eventId: 'b1',
      type: 'bot_reply',
      text: 'On the pier.',
      t: '2026-06-15T18:23:00.000Z',
      coords: null,
      replyTo: 'q1',
    }
    const answered = (trips: object[] = []) => ({ ...LONG_ATLAS, trips, strays: [...LONG_ATLAS.strays, QUESTION, REPLY] })

    it("takes the bot's reply along when it is deleted, from the list and the count", async () => {
      atlasBody = answered()
      await renderOwner()
      expect(facts()).toBe('0 trips · 6 stray captures')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await deleteStray('q1', 'Delete note')
      expect(rowOf('q1')).toBeNull()
      expect(rowOf('b1')).toBeNull()
      expect(facts()).toBe('0 trips · 4 stray captures')
    })

    it("says before a delete that the bot's reply goes too, and says nothing of it for another stray", async () => {
      atlasBody = answered()
      await renderOwner()
      const question = () => screen.getByRole('alertdialog', { name: 'Delete this note?' })
      fireEvent.click(within(rowOf('q1')!).getByRole('button', { name: 'Delete note' }))
      expect(question().textContent).toContain("The bot's reply to it is deleted too.")
      fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
      fireEvent.click(within(rowOf('n1')!).getByRole('button', { name: 'Delete note' }))
      expect(question().textContent).not.toContain('reply')
    })

    it('stays when its reply is deleted', async () => {
      atlasBody = answered()
      await renderOwner()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await deleteStray('b1', 'Delete reply')
      expect(rowOf('b1')).toBeNull()
      expect(rowOf('q1')).not.toBeNull()
    })

    it('comes back with its reply when no atlas shows the delete for three minutes, as one change', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'))
      localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
      atlasBody = answered([LIVE_TRIP])
      render(<AtlasView config={OWNER_CONFIG} />)
      const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
      await advance(0)
      await deleteStray('q1', 'Delete note')
      await advance(OVERLAY_TTL_MS - 30_000)
      expect(rowOf('b1')).toBeNull()
      await advance(60_000)
      expect(rowOf('q1')).not.toBeNull()
      expect(rowOf('b1')).not.toBeNull()
      expect(within(strayList()).getByText('The public homepage does not show 1 change yet. Reload to check.')).toBeTruthy()

      atlasBody = { ...LONG_ATLAS, trips: [LIVE_TRIP] }
      await advance(30_000)
      expect(rowOf('q1')).toBeNull()
      expect(within(strayList()).queryByText(/does not show/)).toBeNull()
    })
  })

  it('names each stray in the line about its delete, so a second delete changes the line', async () => {
    await renderOwner()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await deleteStray('p1', 'Delete photo')
    await deleteStray('a1', 'Delete voice note')

    expect(within(strayList()).getByText(/^Deleted: /).textContent).toBe(
      `Deleted: “Sound of rain” · ${formatDayTime(stray('a1').t)}. The public homepage drops it within two minutes.`,
    )
  })

  describe('while a trip on the atlas is live', () => {
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'))
      localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
      atlasBody = { ...LONG_ATLAS, trips: [LIVE_TRIP] }
    })

    it('keeps a deleted stray off the page while the atlas it reads still lists it', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      fireEvent.click(within(rowOf('p1')!).getByRole('button', { name: 'Delete photo' }))
      const dialog = screen.getByRole('alertdialog', { name: 'Delete this photo?' })
      waitToConfirm()
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' })))
      expect(rowOf('p1')).toBeNull()

      await advance(30_000)
      expect(fetchMock.mock.calls.filter(([url]) => url === '/atlas/data.json').length).toBeGreaterThan(1)
      expect(rowOf('p1')).toBeNull()
      expect(facts()).toBe('1 trip · 3 stray captures')
    })

    it('keeps the newest atlas when an older poll answers after it', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await deleteStray('p1', 'Delete photo')

      // The answer to one poll takes longer than the next poll, which no longer lists the stray.
      const older = atlasBody
      let answerOlder!: (atlas: object) => void
      atlasBody = new Promise<object>((resolve) => (answerOlder = resolve))
      await advance(30_000)
      atlasBody = { ...older, strays: LONG_ATLAS.strays.filter((s) => s.eventId !== 'p1') }
      await advance(30_000)
      expect(rowOf('p1')).toBeNull()

      await act(async () => answerOlder(older))
      expect(rowOf('p1')).toBeNull()
      expect(facts()).toBe('1 trip · 3 stray captures')
    })

    it("shows a newer edit made elsewhere once the atlas has not shown the homepage's for three minutes", async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await act(async () => fireEvent.click(within(rowOf('n1')!).getByRole('button', { name: 'Edit note' })))
      const dialog = screen.getByRole('dialog', { name: 'Edit note' })
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Note' }), { target: { value: 'From the homepage.' } })
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))

      // The phone edits the note again, and the atlas shows the phone's text.
      atlasBody = {
        ...LONG_ATLAS,
        trips: [LIVE_TRIP],
        strays: LONG_ATLAS.strays.map((s) => (s.eventId === 'n1' ? { ...s, text: 'From the phone.' } : s)),
      }
      await advance(OVERLAY_TTL_MS - 30_000)
      expect(within(rowOf('n1')!).getByText('From the homepage.')).toBeTruthy()

      await advance(30_000)
      expect(within(rowOf('n1')!).getByText('From the phone.')).toBeTruthy()
      // The homepage's edit was replaced, so the homepage lacks no change.
      expect(rowStatus('n1')).toBe('')
      expect(strayStatus()).toBe('')
    })

    /** The line under the "Stray captures" heading. */
    const strayStatus = () =>
      within(strayList()).getAllByRole('status').find((line) => line.closest('li') === null)!.textContent
    const rowStatus = (eventId: string) => within(rowOf(eventId)!).getByRole('status').textContent
    const SAVED = 'Saved. The public homepage shows it within two minutes.'
    const NOT_SHOWN = 'The public homepage does not show 1 change yet. Reload to check.'
    const TWO_NOT_SHOWN = 'The public homepage does not show 2 changes yet. Reload to check.'
    /** The atlas once it shows the deletes of these strays. */
    const atlasWithout = (...eventIds: string[]) => ({
      ...LONG_ATLAS,
      trips: [LIVE_TRIP],
      strays: LONG_ATLAS.strays.filter((s) => !eventIds.includes(s.eventId)),
    })

    async function editNote(text: string) {
      await act(async () => fireEvent.click(within(rowOf('n1')!).getByRole('button', { name: 'Edit note' })))
      const dialog = screen.getByRole('dialog', { name: 'Edit note' })
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Note' }), { target: { value: text } })
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    }

    describe('when a poll takes a stray off the page while its request runs', () => {
      const heading = () => within(strayList()).getByRole('heading', { name: 'Stray captures' })
      const send = { delete: () => deleteStray('n1', 'Delete note'), edit: () => editNote('Gulls on every post.') }
      const line = { delete: /^Deleted: “Oakland ferry dock at dusk/, edit: /^Saved: “Oakland ferry dock at dusk/ }

      it.each(['delete', 'edit'] as const)('leaves the page where it is once a closed %s goes through', async (kind) => {
        render(<AtlasView config={OWNER_CONFIG} />)
        await advance(0)
        const answer = holdAnswer()
        await send[kind]()
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        const focus = vi.spyOn(heading(), 'focus')
        atlasBody = atlasWithout('n1')
        await advance(30_000)
        expect(rowOf('n1')).toBeNull()
        // The poll took the button that had the focus.
        expect(document.activeElement).toBe(heading())

        await answer(202)
        expect(strayStatus()).toMatch(line[kind])
        expect(document.activeElement).toBe(heading())
        expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
        expect(scrollIntoView).not.toHaveBeenCalled()
      })

      it.each(['delete', 'edit'] as const)(
        'gives the heading the focus once a closed %s goes through and no control has it, and leaves the page where it is',
        async (kind) => {
          render(<AtlasView config={OWNER_CONFIG} />)
          await advance(0)
          // The dialog of an edit before it was on the screen until the end.
          await editNote('Gulls on the ferry.')
          const answer = holdAnswer()
          await send[kind]()
          fireEvent.click(screen.getByRole('button', { name: 'Close' }))
          // A tap on the page takes the focus off the button.
          act(() => (document.activeElement as HTMLElement).blur())
          const focus = vi.spyOn(heading(), 'focus')
          atlasBody = atlasWithout('n1')
          await advance(30_000)
          expect(rowOf('n1')).toBeNull()
          expect(document.activeElement).toBe(document.body)

          await answer(202)
          expect(document.activeElement).toBe(heading())
          expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
          expect(scrollIntoView).not.toHaveBeenCalled()
        },
      )

      it.each(['delete', 'edit'] as const)(
        'gives the heading the focus, and brings it and the line about the %s into view, when the dialog was on the screen',
        async (kind) => {
          render(<AtlasView config={OWNER_CONFIG} />)
          await advance(0)
          const answer = holdAnswer()
          await send[kind]()
          atlasBody = atlasWithout('n1')
          await advance(30_000)
          expect(rowOf('n1')).toBeNull()

          const seen: string[] = []
          scrollIntoView.mockImplementation(function (this: Element) {
            seen.push(this.textContent!)
          })
          await answer(202)
          expect(document.querySelector('[aria-modal="true"]')).toBeNull()
          expect(document.activeElement).toBe(heading())
          // On a phone the line under the heading can lie below the screen when the heading is on it.
          expect(seen).toEqual(['Stray captures', expect.stringMatching(line[kind])])
        },
      )
    })

    const ENDED_TRIP = { ...LIVE_TRIP, id: 'ended', name: 'Two days in Marin', status: 'archived', endedAt: '2026-06-02T18:00:00.000Z' }
    const editButton = (eventId: string) => within(rowOf(eventId)!).getByRole('button', { name: /^Edit/ })

    it.each([
      ['stray', 'Stray captures', () => editButton('n1'), () => atlasWithout('n1')],
      ['trip', 'Trips', () => screen.getByRole('link', { name: /Two days in Marin/ }), () => atlasWithout()],
      [
        'trip with a card on the map',
        'Trips',
        () => {
          fireEvent.pointerEnter(screen.getByRole('link', { name: /Two days in Marin/ }), { pointerType: 'mouse' })
          return screen.getByTestId('atlas-trip-card')
        },
        () => atlasWithout(),
      ],
    ])('gives the focus to the heading of the list when a poll takes away the %s whose control had it', async (_, list, control, next) => {
      atlasBody = { ...LONG_ATLAS, trips: [LIVE_TRIP, ENDED_TRIP] }
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      const heading = screen.getByRole('heading', { name: list })
      const focus = vi.spyOn(heading, 'focus')
      const focused = control()
      focused.focus()
      await advance(30_000)
      expect(document.activeElement).toBe(focused)

      atlasBody = next()
      await advance(30_000)
      expect(focused.isConnected).toBe(false)
      expect(document.activeElement).toBe(heading)
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
    })

    it.each([
      ['on a control that stays', () => editButton('p1')],
      ['off the page when no control had it', () => document.body],
    ])('leaves the focus %s when a poll takes a stray away', async (_, focused) => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      focused().focus()
      atlasBody = atlasWithout('n1')
      await advance(30_000)
      expect(rowOf('n1')).toBeNull()
      expect(document.activeElement).toBe(focused())
    })

    describe('when the button that opened a dialog has left with its stray', () => {
      const heading = () => within(strayList()).getByRole('heading', { name: 'Stray captures' })
      const leave = async () => {
        atlasBody = atlasWithout('n1')
        await advance(30_000)
        expect(rowOf('n1')).toBeNull()
      }
      const comeBack = async () => {
        atlasBody = atlasWithout()
        await advance(30_000)
        expect(rowOf('n1')).not.toBeNull()
      }
      const pressInRow = (name: string) =>
        act(async () => fireEvent.click(within(rowOf('n1')!).getByRole('button', { name })))
      /** Presses a button of the dialog on the screen. */
      const answerDialog = (name: string) =>
        act(async () => {
          const dialog = document.querySelector<HTMLElement>('[aria-modal="true"]')!
          fireEvent.click(within(dialog).getByRole('button', { name }))
        })
      /** Opens each dialog from the row of the note, and sends its request. */
      const DIALOGS = {
        edit: {
          open: () => pressInRow('Edit note'),
          send: async () => {
            fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: 'Gulls on every post.' } })
            await answerDialog('Save')
          },
        },
        delete: {
          open: () => pressInRow('Delete note'),
          send: async () => {
            waitToConfirm()
            await answerDialog('Delete')
          },
        },
      }

      it.each(['edit', 'delete'] as const)(
        'gives the heading the focus on Cancel in the dialog of the %s once the stray is back',
        async (kind) => {
          render(<AtlasView config={OWNER_CONFIG} />)
          await advance(0)
          await DIALOGS[kind].open()
          await leave()
          expect(within(screen.getByRole('dialog')).getByText('This event is no longer on the page.')).toBeTruthy()
          await comeBack()
          const focus = vi.spyOn(heading(), 'focus')
          await answerDialog('Cancel')
          expect(document.querySelector('[aria-modal="true"]')).toBeNull()
          expect(document.activeElement).toBe(heading())
          // The page stays where the owner had scrolled to.
          expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
          expect(scrollIntoView).not.toHaveBeenCalled()
        },
      )

      it('gives the heading the focus once an edit goes through whose stray is back', async () => {
        render(<AtlasView config={OWNER_CONFIG} />)
        await advance(0)
        await DIALOGS.edit.open()
        await leave()
        await comeBack()
        const focus = vi.spyOn(heading(), 'focus')
        await DIALOGS.edit.send()
        expect(rowStatus('n1')).toBe(SAVED)
        expect(document.querySelector('[aria-modal="true"]')).toBeNull()
        expect(document.activeElement).toBe(heading())
        expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
        expect(scrollIntoView).not.toHaveBeenCalled()
      })

      describe.each(['edit', 'delete'] as const)('the dialog of the %s', (kind) => {
        it.each([
          ['runs', 'gone'],
          ['runs', 'back'],
          ['has just failed', 'gone'],
          ['has just failed', 'back'],
        ] as const)('gives the heading the focus when it is closed while its request %s and the stray is %s', async (request, stray) => {
          render(<AtlasView config={OWNER_CONFIG} />)
          await advance(0)
          const answer = holdAnswer()
          await DIALOGS[kind].open()
          if (stray === 'back') {
            await leave()
            await comeBack()
          }
          await DIALOGS[kind].send()
          if (stray === 'gone') await leave()
          if (request === 'has just failed') await answer(503)
          const focus = vi.spyOn(heading(), 'focus')
          scrollIntoView.mockClear()
          await answerDialog(request === 'runs' ? 'Close' : 'Cancel')
          expect(document.querySelector('[aria-modal="true"]')).toBeNull()
          expect(document.activeElement).toBe(heading())
          expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
          // Without the row, only the line under the heading says how the request goes, so the page scrolls to it.
          expect(scrollIntoView.mock.calls.length > 0).toBe(stray === 'gone')
        })
      })
    })

    it('says so when the atlas has not shown an edit for three minutes, and takes back the Saved line', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await editNote('From the homepage.')
      await advance(OVERLAY_TTL_MS - 30_000)
      expect(rowStatus('n1')).toBe(SAVED)
      expect(strayStatus()).toBe('')

      await advance(30_000)
      expect(within(rowOf('n1')!).queryByText('From the homepage.')).toBeNull()
      expect(rowStatus('n1')).toBe('')
      expect(strayStatus()).toBe(NOT_SHOWN)

      // The next change the API accepts takes the line's place.
      await editNote('Once more.')
      expect(rowStatus('n1')).toBe(SAVED)
      expect(strayStatus()).toBe('')
    })

    it('counts an expired edit no longer once the atlas shows a newer one made on the phone', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await editNote('From the homepage.')
      await advance(OVERLAY_TTL_MS)
      expect(strayStatus()).toBe(NOT_SHOWN)

      atlasBody = {
        ...LONG_ATLAS,
        trips: [LIVE_TRIP],
        strays: LONG_ATLAS.strays.map((s) => (s.eventId === 'n1' ? { ...s, text: 'From the phone.' } : s)),
      }
      await advance(30_000)
      expect(within(rowOf('n1')!).getByText('From the phone.')).toBeTruthy()
      expect(strayStatus()).toBe('')
    })

    it('says so when a deleted stray comes back after three minutes', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await deleteStray('p1', 'Delete photo')
      // The confirm delay puts the delete half a second after the page load, which the polls count from.
      await advance(OVERLAY_TTL_MS)
      expect(rowOf('p1')).toBeNull()
      expect(strayStatus()).toMatch(/^Deleted: /)

      await advance(30_000)
      expect(rowOf('p1')).not.toBeNull()
      expect(strayStatus()).toBe(NOT_SHOWN)
    })

    it('counts changes that expired at different polls together, and counts down as the atlas shows them', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await deleteStray('p1', 'Delete photo')
      await advance(60_000)
      await deleteStray('a1', 'Delete voice note')
      await advance(OVERLAY_TTL_MS - 30_000)
      expect(rowOf('p1')).not.toBeNull()
      expect(rowOf('a1')).toBeNull()
      expect(strayStatus()).toBe(NOT_SHOWN)

      await advance(60_000)
      expect(rowOf('a1')).not.toBeNull()
      expect(strayStatus()).toBe(TWO_NOT_SHOWN)

      atlasBody = atlasWithout('p1')
      await advance(30_000)
      expect(strayStatus()).toBe(NOT_SHOWN)

      atlasBody = atlasWithout('p1', 'a1')
      await advance(30_000)
      expect(strayStatus()).toBe('')
    })

    it('keeps counting an expired change after the owner changes another stray', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await deleteStray('p1', 'Delete photo')
      await advance(OVERLAY_TTL_MS + 30_000)
      expect(strayStatus()).toBe(NOT_SHOWN)

      // The row speaks for an edit.
      await editNote('From the homepage.')
      expect(rowStatus('n1')).toBe(SAVED)
      expect(strayStatus()).toBe(NOT_SHOWN)

      // The line speaks for a delete, until the next change expires.
      await deleteStray('a1', 'Delete voice note')
      expect(strayStatus()).toMatch(/^Deleted: “Sound of rain”/)
      await advance(30_000)
      expect(strayStatus()).toMatch(/^Deleted: “Sound of rain”/)
      atlasBody = atlasWithout('a1')
      await advance(OVERLAY_TTL_MS)
      expect(strayStatus()).toBe(TWO_NOT_SHOWN)
    })

    it('takes the Saved line away once the atlas shows the edit, and says nothing else', async () => {
      render(<AtlasView config={OWNER_CONFIG} />)
      await advance(0)
      await editNote('From the homepage.')
      atlasBody = {
        ...LONG_ATLAS,
        trips: [LIVE_TRIP],
        strays: LONG_ATLAS.strays.map((s) => (s.eventId === 'n1' ? { ...s, text: 'From the homepage.' } : s)),
      }
      await advance(30_000)
      expect(within(rowOf('n1')!).getByText('From the homepage.')).toBeTruthy()
      expect(rowStatus('n1')).toBe('')
      await advance(OVERLAY_TTL_MS)
      expect(strayStatus()).toBe('')
    })
  })
})

describe('strayPopupContent', () => {
  it('ends with an empty slot for the owner buttons', () => {
    const root = strayPopupContent(stray('n1'), '/atlas/')
    const slot = root.lastElementChild!
    expect(slot.className).toBe('atlas-popup-owner')
    expect(slot.childNodes).toHaveLength(0)
  })

  it('keeps the owner buttons out of the part that scrolls, which holds the capture', () => {
    const root = strayPopupContent(stray('v1'), '/atlas/')
    const capture = root.querySelector('.atlas-popup-capture')!
    expect(Array.from(capture.children, (el) => el.className)).toEqual([
      'media-player atlas-popup-media',
      'atlas-popup-text',
      'atlas-popup-meta',
    ])
    expect(capture.nextElementSibling!.className).toBe('atlas-popup-owner')
  })

  it('names the part that scrolls after what the stray is', () => {
    const capture = strayPopupContent(stray('v1'), '/atlas/').querySelector('.atlas-popup-capture')!
    expect(capture.getAttribute('role')).toBe('group')
    expect(capture.getAttribute('aria-label')).toBe('Video')
  })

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

describe('refreshStrayPopup', () => {
  it('shows the new text in place, and keeps the player and the owner slot', () => {
    const root = strayPopupContent(stray('v1'), '/atlas/')
    const player = root.querySelector('video')!
    const slot = root.querySelector('.atlas-popup-owner')!

    refreshStrayPopup(root, { ...stray('v1'), text: 'Ferry leaving Oakland' })
    expect(root.querySelector('.atlas-popup-text')!.textContent).toBe('Ferry leaving Oakland')
    expect(player.getAttribute('aria-label')).toBe('Video: Ferry leaving Oakland')
    expect(root.querySelector('video')).toBe(player)
    expect(root.querySelector('.atlas-popup-owner')).toBe(slot)
  })

  it('adds a text the stray did not have, ahead of the time, and removes one it no longer has', () => {
    const untexted = { ...stray('p1'), text: null }
    const root = strayPopupContent(untexted, '/atlas/')
    expect(root.querySelector('.atlas-popup-text')).toBeNull()

    refreshStrayPopup(root, { ...untexted, text: 'Fog won.' })
    const text = root.querySelector('.atlas-popup-text')!
    expect(text.textContent).toBe('Fog won.')
    expect(text.nextElementSibling!.className).toBe('atlas-popup-meta')
    expect(root.querySelector('img')!.getAttribute('alt')).toBe('Fog won.')

    refreshStrayPopup(root, untexted)
    expect(root.querySelector('.atlas-popup-text')).toBeNull()
    expect(root.querySelector('img')!.getAttribute('alt')).toBe('Photo')
  })
})
