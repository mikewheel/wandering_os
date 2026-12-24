import { maplibregl, type MLMap } from '../lib/maplibre'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MAP_STYLE_KEY, type ViewerConfig } from '../config'
import { useOwnerDialogs } from '../hooks/useOwnerDialogs'
import { useRefetchSchedule } from '../hooks/useRefetchSchedule'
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
import { focusHolder, nothingHasFocus } from '../lib/focusTrap'
import { formatDateRange, formatDayTime, formatDuration } from '../lib/format'
import { assetUrl, mediaLabel, playableMedia, playerSource } from '../lib/media'
import type { OwnerChange } from '../lib/ownerChanges'
import { eventName } from '../lib/ownerRules'
import { zoomWithRoomAbove, zoomWithRoomBelow } from '../lib/place'
import { isMousePointer, prefersDirectTap } from '../lib/pointer'
import {
  applyStrayChanges,
  recordStrayChange,
  settleStrayChanges,
  strayCatchUpStatus,
  type StraySettlement,
} from '../lib/strayChanges'
import { scrollIntoSight } from '../lib/viewport'
import type { Media } from '../types'
import { BasemapSwitcher } from './BasemapSwitcher'
import { MediaPlayer } from './MediaPlayer'
import { loadOwnerToken, OwnerGear, storeOwnerToken } from './OwnerMode'
import { OwnerTripList } from './OwnerTripList'
import { StrayDialogs, strayDialogKey, StrayOwnerActions, type StrayAction } from './StrayOwner'

const POLL_MS = 30_000

/**
 * The homepage (PRD §9.7): one world map of everything published — every
 * visible trip's route silhouette plus the untripped stray captures. Privacy
 * is enforced upstream (whitelist, zone scrub, strict schema); this view only
 * ever sees what services/publisher let through. With the owner token stored,
 * the owner's hidden and held trips list under the map (OwnerTripList), from
 * the API rather than the published files, and each stray gets Edit and
 * Delete in its row and its popup (StrayOwnerActions). An accepted change
 * shows at once, and stays on the page until an atlas the page reads shows
 * it or, unshown, for `OVERLAY_TTL_MS`. A line under "Stray captures" then
 * says how many changes the public homepage lacks, until an atlas shows
 * them. The page reads the atlas again while a trip is live, and for three
 * minutes after an edit or a delete whose answer was lost.
 */

/** Opens a stray's popup. When it closes, the focus goes back to `opener`, the row or the marker that was pressed. */
type StrayOpener = (stray: AtlasStrayEntry, opener: HTMLElement) => void

/** The stray whose popup is open, and the popup's element for the owner buttons. */
interface OpenPopup {
  eventId: string
  slot: HTMLElement
}

const strayDeletedStatus = (stray: AtlasStrayEntry): string =>
  `Deleted: ${eventName(stray)}. The public homepage drops it within two minutes.`
const straySavedStatus = (stray: AtlasStrayEntry): string =>
  `Saved: ${eventName(stray)}. The public homepage shows it within two minutes.`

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
  return player
}

/**
 * Popup body built with textContent only — stray text can never inject markup.
 * The capture comes first, in an element that scrolls when the map has too
 * little room for it, named for when it takes focus. An empty element follows,
 * which owner mode fills with Edit and Delete.
 */
export function strayPopupContent(stray: AtlasStrayEntry, assetBase: string): HTMLElement {
  const root = document.createElement('div')
  root.className = 'atlas-popup-body'
  root.dataset.eventId = stray.eventId
  const capture = document.createElement('div')
  capture.className = 'atlas-popup-capture'
  capture.setAttribute('role', 'group')
  capture.setAttribute('aria-label', typeLabel(stray.type))
  root.appendChild(capture)
  const media = playableMedia(stray.type, stray.media)
  if (media) {
    capture.appendChild(strayPlayer(stray, media, assetBase))
  } else if (stray.thumb) {
    const img = document.createElement('img')
    img.src = `${assetBase}${stray.thumb}`
    img.className = 'atlas-popup-thumb'
    // for the least height that styles.css gives it
    img.addEventListener('load', () => {
      img.style.setProperty('--width', String(img.naturalWidth))
      img.style.setProperty('--height', String(img.naturalHeight))
    })
    img.addEventListener('error', () => img.remove())
    capture.appendChild(img)
  }
  const meta = document.createElement('p')
  meta.className = 'atlas-popup-meta'
  meta.textContent = `${typeLabel(stray.type)} · ${formatDayTime(stray.t)}`
  capture.appendChild(meta)
  const owner = document.createElement('div')
  owner.className = 'atlas-popup-owner'
  root.appendChild(owner)
  refreshStrayPopup(root, stray)
  return root
}

