import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewerConfig } from '../config'
import { parseAtlasData, type AtlasStrayEntry } from '../lib/atlas'
import { AtlasView, strayPopupContent } from './AtlasView'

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
