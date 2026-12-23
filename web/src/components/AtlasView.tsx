import { maplibregl, type MLMap } from '../lib/maplibre'
import { useEffect, useMemo, useRef, useState } from 'react'
import { MAP_STYLE_KEY, type ViewerConfig } from '../config'
import {
  anyLive,
  atlasAssetBase,
  atlasBounds,
  loadAtlasData,
  retireSilentTrips,
  tripHref,
  tripStrokeColor,
  type AtlasData,
  type AtlasSource,
  type AtlasStrayEntry,
  type AtlasTripEntry,
} from '../lib/atlas'
import { OSM_RASTER_STYLE, basemapNameOf, flattenBuildings, styleOf } from '../lib/basemap'
import { typeColor, typeLabel } from '../lib/colors'
import { formatDateRange, formatDayTime, formatDuration } from '../lib/format'
import { assetUrl, mediaLabel, playableMedia, playerSource } from '../lib/media'
import { isMousePointer, prefersDirectTap } from '../lib/pointer'
import type { Media } from '../types'
import { BasemapSwitcher } from './BasemapSwitcher'
import { MediaPlayer } from './MediaPlayer'
import { loadOwnerToken, OwnerGear, storeOwnerToken } from './OwnerMode'
import { OwnerTripList } from './OwnerTripList'

const POLL_MS = 30_000

/**
 * The homepage (PRD §9.7): one world map of everything published — every
 * visible trip's route silhouette plus the untripped stray captures. Privacy
 * is enforced upstream (whitelist, zone scrub, strict schema); this view only
 * ever sees what services/publisher let through. With the owner token stored,
 * the owner's hidden and held trips list under the map (OwnerTripList), from
 * the API rather than the published files.
 */

type StrayOpener = (stray: AtlasStrayEntry) => void

const NO_TRIP = '__none__'

function routesGeoJson(trips: AtlasTripEntry[]) {
  return {
    type: 'FeatureCollection' as const,
    features: trips.flatMap((trip, i) => {
      if (!trip.route || trip.route.length < 2) return []
      return [
        {
          type: 'Feature' as const,
          geometry: { type: 'LineString' as const, coordinates: trip.route },
          properties: { tripId: trip.id, color: tripStrokeColor(i) },
        },
      ]
    }),
  }
}

function addAtlasLayers(map: MLMap, trips: AtlasTripEntry[]): void {
  if (map.getSource('atlas-routes')) return
  map.addSource('atlas-routes', { type: 'geojson', data: routesGeoJson(trips) })
  map.addLayer({
    id: 'atlas-routes-line',
    type: 'line',
    source: 'atlas-routes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.75, 'line-width': 3 },
  })
  // Fat invisible twin: a comfortable hover/click target over thin routes.
  map.addLayer({
    id: 'atlas-routes-hit',
    type: 'line',
    source: 'atlas-routes',
    paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 18 },
  })
  map.addLayer({
    id: 'atlas-routes-active',
    type: 'line',
    source: 'atlas-routes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': 5.5 },
    filter: ['==', ['get', 'tripId'], NO_TRIP],
  })
}

/** The popup's player: the attributes of `MediaPlayer`, set through the DOM like the rest of the popup. */
function strayPlayer(stray: AtlasStrayEntry, media: Media, assetBase: string): HTMLMediaElement {
  const poster = stray.thumb ? assetUrl(assetBase, stray.thumb) : null
  const { src, preload } = playerSource(
    { ...media, src: assetUrl(assetBase, media.src) },
    { poster: poster !== null, eager: true },
  )
  let player: HTMLMediaElement
  if (media.kind === 'video') {
    const video = document.createElement('video')
    video.setAttribute('playsinline', '')
    video.width = media.w
    video.height = media.h
    if (poster) video.poster = poster
    player = video
  } else {
    player = document.createElement('audio')
  }
  player.className = 'media-player atlas-popup-media'
  player.controls = true
  player.preload = preload
  player.src = src
  player.setAttribute('aria-label', mediaLabel(media.kind, stray.text, stray.t))
  return player
}

