import { maplibregl, type GeoJSONSource, type MLMap } from '../lib/maplibre'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { MAP_STYLE_KEY } from '../config'
import {
  OSM_RASTER_STYLE,
  basemapNameOf,
  boundsOf,
  flattenBuildings,
  styleOf,
} from '../lib/basemap'
import { ROUTE_COLOR, STAY_COLOR, typeColor } from '../lib/colors'
import type { MapPort } from '../lib/mapPort'
import { markerDiff, type ShownMarker } from '../lib/markerDiff'
import type { Ev, LineString, Stay } from '../types'
import { BasemapSwitcher } from './BasemapSwitcher'

// Basemap plumbing (raster fallback, switcher list, flattenBuildings, bounds)
// lives in lib/basemap — shared with the atlas homepage.
export { OSM_RASTER_STYLE } from '../lib/basemap'

const routeFeature = (route: LineString) => ({ type: 'Feature' as const, geometry: route, properties: {} })

const stayPoints = (stays: Stay[]) => ({
  type: 'FeatureCollection' as const,
  features: stays.map((s) => ({
    type: 'Feature' as const,
    geometry: { type: 'Point' as const, coordinates: s.coords },
    properties: { durationMin: s.durationMin },
  })),
})

function addTripLayers(map: MLMap, route: LineString, stays: Stay[]): void {
  if (map.getSource('wos-route')) return
  map.addSource('wos-route', { type: 'geojson', data: routeFeature(route) })
  map.addLayer({
    id: 'wos-route-line',
    type: 'line',
    source: 'wos-route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ROUTE_COLOR, 'line-opacity': 0.8, 'line-width': 3 },
  })
  map.addSource('wos-stays', { type: 'geojson', data: stayPoints(stays) })
  map.addLayer({
    id: 'wos-stays-circle',
    type: 'circle',
    source: 'wos-stays',
    paint: {
      'circle-color': STAY_COLOR,
      'circle-opacity': 0.13,
      'circle-stroke-color': STAY_COLOR,
      'circle-stroke-opacity': 0.4,
      'circle-stroke-width': 1,
      'circle-radius': ['interpolate', ['linear'], ['get', 'durationMin'], 10, 16, 45, 30, 120, 42],
    },
  })
}

export interface MapViewProps {
  route: LineString
  stays: Stay[]
  events: readonly Ev[]
  activeIndex: number
  styleUrl: string
  onMarkerClick: (index: number) => void
  portRef: RefObject<MapPort | null>
  /**
   * The style the map switched to, a URL or `osm` for the raster style: the
   * owner's basemap pick, or the raster fallback when the style cannot load.
   */
  onStyleChange?: (styleUrl: string) => void
}

/**
 * The map pane. Owns the MapLibre instance and the DOM markers; exposes only
 * the tiny MapPort seam to the brush-link hook. If WebGL is unavailable the
 * viewer degrades to card + timeline instead of dying.
 */
