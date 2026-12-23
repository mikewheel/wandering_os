import type { LngLatBoundsLike, StyleSpecification } from 'maplibre-gl'
import { OPENFREEMAP_STYLES } from '../config'

/**
 * Basemap plumbing shared by the trip map (MapView) and the atlas homepage
 * (AtlasView) — extracted rather than duplicated when the atlas landed.
 */

/** Keyless raster fallback for when the vector style can't load (PRD §9.1). */
export const OSM_RASTER_STYLE: StyleSpecification = {
  version: 8,
  name: 'osm-raster-fallback',
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution:
        '<a href="https://www.openstreetmap.org/copyright" target="_blank">© OpenStreetMap contributors</a>',
    },
  },
  layers: [
    { id: 'osm-bg', type: 'background', paint: { 'background-color': '#131110' } },
    {
      id: 'osm',
      type: 'raster',
      source: 'osm',
      paint: { 'raster-brightness-max': 0.75, 'raster-saturation': -0.35 },
    },
  ],
}

/** Basemap switcher choices: the OpenFreeMap vector styles + raster fallback. */
export const BASEMAPS: { name: string; label: string }[] = [
  { name: 'liberty', label: 'Liberty' },
  { name: 'bright', label: 'Bright' },
  { name: 'positron', label: 'Positron' },
  { name: 'dark', label: 'Dark' },
  { name: 'fiord', label: 'Fiord' },
  { name: 'osm', label: 'OSM raster' },
]

/** Reverse-map a style value to a switcher name; '' = custom URL override. */
export function basemapNameOf(styleUrl: string): string {
  if (styleUrl === 'osm') return 'osm'
  for (const [name, url] of Object.entries(OPENFREEMAP_STYLES)) {
    if (url === styleUrl) return name
  }
  return ''
}

export function styleOf(name: string): string | StyleSpecification {
  if (name === 'osm') return OSM_RASTER_STYLE
  return OPENFREEMAP_STYLES[name as keyof typeof OPENFREEMAP_STYLES] ?? OSM_RASTER_STYLE
}

/** The slice of the MapLibre map flattenBuildings needs — fakeable in tests. */
export interface LayerMap {
  getLayer(id: string): unknown
  removeLayer(id: string): unknown
}

/**
 * The default liberty style ships a `building-3d` fill-extrusion layer
 * (minzoom 14) that reads as shadowed boxes on the dark page — flatten it.
 * Runs on every style.load so it re-applies after any setStyle.
 */
export function flattenBuildings(map: LayerMap): void {
  try {
    if (map.getLayer('building-3d')) map.removeLayer('building-3d')
  } catch {
    // style mid-swap or layer already gone — nothing to flatten
  }
}

export function boundsOf(coords: [number, number][]): LngLatBoundsLike {
  let [minLon, minLat] = coords[0] ?? [-122.4, 37.78]
  let [maxLon, maxLat] = coords[0] ?? [-122.4, 37.78]
  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon
    if (lon > maxLon) maxLon = lon
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
  }
  return [
    [minLon, minLat],
    [maxLon, maxLat],
  ]
}