/**
 * Sets what the popup shows of the stray's text: the text above the time, the
 * thumbnail's alt text and the player's label. An open popup takes an edit in
 * place, which keeps its player playing and its owner buttons in focus.
 */
export function refreshStrayPopup(root: HTMLElement, stray: AtlasStrayEntry): void {
  let text = root.querySelector<HTMLElement>('.atlas-popup-text')
  if (stray.text) {
    if (!text) {
      text = document.createElement('p')
      text.className = 'atlas-popup-text'
      root.querySelector('.atlas-popup-meta')!.before(text)
    }
    text.textContent = stray.text
  } else {
    text?.remove()
  }
  root.querySelector('.atlas-popup-thumb')?.setAttribute('alt', stray.text ?? typeLabel(stray.type))
  const media = playableMedia(stray.type, stray.media)
  if (media) {
    root.querySelector('.atlas-popup-media')?.setAttribute('aria-label', mediaLabel(media.kind, stray.text, stray.t))
  }
}

const strayMarkerLabel = (stray: AtlasStrayEntry): string =>
  `Stray ${typeLabel(stray.type).toLowerCase()}${stray.text ? `: ${stray.text.slice(0, 80)}` : ''}`

/** A stray popup's distance above its stray, and the stray's least distance from the map's bottom, in px. */
const POPUP_OFFSET = 14
const POPUP_MARGIN = 10
/** The part of the map's top that the popup leaves to the basemap menu, in px. */
const POPUP_TOP = 44

/**
 * Stops the open popup's height at what the map has room for, and returns the
 * height. A part of the popup that scrolls takes focus, so that keys can
 * scroll it: Safari gives such a part no tab stop of its own.
 */
function sizePopup(map: MLMap, popup: maplibregl.Popup): number {
  const el = popup.getElement()
  const room = map.getContainer().clientHeight - POPUP_TOP - POPUP_OFFSET - POPUP_MARGIN
  el.style.setProperty('--popup-room', `${room}px`)
  const capture = el.querySelector<HTMLElement>('.atlas-popup-capture')!
  if (capture.scrollHeight > capture.clientHeight) capture.tabIndex = 0
  else capture.removeAttribute('tabindex')
  return el.offsetHeight
}

/**
 * Eases the map to `coords`, the popup's stray, putting it as far below the
 * center as the popup above it needs. The map stops at the edge of the world,
 * so one that shows most of the world also zooms in, until there is enough of
 * it above and below the stray.
 */
function easeToPopup(map: MLMap, coords: [number, number], popupHeight: number): void {
  const above = popupHeight + POPUP_OFFSET + POPUP_TOP
  const offset = Math.max(0, above - map.getContainer().clientHeight / 2)
  // MapLibre moves a center that is too near the edge of the world inward, and
  // then puts it at the offset. Without this much of the world below it, a
  // stray in the far south would end up below the map.
  const below = offset + POPUP_MARGIN
  map.easeTo({
    center: coords,
    zoom: Math.max(map.getZoom(), zoomWithRoomAbove(coords, above), zoomWithRoomBelow(coords, below)),
    offset: [0, offset],
    duration: 450,
  })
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
  /** A stray's popup opened, or the popup closed. */
  onPopup: (open: OpenPopup | null) => void
}