export function MapView({
  route,
  stays,
  events,
  activeIndex,
  styleUrl,
  onMarkerClick,
  portRef,
  onStyleChange,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MLMap | null>(null)
  const markersRef = useRef(new Map<string, ShownMarker & { marker: maplibregl.Marker }>())
  // The newest route and stays, for the trip layers a style swap re-adds.
  const tripRef = useRef({ route, stays })
  tripRef.current = { route, stays }
  const [failed, setFailed] = useState(false)
  const [basemap, setBasemap] = useState(() => basemapNameOf(styleUrl))
  const clickRef = useRef(onMarkerClick)
  clickRef.current = onMarkerClick
  const styleChangeRef = useRef(onStyleChange)
  styleChangeRef.current = onStyleChange

  /** User picked a basemap: persist, swap the style; the style.load listener
   *  re-adds the trip sources/layers (DOM markers survive on their own). */
  const onBasemapChange = (name: string) => {
    setBasemap(name)
    try {
      localStorage.setItem(MAP_STYLE_KEY, name)
    } catch {
      // storage blocked (private mode) — the choice just won't persist
    }
    const style = styleOf(name)
    mapRef.current?.setStyle(style)
    onStyleChange?.(typeof style === 'string' ? style : 'osm')
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let map: MLMap
    try {
      map = new maplibregl.Map({
        container,
        style: styleUrl === 'osm' ? OSM_RASTER_STYLE : styleUrl,
        center: route.coordinates[0] ?? [-122.4, 37.78],
        zoom: 13,
        attributionControl: { compact: true },
      })
    } catch {
      setFailed(true)
      return
    }
    mapRef.current = map
    // e2e / debug hook: lets tests assert camera state without WebGL peeking.
    ;(window as unknown as { __wos?: unknown }).__wos = { map }

    map.addControl(
      new maplibregl.NavigationControl({ showCompass: true, visualizePitch: false }),
      'top-right',
    )

    map.fitBounds(boundsOf(route.coordinates), { padding: 56, duration: 0 })

    // Runs on every style.load — initial load AND every switcher setStyle —
    // so the trip layers and the flattened-buildings fix survive style swaps.
    let styleLoaded = false
    let fellBack = styleUrl === 'osm'
    map.on('style.load', () => {
      styleLoaded = true
      flattenBuildings(map)
      addTripLayers(map, tripRef.current.route, tripRef.current.stays)
    })
    // Vector style unreachable (offline / blocked) → swap to raster once.
    map.on('error', () => {
      if (!styleLoaded && !fellBack) {
        fellBack = true
        setBasemap('osm') // reflect the fallback in the switcher; not persisted
        map.setStyle(OSM_RASTER_STYLE)
        styleChangeRef.current?.('osm')
      }
    })

    portRef.current = {
      easeTo: (c) => map.easeTo({ center: c, duration: 450 }),
      contains: (c) => {
        try {
          return map.getBounds().contains(c)
        } catch {
          return true
        }
      },
    }

    return () => {
      portRef.current = null
      delete (window as unknown as { __wos?: unknown }).__wos
      markersRef.current.clear()
      mapRef.current = null
      map.remove()
    }
    // The map is created once per trip mount; the effects below follow the
    // route, stays and events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The route and the stays follow each fetch, so the line drops a deleted
  // photo's point without a reload. Before the style loads there are no
  // sources yet, and style.load adds them from tripRef.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    ;(map.getSource('wos-route') as GeoJSONSource | undefined)?.setData(routeFeature(route))
    ;(map.getSource('wos-stays') as GeoJSONSource | undefined)?.setData(stayPoints(stays))
  }, [route, stays])

  // Markers: one DOM <button> per content event with coords, colored by type.
  // markerDiff turns a new event list into adds, moves, relabels and removes.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const markers = markersRef.current
    const diff = markerDiff(markers, events)
    for (const id of diff.remove) {
      markers.get(id)?.marker.remove()
      markers.delete(id)
    }
    for (const { id, coords } of diff.move) {
      const shown = markers.get(id)
      if (!shown) continue
      shown.marker.setLngLat(coords)
      shown.coords = coords
    }
    for (const { id, label } of diff.relabel) {
      const shown = markers.get(id)
      if (!shown) continue
      shown.marker.getElement().setAttribute('aria-label', label)
      shown.label = label
    }
    for (const { event, label } of diff.add) {
      const coords = event.coords
      if (!coords) continue
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'wos-marker'
      el.dataset.type = event.type
      el.style.setProperty('--marker-color', typeColor(event.type))
      el.setAttribute('aria-label', label)
      el.addEventListener('click', (ev) => {
        ev.stopPropagation()
        clickRef.current(Number(el.dataset.index))
      })
      const marker = new maplibregl.Marker({ element: el }).setLngLat(coords).addTo(map)
      markers.set(event.id, { marker, coords, label })
    }
    events.forEach((e, i) => {
      const shown = markers.get(e.id)
      if (shown) shown.marker.getElement().dataset.index = String(i)
    })
  }, [events])

  // Active marker ring + pulse.
  useEffect(() => {
    const activeId = events[activeIndex]?.id
    for (const [id, { marker }] of markersRef.current) {
      marker.getElement().classList.toggle('is-active', id === activeId)
    }
  }, [events, activeIndex])

  return (
    <div className="map-pane">
      <div ref={containerRef} className="map-canvas" aria-label="Trip map" role="region" />
      {!failed && <BasemapSwitcher value={basemap} onChange={onBasemapChange} />}
      {failed && (
        <div className="map-fallback">
          Map unavailable in this browser — the story continues in the cards and timeline.
        </div>
      )}
    </div>
  )
}