/** Popup body built with textContent only — stray text can never inject markup. */
export function strayPopupContent(stray: AtlasStrayEntry, assetBase: string): HTMLElement {
  const root = document.createElement('div')
  root.className = 'atlas-popup-body'
  root.dataset.eventId = stray.eventId
  const media = playableMedia(stray.type, stray.media)
  if (media) {
    root.appendChild(strayPlayer(stray, media, assetBase))
  } else if (stray.thumb) {
    const img = document.createElement('img')
    img.src = `${assetBase}${stray.thumb}`
    img.alt = stray.text ?? typeLabel(stray.type)
    img.className = 'atlas-popup-thumb'
    img.addEventListener('error', () => img.remove())
    root.appendChild(img)
  }
  if (stray.text) {
    const text = document.createElement('p')
    text.className = 'atlas-popup-text'
    text.textContent = stray.text
    root.appendChild(text)
  }
  const meta = document.createElement('p')
  meta.className = 'atlas-popup-meta'
  meta.textContent = `${typeLabel(stray.type)} · ${formatDayTime(stray.t)}`
  root.appendChild(meta)
  return root
}

interface AtlasMapProps {
  atlas: AtlasData
  source: AtlasSource
  styleUrl: string
  activeTripId: string | null
  onTripHover: (tripId: string | null) => void
  onTripSelect: (tripId: string | null) => void
  /** parent hands back an imperative opener so the panel can drive popups */
  openStrayRef: React.MutableRefObject<StrayOpener | null>
}

