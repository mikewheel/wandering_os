import { describe, expect, it } from 'vitest'
import { OPENFREEMAP_STYLES } from '../config'
import {
  BASEMAPS,
  basemapNameOf,
  boundsOf,
  flattenBuildings,
  OSM_RASTER_STYLE,
  styleOf,
} from './basemap'

describe('basemap helpers (shared by the trip map and the atlas)', () => {
  it('reverse-maps a style value to its switcher name', () => {
    expect(basemapNameOf('osm')).toBe('osm')
    expect(basemapNameOf(OPENFREEMAP_STYLES.dark)).toBe('dark')
    expect(basemapNameOf('https://tiles.example/custom.json')).toBe('')
  })

  it('maps a switcher name to a style value; unknown names fall to raster', () => {
    expect(styleOf('osm')).toBe(OSM_RASTER_STYLE)
    expect(styleOf('fiord')).toBe(OPENFREEMAP_STYLES.fiord)
    expect(styleOf('made-up')).toBe(OSM_RASTER_STYLE)
  })

  it('every switcher entry resolves to a style', () => {
    for (const b of BASEMAPS) expect(styleOf(b.name)).toBeTruthy()
  })

  it('boundsOf spans min/max lon/lat', () => {
    expect(
      boundsOf([
        [-122.4, 37.78],
        [-122.5, 37.7],
        [-122.3, 37.8],
      ]),
    ).toEqual([
      [-122.5, 37.7],
      [-122.3, 37.8],
    ])
  })

  it('flattenBuildings removes building-3d when present, quietly otherwise', () => {
    const removed: string[] = []
    flattenBuildings({
      getLayer: (id: string) => (id === 'building-3d' ? {} : undefined),
      removeLayer: (id: string) => removed.push(id),
    })
    expect(removed).toEqual(['building-3d'])
    expect(() =>
      flattenBuildings({
        getLayer: () => undefined,
        removeLayer: () => {
          throw new Error('never called')
        },
      }),
    ).not.toThrow()
    expect(() =>
      flattenBuildings({
        getLayer: () => ({}),
        removeLayer: () => {
          throw new Error('style mid-swap')
        },
      }),
    ).not.toThrow()
  })
})