function AtlasMap({
  atlas,
  source,
  styleUrl,
  activeTripId,
  onTripHover,
  onTripSelect,
  openStrayRef,
  onPopup,
}: AtlasMapProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MLMap | null>(null)
  const markersRef = useRef(new Map<string, maplibregl.Marker>())
  const popupRef = useRef<maplibregl.Popup | null>(null)
  // The stray the open popup shows, the popup's content, and what fits it into the map.
  const popupShownRef = useRef<{ stray: AtlasStrayEntry; root: HTMLElement; fit: () => void } | null>(null)
  const onPopupRef = useRef(onPopup)
  onPopupRef.current = onPopup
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

    openStrayRef.current = (stray, opener) => {
      if (!stray.coords) return
      const coords = stray.coords
      let popup = popupRef.current
      if (!popup) {
        popup = new maplibregl.Popup({
          anchor: 'bottom',
          closeButton: true,
          offset: POPUP_OFFSET,
          maxWidth: '280px',
          className: 'atlas-popup',
          // focus moves below, once the map is in view
          focusAfterOpen: false,
        })
        popup.on('close', () => {
          popupShownRef.current = null
          onPopupRef.current(null)
        })
        popupRef.current = popup
      }
      const shown = popup
      const root = strayPopupContent(stray, assetBase)
      // addTo first closes a popup that is open, which reports it closed.
      shown.setLngLat(coords).setDOMContent(root).addTo(map)
      const owner = root.querySelector<HTMLElement>('.atlas-popup-owner')!

      let height = 0
      // What the reader has done to the map since it last eased to the popup. A move is a drag, a zoom or an arrow key.
      let dragged = false
      let movedByHand = false
      const ease = () => {
        dragged = false
        movedByHand = false
        easeToPopup(map, coords, height)
      }
      // The popup has a new size, as when its thumbnail loads or the owner's buttons arrive. The map stays where the
      // reader has dragged it.
      const fit = () => {
        const before = height
        height = sizePopup(map, shown)
        if (height !== before && !dragged) ease()
      }
      // The map has a new size, as when a phone is turned. It stays where the reader has moved it.
      const fitMap = () => {
        height = sizePopup(map, shown)
        if (!movedByHand) ease()
      }
      const noteMove = (e: { originalEvent?: unknown }) => {
        if (e.originalEvent) movedByHand = true
      }
      // MapLibre also reports a pinch as a drag, once the middle between the fingers moves.
      const noteDrag = ({ originalEvent: e }: { originalEvent?: MouseEvent | TouchEvent }) => {
        if (!(e && 'touches' in e && e.touches.length > 1)) dragged = true
      }
      popupShownRef.current = { stray, root, fit }
      onPopupRef.current({ eventId: stray.eventId, slot: owner })
      fit()
      // On a phone the list that the stray was opened from lies below the map.
      // Focus alone does not bring the popup into view there: Safari on an
      // iPhone scrolls to no button that a script focuses.
      map.getContainer().scrollIntoView({ block: 'nearest' })
      shown.getElement().querySelector<HTMLElement>('.maplibregl-popup-close-button')!.focus({ preventScroll: true })
      const sizes = new ResizeObserver(fit)
      sizes.observe(root)
      // A popup as high as the map allows keeps its size when a line appears
      // under the owner's buttons or its picture arrives. Its capture may then
      // have to scroll.
      sizes.observe(owner)
      const picture = root.querySelector('.atlas-popup-thumb')
      picture?.addEventListener('load', fit)
      map.on('resize', fitMap)
      map.on('dragstart', noteDrag)
      map.on('movestart', noteMove)
      // A zoom with a mouse wheel can start its move without the reader's event.
      map.on('wheel', noteMove)
      shown.once('close', () => {
        sizes.disconnect()
        picture?.removeEventListener('load', fit)
        map.off('resize', fitMap)
        map.off('dragstart', noteDrag)
        map.off('movestart', noteMove)
        map.off('wheel', noteMove)
        // The focus was in the popup, which has left the page.
        if (document.activeElement === document.body && opener.isConnected) opener.focus({ preventScroll: true })
      })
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
      const marker = markers.get(stray.eventId)
      // an owner's edit changes the text
      marker?.getElement().setAttribute('aria-label', strayMarkerLabel(stray))
      if (marker || !stray.coords) continue
      const el = document.createElement('button')
      el.type = 'button'
      el.className = 'wos-marker atlas-stray-marker'
      el.dataset.type = stray.type
      el.style.setProperty('--marker-color', typeColor(stray.type))
      el.setAttribute('aria-label', strayMarkerLabel(stray))
      el.addEventListener('click', (ev) => {
        ev.stopPropagation()
        // the stray as the page shows it now, after any edit
        const current = atlasRef.current.strays.find((s) => s.eventId === stray.eventId)
        if (current) openStrayRef.current?.(current, el)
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

  // The open popup follows its stray: an edit changes its text, and a delete closes it.
  useEffect(() => {
    const shown = popupShownRef.current
    if (!shown) return
    const current = atlas.strays.find((s) => s.eventId === shown.stray.eventId)
    if (!current) {
      popupRef.current?.remove()
    } else if (current.text !== shown.stray.text) {
      refreshStrayPopup(shown.root, current)
      shown.stray = current
      shown.fit()
    }
  }, [atlas])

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
  const dialogs = useOwnerDialogs<StrayAction>(strayDialogKey)
  const onToken = (token: string | null) => {
    storeOwnerToken(token)
    setOwnerToken(token)
    if (!token) dialogs.clear()
  }
  // The owner's accepted edits and deletes of strays that the atlas may not show yet.
  const [strayChanges, setStrayChanges] = useState<StraySettlement>({ pending: [], expired: [] })
  // The newest of them, ahead of the render that shows them.
  const strayChangesRef = useRef(strayChanges)
  const commitStrayChanges = (changes: StraySettlement) => {
    strayChangesRef.current = changes
    setStrayChanges(changes)
  }
  // What became of the owner's last change, where its row does not say it. It
  // replaces the line about expired changes until one more expires.
  const [strayOutcome, setStrayOutcome] = useState('')
  // Set when a trip or a stray leaves, or can have left, with the control that had the focus. The heading of its
  // list takes the focus when no control has it. The page scrolls there only from a dialog, as the owner can have
  // scrolled on after they closed one.
  const [headingFocus, setHeadingFocus] = useState<{ of: 'trips' | 'strays'; scroll: boolean } | null>(null)
  const [popup, setPopup] = useState<OpenPopup | null>(null)
  const mapCellRef = useRef<HTMLElement>(null)
  const tripHeadingRef = useRef<HTMLHeadingElement>(null)
  const strayHeadingRef = useRef<HTMLHeadingElement>(null)
  const strayStatusRef = useRef<HTMLParagraphElement>(null)
  // The strays on the page now, for a request that ends after its stray has left.
  const straysRef = useRef<readonly AtlasStrayEntry[]>([])
  /** Called before an update that can take the control with the focus off the page. The map has the markers and the popup of the strays. */
  const keepFocus = () => {
    const holds = (part: Element | null | undefined) => focusHolder(part) === 'part'
    if (holds(tripHeadingRef.current?.parentElement) || holds(mapCellRef.current?.querySelector('.atlas-trip-card'))) {
      setHeadingFocus({ of: 'trips', scroll: false })
    } else if (holds(strayHeadingRef.current?.parentElement) || holds(mapCellRef.current)) {
      setHeadingFocus({ of: 'strays', scroll: false })
    }
  }
  const strayIds = useId()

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

  const polls = useRef({ started: 0, applied: 0 })
  /**
   * Loads the atlas again. A failed load returns null and we keep the
   * last-good atlas on screen — fixtures never replace real data mid-session.
   */
  const poll = async () => {
    const seq = ++polls.current.started
    const result = await loadAtlasData(import.meta.env.BASE_URL, fetch, { poll: true })
    // An older poll that answers late must not undo a newer one.
    if (!result || seq < polls.current.applied) return
    polls.current.applied = seq
    keepFocus()
    setLoaded({ ...result, atlas: retireSilentTrips(result.atlas, Date.now()) })
    const { pending, expired } = strayChangesRef.current
    const unshown = settleStrayChanges(result.atlas.strays, [...expired, ...pending], Date.now())
    commitStrayChanges(unshown)
    if (unshown.expired.some((change) => !expired.includes(change))) setStrayOutcome('')
  }
  const pollRef = useRef(poll)
  pollRef.current = poll

  // Live somewhere → poll the atlas every 30 s (§9.3 pattern); otherwise once,
  // and for three minutes after a request whose answer was lost, as the atlas
  // may show its change.
  const live = loaded !== null && anyLive(loaded.atlas)
  useEffect(() => {
    if (!live) return
    const id = setInterval(() => void pollRef.current(), POLL_MS)
    return () => clearInterval(id)
  }, [live])
  useRefetchSchedule([], [dialogs.unansweredAt], () => void pollRef.current())

  const activeTripId = selectedTripId ?? hoverTripId
  const activeTrip = useMemo(
    () => loaded?.atlas.trips.find((t) => t.id === activeTripId) ?? null,
    [loaded, activeTripId],
  )
  const shownAtlas = useMemo(() => {
    if (!loaded) return null
    const strays = applyStrayChanges(loaded.atlas.strays, strayChanges.pending)
    return strays === loaded.atlas.strays ? loaded.atlas : { ...loaded.atlas, strays }
  }, [loaded, strayChanges])
  const straysNewestFirst = useMemo(() => (shownAtlas ? [...shownAtlas.strays].reverse() : []), [shownAtlas])

  useEffect(() => {
    if (!headingFocus || !nothingHasFocus()) return
    const heading = (headingFocus.of === 'trips' ? tripHeadingRef : strayHeadingRef).current
    heading?.focus({ preventScroll: true })
    // On a phone the line about the change can lie below the screen when the heading above it is in view.
    if (headingFocus.scroll) scrollIntoSight([heading, strayStatusRef.current])
  }, [headingFocus])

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

  const { source } = loaded
  const atlas = shownAtlas ?? loaded.atlas
  straysRef.current = atlas.strays
  const assetBase = atlasAssetBase(source, import.meta.env.BASE_URL)
  const colorOf = (tripId: string) =>
    tripStrokeColor(atlas.trips.findIndex((t) => t.id === tripId))
  const owner = ownerToken && config.apiBase ? { token: ownerToken, apiBase: config.apiBase } : null
  // The row says that an edit is saved. The line under the heading speaks for a change whose row has
  // left, and for an edit whose dialog was closed, as it said that the edit was being saved.
  const onStrayAccepted = (stray: AtlasStrayEntry, change: OwnerChange, onScreen: boolean) => {
    keepFocus()
    commitStrayChanges(recordStrayChange(strayChangesRef.current, change))
    if (change.kind !== 'delete') {
      const listed = straysRef.current.some((s) => s.eventId === stray.eventId)
      setStrayOutcome(onScreen && listed ? '' : straySavedStatus(stray))
      // The button that opened the edit is gone when an atlas had left the stray out for a while.
      if (onScreen) setHeadingFocus({ of: 'strays', scroll: !listed })
      return
    }
    setStrayOutcome(strayDeletedStatus(stray))
    if (onScreen) setHeadingFocus({ of: 'strays', scroll: true })
  }
  const strayLines = [
    ...dialogs.linesOf((action) => atlas.strays.some((s) => s.eventId === action.stray.eventId)),
    strayOutcome || strayCatchUpStatus(strayChanges.expired),
  ]
  const editPending = (stray: AtlasStrayEntry) =>
    strayChanges.pending.some((change) => change.kind === 'text' && change.eventId === stray.eventId)
  const popupStray = popup && atlas.strays.find((s) => s.eventId === popup.eventId)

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
            hint="Lists the hidden and held trips on this page, and unlocks Edit and Delete on the stray captures."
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
        <section ref={mapCellRef} className="atlas-map-cell" aria-label="World map">
          <AtlasMap
            atlas={atlas}
            source={source}
            styleUrl={config.styleUrl}
            activeTripId={activeTripId}
            onTripHover={setHoverTripId}
            onTripSelect={setSelectedTripId}
            openStrayRef={openStrayRef}
            onPopup={setPopup}
          />
          {owner &&
            popup &&
            popupStray &&
            createPortal(
              <StrayOwnerActions
                key={popup.eventId}
                stray={popupStray}
                dialogs={dialogs}
                apiBase={owner.apiBase}
                token={owner.token}
                editPending={editPending(popupStray)}
              />,
              popup.slot,
            )}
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
            <h2 ref={tripHeadingRef} tabIndex={-1} className="atlas-panel-heading">
              Trips
            </h2>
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
            <h2 ref={strayHeadingRef} tabIndex={-1} className="atlas-panel-heading">
              Stray captures
            </h2>
            <p className="atlas-panel-hint">Moments logged between trips.</p>
            {owner && (
              <p ref={strayStatusRef} className="atlas-stray-status" role="status">
                {strayLines.filter(Boolean).join('\n')}
              </p>
            )}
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
                      <span className="atlas-row-name" id={`${strayIds}-${stray.eventId}`}>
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
                  <li key={stray.eventId} data-event-id={stray.eventId}>
                    {stray.coords ? (
                      <button
                        type="button"
                        className="atlas-stray-row"
                        data-type={stray.type}
                        onClick={(e) => openStrayRef.current?.(stray, e.currentTarget)}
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
                    {owner && (
                      <StrayOwnerActions
                        stray={stray}
                        dialogs={dialogs}
                        apiBase={owner.apiBase}
                        token={owner.token}
                        editPending={editPending(stray)}
                        describedBy={`${strayIds}-${stray.eventId}`}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        </aside>
      </main>
      {owner && (
        <StrayDialogs
          dialogs={dialogs}
          strays={atlas.strays}
          apiBase={owner.apiBase}
          token={owner.token}
          onAccepted={onStrayAccepted}
          onDone={(show) => setHeadingFocus({ of: 'strays', scroll: show })}
        />
      )}
    </div>
  )
}