function AtlasMap({ atlas, source, styleUrl, activeTripId, onTripHover, onTripSelect, openStrayRef }: AtlasMapProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MLMap | null>(null)
  const markersRef = useRef(new Map<string, maplibregl.Marker>())
  const popupRef = useRef<maplibregl.Popup | null>(null)
  const atlasRef = useRef(atlas)
  atlasRef.current = atlas
  const [failed, setFailed] = useState(false)
  const [basemap, setBasemap] = useState(() => basemapNameOf(styleUrl))
  const assetBase = atlasAssetBase(source, import.meta.env.BASE_URL)
  // Touch devices get no hover-preview, so a route tap opens the trip directly
  // rather than only surfacing the (mouse-oriented) trip card. Computed once —
  // the pointer capability is fixed for the session.
  const directTap = prefersDirectTap()

  const onBasemapChange = (name: string) => {
    setBasemap(name)
    try {
      localStorage.setItem(MAP_STYLE_KEY, name)
    } catch {
      // storage blocked (private mode) — the choice just won't persist
    }
    mapRef.current?.setStyle(styleOf(name))
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let map: MLMap
    try {
      map = new maplibregl.Map({
        container,
        style: styleUrl === 'osm' ? OSM_RASTER_STYLE : styleUrl,
        center: [0, 20],
        zoom: 1.4,
        attributionControl: { compact: true },
      })
    } catch {
      setFailed(true)
      return
    }
    mapRef.current = map
    // e2e / debug hook — same seam the trip page exposes.
    ;(window as unknown as { __wos?: unknown }).__wos = { map }

    map.addControl(
      new maplibregl.NavigationControl({ showCompass: true, visualizePitch: false }),
      'top-right',
    )

    const bounds = atlasBounds(atlasRef.current)
    if (bounds) map.fitBounds(bounds, { padding: 64, duration: 0, maxZoom: 12 })

    let styleLoaded = false
    let fellBack = styleUrl === 'osm'
    map.on('style.load', () => {
      styleLoaded = true
      flattenBuildings(map)
      addAtlasLayers(map, atlasRef.current.trips)
    })
    map.on('error', () => {
      if (!styleLoaded && !fellBack) {
        fellBack = true
        setBasemap('osm')
        map.setStyle(OSM_RASTER_STYLE)
      }
    })

    map.on('mousemove', 'atlas-routes-hit', (e) => {
      map.getCanvas().style.cursor = 'pointer'
      const tripId = e.features?.[0]?.properties?.tripId
      if (typeof tripId === 'string') onTripHover(tripId)
    })
    map.on('mouseleave', 'atlas-routes-hit', () => {
      map.getCanvas().style.cursor = ''
      onTripHover(null)
    })
    map.on('click', 'atlas-routes-hit', (e) => {
      const tripId = e.features?.[0]?.properties?.tripId
      if (typeof tripId !== 'string') {
        onTripSelect(null)
        return
      }
      // On touch there is no hover step to reveal the trip card, so open the
      // trip straight away (mirrors the card/list anchors, which iOS Safari
      // would otherwise swallow behind a first "hover" tap).
      if (directTap) window.location.href = tripHref(tripId, source)
      else onTripSelect(tripId)
    })
    map.on('click', (e) => {
      // a bare-map click clears the pinned trip card
      if (map.queryRenderedFeatures(e.point, { layers: map.getLayer('atlas-routes-hit') ? ['atlas-routes-hit'] : [] }).length === 0) {
        onTripSelect(null)
      }
    })

    openStrayRef.current = (stray) => {
      if (!stray.coords) return
      const popup =
        popupRef.current ??
        new maplibregl.Popup({ closeButton: true, offset: 14, maxWidth: '280px', className: 'atlas-popup' })
      popupRef.current = popup
      popup.setLngLat(stray.coords).setDOMContent(strayPopupContent(stray, assetBase)).addTo(map)
      map.easeTo({ center: stray.coords, duration: 450 })
    }

    return () => {
      openStrayRef.current = null
      delete (window as unknown as { __wos?: unknown }).__wos
      markersRef.current.clear()
      popupRef.current = null
      mapRef.current = null
      map.remove()
    }
    // One map per mount; the poll updates data through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Stray markers: one DOM <button> per located stray, colored by type.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const markers = markersRef.current
    for (const stray of atlas.strays) {
      if (markers.has(stray.eventId) || !stray.coords) continue
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'wos-marker atlas-stray-marker'
      el.dataset.type = stray.type
      el.style.setProperty('--marker-color', typeColor(stray.type))
      el.setAttribute(
        'aria-label',
        `Stray ${typeLabel(stray.type).toLowerCase()}${stray.text ? `: ${stray.text.slice(0, 80)}` : ''}`,
      )
      el.addEventListener('click', (ev) => {
        ev.stopPropagation()
        openStrayRef.current?.(stray)
      })
      markers.set(
        stray.eventId,
        new maplibregl.Marker({ element: el }).setLngLat(stray.coords).addTo(map),
      )
    }
    const ids = new Set(atlas.strays.map((s) => s.eventId))
    for (const [id, marker] of markers) {
      if (!ids.has(id)) {
        marker.remove()
        markers.delete(id)
      }
    }
  }, [atlas, openStrayRef])

  // Poll refresh: push the latest routes into the live geojson source.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const routes = map.getSource('atlas-routes') as maplibregl.GeoJSONSource | undefined
    routes?.setData(routesGeoJson(atlas.trips))
  }, [atlas])

  // Hover/selection highlight.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !map.getLayer('atlas-routes-active')) return
    map.setFilter('atlas-routes-active', ['==', ['get', 'tripId'], activeTripId ?? NO_TRIP])
  }, [activeTripId, atlas])

  return (
    <div className="map-pane">
      <div ref={containerRef} className="map-canvas" aria-label="Atlas map" role="region" />
      {!failed && <BasemapSwitcher value={basemap} onChange={onBasemapChange} />}
      {failed && (
        <div className="map-fallback">
          Map unavailable in this browser — every trip and stray still lists on the side.
        </div>
      )}
    </div>
  )
}

