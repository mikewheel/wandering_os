import { describe, expect, it } from 'vitest'
import type { Ev, TripData } from '../types'
import { assetUrl, resolveTripAssets } from './media'

const TRIP_BASE = '/trips/jp-2026/'

describe('assetUrl', () => {
  it('puts a relative path under the trip directory', () => {
    expect(assetUrl(TRIP_BASE, 'assets/e1.jpg')).toBe('/trips/jp-2026/assets/e1.jpg')
    expect(assetUrl('/fixtures/sf-archived/', 'assets/e1.thumb.jpg')).toBe(
      '/fixtures/sf-archived/assets/e1.thumb.jpg',
    )
  })

  it('keeps a URL that has a scheme', () => {
    const remote = 'https://picsum.photos/seed/wos/1600/1200'
    expect(assetUrl(TRIP_BASE, remote)).toBe(remote)
    expect(assetUrl(TRIP_BASE, 'HTTPS://picsum.photos/x')).toBe('HTTPS://picsum.photos/x')
    expect(assetUrl(TRIP_BASE, 'data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBe(
      'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    )
  })

  it('keeps a path that starts at the site root', () => {
    expect(assetUrl(TRIP_BASE, '/atlas/assets/e1.jpg')).toBe('/atlas/assets/e1.jpg')
    expect(assetUrl(TRIP_BASE, '//cdn.example/e1.jpg')).toBe('//cdn.example/e1.jpg')
  })

  it('treats a colon after the first path segment as part of a relative path', () => {
    expect(assetUrl(TRIP_BASE, 'assets/12:30.jpg')).toBe('/trips/jp-2026/assets/12:30.jpg')
  })
})

const ev = (id: string, asset: Ev['asset'] = null): Ev => ({
  id,
  type: asset ? 'photo' : 'note',
  t: '2026-07-02T18:00:00.000Z',
  text: null,
  coords: null,
  asset,
  replyTo: null,
})

const tripWith = (events: Ev[]): TripData => ({
  trip: {
    id: 'jp-2026',
    name: 'Japan · Jul 2026',
    startedAt: '2026-07-02T17:00:00.000Z',
    endedAt: null,
    summary: '',
    status: 'live',
    stats: { km: 1.2, days: 1, events: events.length },
  },
  route: { type: 'LineString', coordinates: [[-122.4, 37.78]] },
  stays: [],
  events,
})

describe('resolveTripAssets', () => {
  it('makes asset.src and asset.thumb absolute', () => {
    const data = tripWith([
      ev('e1', { src: 'assets/e1.jpg', thumb: 'assets/e1.thumb.jpg', w: 1600, h: 1200 }),
    ])
    expect(resolveTripAssets(data, TRIP_BASE).events[0]!.asset).toEqual({
      src: '/trips/jp-2026/assets/e1.jpg',
      thumb: '/trips/jp-2026/assets/e1.thumb.jpg',
      w: 1600,
      h: 1200,
    })
  })

  it('keeps asset URLs that are already absolute', () => {
    const asset = {
      src: 'https://picsum.photos/seed/wos/1600/1200',
      thumb: 'https://picsum.photos/seed/wos/320/240',
      w: 1600,
      h: 1200,
    }
    expect(resolveTripAssets(tripWith([ev('e1', asset)]), TRIP_BASE).events[0]!.asset).toEqual(asset)
  })

  it('leaves events without assets alone', () => {
    const data = tripWith([
      ev('e1'),
      ev('e2', { src: 'assets/e2.jpg', thumb: 'assets/e2.thumb.jpg', w: 800, h: 600 }),
      ev('e3'),
    ])
    const resolved = resolveTripAssets(data, TRIP_BASE)
    expect(resolved.events.map((e) => e.id)).toEqual(['e1', 'e2', 'e3'])
    expect(resolved.events[0]).toEqual(ev('e1'))
    expect(resolved.events[2]).toEqual(ev('e3'))
  })

  it('keeps the trip, route and stays', () => {
    const data = tripWith([ev('e1')])
    const resolved = resolveTripAssets(data, TRIP_BASE)
    expect(resolved.trip).toEqual(data.trip)
    expect(resolved.route).toEqual(data.route)
    expect(resolved.stays).toEqual(data.stays)
  })

  it('returns a copy and leaves its input unchanged', () => {
    const data = tripWith([
      ev('e1', { src: 'assets/e1.jpg', thumb: 'assets/e1.thumb.jpg', w: 1600, h: 1200 }),
    ])
    const before = structuredClone(data)
    resolveTripAssets(data, TRIP_BASE)
    expect(data).toEqual(before)
  })
})
