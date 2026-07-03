import maplibregl, { type LngLatBoundsLike, type Map as MLMap, type StyleSpecification } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { ROUTE_COLOR, STAY_COLOR, typeColor, typeLabel } from '../lib/colors'
import type { MapPort } from '../lib/mapPort'
import type { Ev, LineString, Stay } from '../types'

/** Keyless raster fallback for when the vector style can't load (PRD §9.1). */
export const OSM_RASTER_STYLE: StyleSpecification = {
  version: 8,
  name: 'osm-raster-fallback',
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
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

function boundsOf(coords: [number, number][]): LngLatBoundsLike {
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

function addTripLayers(map: MLMap, route: LineString, stays: Stay[]): void {
  if (map.getSource('wos-route')) return
  map.addSource('wos-route', {
    type: 'geojson',
    data: { type: 'Feature', geometry: route, properties: {} },
  })
  map.addLayer({
    id: 'wos-route-line',
    type: 'line',
    source: 'wos-route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ROUTE_COLOR, 'line-opacity': 0.8, 'line-width': 3 },
  })
  map.addSource('wos-stays', {
    type: 'geojson',
    data: {
      type: 'FeatureCollection',
      features: stays.map((s) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: s.coords },
        properties: { durationMin: s.durationMin },
      })),
    },
  })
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
}

/**
 * The map pane. Owns the MapLibre instance and the DOM markers; exposes only
 * the tiny MapPort seam to the brush-link hook. If WebGL is unavailable the
 * viewer degrades to card + timeline instead of dying.
 */
export function MapView({ route, stays, events, activeIndex, styleUrl, onMarkerClick, portRef }: MapViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MLMap | null>(null)
  const markersRef = useRef(new Map<string, maplibregl.Marker>())
  const [failed, setFailed] = useState(false)
  const clickRef = useRef(onMarkerClick)
  clickRef.current = onMarkerClick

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

    map.fitBounds(boundsOf(route.coordinates), { padding: 56, duration: 0 })

    let styleLoaded = false
    let fellBack = styleUrl === 'osm'
    map.on('style.load', () => {
      styleLoaded = true
      addTripLayers(map, route, stays)
    })
    // Vector style unreachable (offline / blocked) → swap to raster once.
    map.on('error', () => {
      if (!styleLoaded && !fellBack) {
        fellBack = true
        map.setStyle(OSM_RASTER_STYLE)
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
    // The map is created once per trip mount; route/stays/style are fixed then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Markers: one DOM <button> per content event with coords, colored by type.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const markers = markersRef.current
    events.forEach((e, i) => {
      const existing = markers.get(e.id)
      if (existing) {
        existing.getElement().dataset.index = String(i)
        return
      }
      if (!e.coords) return
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'wos-marker'
      el.dataset.index = String(i)
      el.dataset.type = e.type
      el.style.setProperty('--marker-color', typeColor(e.type))
      el.setAttribute(
        'aria-label',
        `${typeLabel(e.type)}${e.text ? `: ${e.text.slice(0, 80)}` : ''}`,
      )
      el.addEventListener('click', (ev) => {
        ev.stopPropagation()
        clickRef.current(Number(el.dataset.index))
      })
      markers.set(e.id, new maplibregl.Marker({ element: el }).setLngLat(e.coords).addTo(map))
    })
    const ids = new Set(events.map((e) => e.id))
    for (const [id, m] of markers) {
      if (!ids.has(id)) {
        m.remove()
        markers.delete(id)
      }
    }
  }, [events])

  // Active marker ring + pulse.
  useEffect(() => {
    const activeId = events[activeIndex]?.id
    for (const [id, m] of markersRef.current) {
      m.getElement().classList.toggle('is-active', id === activeId)
    }
  }, [events, activeIndex])

  return (
    <div className="map-pane">
      <div ref={containerRef} className="map-canvas" aria-label="Trip map" role="region" />
      {failed && (
        <div className="map-fallback">
          Map unavailable in this browser — the story continues in the cards and timeline.
        </div>
      )}
    </div>
  )
}