export function AtlasView({ config }: { config: ViewerConfig }) {
  const [loaded, setLoaded] = useState<{ atlas: AtlasData; source: AtlasSource } | null>(null)
  const [error, setError] = useState(false)
  const [hoverTripId, setHoverTripId] = useState<string | null>(null)
  const [selectedTripId, setSelectedTripId] = useState<string | null>(null)
  const openStrayRef = useRef<StrayOpener | null>(null)
  const [ownerToken, setOwnerToken] = useState<string | null>(() => loadOwnerToken())
  const onToken = (token: string | null) => {
    storeOwnerToken(token)
    setOwnerToken(token)
  }

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const result = await loadAtlasData(import.meta.env.BASE_URL)
      if (cancelled) return
      if (result) {
        document.title = 'Wandering OS — Atlas'
        setLoaded({ ...result, atlas: retireSilentTrips(result.atlas, Date.now()) })
      } else {
        setError(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Live somewhere → poll the atlas every 30 s (§9.3 pattern); otherwise once.
  // A failed poll returns null and we keep the last-good atlas on screen —
  // fixtures never replace real data mid-session.
  const live = loaded !== null && anyLive(loaded.atlas)
  useEffect(() => {
    if (!live) return
    const id = setInterval(async () => {
      const result = await loadAtlasData(import.meta.env.BASE_URL, fetch, { poll: true })
      if (result) setLoaded({ ...result, atlas: retireSilentTrips(result.atlas, Date.now()) })
    }, POLL_MS)
    return () => clearInterval(id)
  }, [live])

  const activeTripId = selectedTripId ?? hoverTripId
  const activeTrip = useMemo(
    () => loaded?.atlas.trips.find((t) => t.id === activeTripId) ?? null,
    [loaded, activeTripId],
  )
  const straysNewestFirst = useMemo(
    () => (loaded ? [...loaded.atlas.strays].reverse() : []),
    [loaded],
  )

  if (error) {
    return (
      <div className="load-state" role="alert">
        <p className="kicker">Wandering OS</p>
        <p>Couldn't load the trips. Reload the page to try again.</p>
        <p className="load-hint">
          If none is published yet, try <a href="?trip=fixtures/sf-archived">the archived fixture</a> or{' '}
          <a href="?trip=fixtures/sf-live">the live fixture</a>.
        </p>
      </div>
    )
  }
  if (!loaded) {
    return (
      <div className="load-state" aria-busy="true">
        <p className="kicker">Wandering OS</p>
        <p>Loading the atlas…</p>
      </div>
    )
  }

  const { atlas, source } = loaded
  const assetBase = atlasAssetBase(source, import.meta.env.BASE_URL)
  const colorOf = (tripId: string) =>
    tripStrokeColor(atlas.trips.findIndex((t) => t.id === tripId))

  return (
    <div className="viewer atlas">
      <header className="intro atlas-intro">
        <div className="intro-top">
          <p className="kicker">
            Wandering OS{live && <span className="kicker-live"> · ● live now</span>}
          </p>
          <OwnerGear
            token={ownerToken}
            onToken={onToken}
            hint="Lists the hidden and held trips on this page, with Re-publish."
          />
        </div>
        <h1 className="trip-name">The Atlas</h1>
        <p className="trip-facts">
          {atlas.trips.length} trip{atlas.trips.length === 1 ? '' : 's'} ·{' '}
          {atlas.strays.length} stray capture{atlas.strays.length === 1 ? '' : 's'}
        </p>
        <p className="trip-summary">
          Everything published, on one map — every trip, live or archived, plus the stray
          captures that happened between them.
        </p>
      </header>
      <main className="atlas-stage">
        <section className="atlas-map-cell" aria-label="World map">
          <AtlasMap
            atlas={atlas}
            source={source}
            styleUrl={config.styleUrl}
            activeTripId={activeTripId}
            onTripHover={setHoverTripId}
            onTripSelect={setSelectedTripId}
            openStrayRef={openStrayRef}
          />
          {activeTrip && (
            <a
              className="atlas-trip-card"
              data-testid="atlas-trip-card"
              href={tripHref(activeTrip.id, source)}
              style={{ borderLeftColor: colorOf(activeTrip.id) }}
            >
              <span className="atlas-trip-card-name">
                {activeTrip.name}
                {activeTrip.status === 'live' && <span className="atlas-live-badge">● live</span>}
              </span>
              <span className="atlas-trip-card-facts">
                {formatDateRange(activeTrip.startedAt, activeTrip.endedAt)} ·{' '}
                {activeTrip.counts.events} events · {activeTrip.counts.photos} photos
              </span>
              <span className="atlas-trip-card-cta">Open this trip →</span>
            </a>
          )}
        </section>
        {ownerToken && config.apiBase ? (
          <OwnerTripList key={ownerToken} apiBase={config.apiBase} token={ownerToken} poll={live} />
        ) : null}
        <aside className="atlas-panel">
          <section className="atlas-panel-section" aria-label="Trips">
            <h2 className="atlas-panel-heading">Trips</h2>
            {atlas.trips.length === 0 && <p className="atlas-panel-empty">No trips published yet.</p>}
            <ul className="atlas-list">
              {atlas.trips.map((trip) => (
                <li key={trip.id}>
                  <a
                    className="atlas-trip-row"
                    href={tripHref(trip.id, source)}
                    onPointerEnter={(e) => {
                      // touch/pen taps must fall through to navigation, not
                      // trigger the hover-preview (iOS Safari swallows the tap)
                      if (isMousePointer(e.pointerType)) setHoverTripId(trip.id)
                    }}
                    onPointerLeave={(e) => {
                      if (isMousePointer(e.pointerType)) setHoverTripId(null)
                    }}
                    onFocus={() => setHoverTripId(trip.id)}
                    onBlur={() => setHoverTripId(null)}
                  >
                    <span className="atlas-swatch" style={{ background: colorOf(trip.id) }} />
                    <span className="atlas-row-main">
                      <span className="atlas-row-name">
                        {trip.name}
                        {trip.status === 'live' && <span className="atlas-live-badge">● live</span>}
                      </span>
                      <span className="atlas-row-facts">
                        {formatDateRange(trip.startedAt, trip.endedAt)} · {trip.counts.events}{' '}
                        events · {trip.counts.photos} photos
                      </span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
          <section className="atlas-panel-section" aria-label="Stray captures">
            <h2 className="atlas-panel-heading">Stray captures</h2>
            <p className="atlas-panel-hint">Moments logged between trips.</p>
            {straysNewestFirst.length === 0 && (
              <p className="atlas-panel-empty">Nothing yet — strays land here automatically.</p>
            )}
            <ul className="atlas-list">
              {straysNewestFirst.map((stray) => {
                const media = playableMedia(stray.type, stray.media)
                const body = (
                  <>
                    <span
                      className="atlas-swatch atlas-swatch-dot"
                      style={{ background: typeColor(stray.type) }}
                    />
                    <span className="atlas-row-main">
                      <span className="atlas-row-name">
                        {stray.text ?? typeLabel(stray.type)}
                      </span>
                      <span className="atlas-row-facts">
                        {typeLabel(stray.type)}
                        {media && ` · ${formatDuration(media.durationSec)}`} · {formatDayTime(stray.t)}
                        {!stray.coords && ' · no location'}
                      </span>
                    </span>
                  </>
                )
                return (
                  <li key={stray.eventId}>
                    {stray.coords ? (
                      <button
                        type="button"
                        className="atlas-stray-row"
                        data-type={stray.type}
                        onClick={() => openStrayRef.current?.(stray)}
                      >
                        {body}
                      </button>
                    ) : (
                      <div className="atlas-stray-row atlas-stray-row-static" data-type={stray.type}>
                        {body}
                      </div>
                    )}
                    {media && (
                      <MediaPlayer
                        media={{ ...media, src: assetUrl(assetBase, media.src) }}
                        label={mediaLabel(media.kind, stray.text, stray.t)}
                        poster={stray.thumb ? assetUrl(assetBase, stray.thumb) : null}
                        eager={false}
                        className="media-player atlas-stray-media"
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        </aside>
      </main>
    </div>
  )
}
