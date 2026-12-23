import { useEffect, useId, useRef, useState, type ClipboardEvent, type CSSProperties } from 'react'
import { OSM_RASTER_STYLE, flattenBuildings } from '../lib/basemap'
import { ROUTE_COLOR } from '../lib/colors'
import { maplibregl, type MLMap } from '../lib/maplibre'
import {
  formatCoordinate,
  parseCoordinate,
  parseLatLonPair,
  pixelsApart,
  round6,
  samePlace,
  wrapLon,
  type LonLat,
} from '../lib/place'
import { timeTouchHint } from '../lib/touchHint'
import type { LineString } from '../types'

const MAP_LABEL = 'Map. Pan so the pin marks the place.'
const NO_MAP = 'Map unavailable in this browser — enter coordinates.'
const TAP_HINT = 'Tap or click the map to set the place.'
const NO_PLACE = 'No place.'
const LENT_PLACE = 'The event has no place of its own, so it follows the route.'
const SET_ONE = 'Tap or click the map, or enter coordinates, to set one.'
const SET_ONE_NO_MAP = 'Enter coordinates to set one.'
const REMOVE_HINT =
  'Without a place of its own, the event sits on the route at the point nearest its time, ' +
  'when there is one within 15 minutes.'
/** Where a map opens when nothing on the page has a place, at zoom 1. */
const WORLD: LonLat = [0, 20]
/**
 * The zoom by which two fingers must have pinched before the map zooms: their
 * spacing has then changed by a quarter. A map that zooms around its center
 * stops following the fingers there, and MapLibre's own 0.1 is a change of 7%.
 */
const PINCH_THRESHOLD = 0.3
/** How far, in pixels, the fingers may take the map in a gesture that zooms and still leave the place alone. */
const PINCH_DRIFT_PX = 32
/** How soon after a click another one is the second half of a double-click or double-tap. */
const DOUBLE_CLICK_MS = 350

/** What the picker holds: a place, no place, or fields that name no place. */
export type PickedPlace = LonLat | null | 'invalid'

export interface PlacePickerProps {
  /** The event's place when the dialog opened, or null. The map draws it as a ring. */
  initial: LonLat | null
  /** Where the map opens, at zoom 15; null opens on the whole world. */
  center: LonLat | null
  route: LineString
  /** The main map's style: a style URL, or `osm` for the raster fallback. */
  styleUrl: string
  /** The pin's and the ring's color, the event type's. */
  color: string
  /** Offers "Remove place", and reads two empty fields as no place. */
  canRemove: boolean
  /**
   * The route lends the event `initial`. A hint says so while the picker
   * holds that place or two empty fields, which leave the event as it is.
   */
  lent?: boolean
  disabled?: boolean
  /** Each change: a new place, no place, or `'invalid'` while a field names none. */
  onChange: (place: PickedPlace) => void
}

/** What two fields hold, and what is wrong with them. */
function readFields(lat: string, lon: string, emptyIsNone: boolean) {
  const latEmpty = lat.trim() === ''
  const lonEmpty = lon.trim() === ''
  if (latEmpty && lonEmpty) {
    return emptyIsNone
      ? { place: null, latProblem: null, lonProblem: null }
      : { place: 'invalid' as const, latProblem: 'Enter a latitude and a longitude.', lonProblem: null }
  }
  const latValue = parseCoordinate(lat, 'lat')
  const lonValue = parseCoordinate(lon, 'lon')
  const latProblem = latEmpty
    ? 'Enter a latitude.'
    : latValue === null
      ? 'Latitude must be a number from \u221290 to 90.'
      : null
  const lonProblem = lonEmpty
    ? 'Enter a longitude.'
    : lonValue === null
      ? 'Longitude must be a number from \u2212180 to 180.'
      : null
  const place: PickedPlace = latValue === null || lonValue === null ? 'invalid' : [round6(lonValue), round6(latValue)]
  return { place, latProblem, lonProblem }
}

const point = (coordinates: LonLat) => ({
  type: 'Feature' as const,
  geometry: { type: 'Point' as const, coordinates },
  properties: {},
})

/**
 * The route as a faint line, and the event's place on the page as a ring. A
 * dark casing under the line keeps it readable on light and dark styles.
 */
function addPickerLayers(map: MLMap, route: LineString, current: LonLat | null, color: string): void {
  if (map.getSource('place-route')) return
  map.addSource('place-route', { type: 'geojson', data: { type: 'Feature', geometry: route, properties: {} } })
  const layout = { 'line-cap': 'round', 'line-join': 'round' } as const
  map.addLayer({
    id: 'place-route-casing',
    type: 'line',
    source: 'place-route',
    layout,
    paint: { 'line-color': '#131110', 'line-opacity': 0.35, 'line-width': 5 },
  })
  map.addLayer({
    id: 'place-route-line',
    type: 'line',
    source: 'place-route',
    layout,
    paint: { 'line-color': ROUTE_COLOR, 'line-opacity': 0.9, 'line-width': 2.5 },
  })
  if (!current) return
  map.addSource('place-current', { type: 'geojson', data: point(current) })
  map.addLayer({
    id: 'place-current-ring',
    type: 'circle',
    source: 'place-current',
    paint: { 'circle-radius': 9, 'circle-opacity': 0, 'circle-stroke-color': color, 'circle-stroke-width': 2 },
  })
}

/**
 * Picks a place on a small map with a pin fixed at its center: panning moves
 * the place under the pin, and a click or tap jumps the map to that point.
 * Two fields beneath show the place to six decimals and take typed or pasted
 * coordinates. Without WebGL the fields work alone.
 *
 * One finger on the map scrolls the dialog, and two fingers pan it: on a
 * phone the map fills the screen's width above Save, so a swipe to reach Save
 * starts on it. The mouse wheel scrolls the dialog too, and zooms with Cmd or
 * Ctrl. MapLibre shows a hint over the map when a gesture needs the other form,
 * and `timeTouchHint` keeps the one on two fingers off a correct gesture.
 *
 * Zoom takes no place: it keeps the center, and when the fingers of a pinch
 * move the map a little, it goes back to where it was. The map does not rotate
 * or tilt. MapLibre's keyboard handler pans the focused map with the arrow
 * keys and zooms with `+` and `-`. `window.__wosPicker` holds the map for
 * browser tests.
 */
export function PlacePicker({
  initial,
  center,
  route,
  styleUrl,
  color,
  canRemove,
  lent = false,
  disabled = false,
  onChange,
}: PlacePickerProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MLMap | null>(null)
  const latRef = useRef<HTMLInputElement>(null)
  const [failed, setFailed] = useState(false)
  const [lat, setLat] = useState(initial ? formatCoordinate(initial[1]) : '')
  const [lon, setLon] = useState(initial ? formatCoordinate(initial[0]) : '')
  const ids = { lat: useId(), lon: useId(), latProblem: useId(), lonProblem: useId(), note: useId(), hint: useId() }

  // Two empty fields remove the place, or keep an event without one of its own as it is.
  const emptyIsNone = canRemove || lent || initial === null
  const { place, latProblem, lonProblem } = readFields(lat, lon, emptyIsNone)
  const followsRoute = lent && (place === null || (place !== 'invalid' && samePlace(place, initial)))
  // Says that the event has no place of its own, and how to give it one. It
  // describes both fields, which have no problem while it shows.
  const note =
    followsRoute || place === null
      ? `${followsRoute ? LENT_PLACE : NO_PLACE} ${failed ? SET_ONE_NO_MAP : SET_ONE}`
      : null
  const noteId = note === null ? undefined : ids.note

  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled

  /** A place from the map: into the fields, and out to the dialog. */
  const pick = (raw: LonLat): LonLat => {
    const picked: LonLat = [round6(wrapLon(raw[0])), round6(raw[1])]
    setLat(formatCoordinate(picked[1]))
    setLon(formatCoordinate(picked[0]))
    onChangeRef.current(picked)
    return picked
  }
  const pickRef = useRef(pick)
  pickRef.current = pick

  /** New field text: out to the dialog, and a valid pair moves the map. */
  const typed = (nextLat: string, nextLon: string) => {
    setLat(nextLat)
    setLon(nextLon)
    const next = readFields(nextLat, nextLon, emptyIsNone).place
    onChange(next)
    if (Array.isArray(next)) mapRef.current?.jumpTo({ center: next })
  }

  // "37.8024, -122.4058" pasted into either field fills both.
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pair = parseLatLonPair(e.clipboardData.getData('text/plain'))
    if (!pair) return
    e.preventDefault()
    typed(formatCoordinate(pair[1]), formatCoordinate(pair[0]))
  }

  const remove = () => {
    setLat('')
    setLon('')
    onChange(null)
    // The button goes with the place; the latitude field is where a new one starts.
    latRef.current?.focus()
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let map: MLMap
    try {
      map = new maplibregl.Map({
        container,
        style: styleUrl === 'osm' ? OSM_RASTER_STYLE : styleUrl,
        center: center ?? WORLD,
        zoom: center ? 15 : 1,
        attributionControl: { compact: true },
        locale: { 'Map.Title': MAP_LABEL },
        // One finger and the plain wheel scroll the dialog; two fingers, or Cmd or Ctrl with the wheel, work the map.
        cooperativeGestures: true,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        boxZoom: false,
        doubleClickZoom: false,
        scrollZoom: { around: 'center' },
        touchZoomRotate: { around: 'center' },
      })
    } catch {
      setFailed(true)
      return
    }
    map.keyboard.disableRotation()
    map.touchZoomRotate.disableRotation()
    map.touchZoomRotate.setZoomThreshold(PINCH_THRESHOLD)
    // MapLibre opens a compact credit once, over the map. One that is marked
    // compact from the start stays folded to its button, which opens it. The
    // page has shown the same credit on the map behind the dialog.
    container.querySelector('.maplibregl-ctrl-attrib')?.classList.add('maplibregl-compact')
    mapRef.current = map
    ;(window as unknown as { __wosPicker?: unknown }).__wosPicker = { map }

    let styleLoaded = false
    let fellBack = styleUrl === 'osm'
    map.on('style.load', () => {
      styleLoaded = true
      flattenBuildings(map)
      addPickerLayers(map, route, initial, color)
    })
    // The style unreachable before it loads: the raster style, once.
    map.on('error', () => {
      if (!styleLoaded && !fellBack) {
        fellBack = true
        map.setStyle(OSM_RASTER_STYLE)
      }
    })
    // Where the map came to rest, at which zoom. The owner's own moves carry
    // the input event; the picker's jumps do not.
    const view = () => {
      const { lng, lat: centerLat } = map.getCenter()
      return { center: [round6(lng), round6(centerLat)] as LonLat, zoom: map.getZoom() }
    }
    let settled = view()
    map.on('moveend', (e: { originalEvent?: unknown }) => {
      const before = settled
      settled = view()
      const { center: now, zoom } = settled
      if (!e.originalEvent || (now[0] === before.center[0] && now[1] === before.center[1])) return
      const zoomedOnly = zoom !== before.zoom && pixelsApart(before.center, now, before.zoom) < PINCH_DRIFT_PX
      if (zoomedOnly || disabledRef.current) map.jumpTo({ center: before.center })
      else pickRef.current(now)
    })
    // A jump, as an ease that the next touch or key stops would leave the pin beside the place.
    let clickedAt = -Infinity
    map.on('click', (e: { lngLat: { lng: number; lat: number }; originalEvent: { timeStamp: number } }) => {
      const at = e.originalEvent.timeStamp
      const again = at - clickedAt < DOUBLE_CLICK_MS
      clickedAt = at
      // The first click has moved the map, so the second is on another point.
      if (again || disabledRef.current) return
      map.jumpTo({ center: pickRef.current([e.lngLat.lng, e.lngLat.lat]) })
    })
    const stopHint = timeTouchHint(map, container)

    return () => {
      stopHint()
      mapRef.current = null
      delete (window as unknown as { __wosPicker?: unknown }).__wosPicker
      map.remove()
    }
    // One map per dialog: it opens where the dialog opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const mapClass = ['place-map', failed && 'is-failed', disabled && 'is-disabled'].filter(Boolean).join(' ')
  return (
    <div className="place-picker">
      <div className={mapClass} style={{ '--pin-color': color } as CSSProperties}>
        <div ref={containerRef} className="place-map-canvas" />
        {!failed && place !== null && (
          <svg className="place-pin" aria-hidden="true" viewBox="0 0 24 36" width="24" height="36">
            <path d="M12 1C5.9 1 1 5.9 1 12c0 8.3 11 23 11 23s11-14.7 11-23C23 5.9 18.1 1 12 1z" />
            <circle cx="12" cy="12" r="4" />
          </svg>
        )}
        {failed && <p className="place-fallback">{NO_MAP}</p>}
      </div>
      {note !== null ? (
        <p id={ids.note} className="dialog-hint">
          {note}
        </p>
      ) : (
        !failed && <p className="dialog-hint">{TAP_HINT}</p>
      )}
      <div className="place-fields">
        <div className="place-field">
          <label htmlFor={ids.lat} className="dialog-label">
            Latitude
          </label>
          <input
            ref={latRef}
            id={ids.lat}
            type="text"
            value={lat}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={latProblem ? true : undefined}
            aria-describedby={latProblem ? ids.latProblem : noteId}
            onChange={(e) => typed(e.target.value, lon)}
            onPaste={onPaste}
          />
        </div>
        <div className="place-field">
          <label htmlFor={ids.lon} className="dialog-label">
            Longitude
          </label>
          <input
            id={ids.lon}
            type="text"
            value={lon}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={lonProblem ? true : undefined}
            aria-describedby={lonProblem ? ids.lonProblem : noteId}
            onChange={(e) => typed(lat, e.target.value)}
            onPaste={onPaste}
          />
        </div>
      </div>
      {latProblem && (
        <p id={ids.latProblem} className="composer-error">
          {latProblem}
        </p>
      )}
      {lonProblem && (
        <p id={ids.lonProblem} className="composer-error">
          {lonProblem}
        </p>
      )}
      {canRemove && place !== null && (
        <div className="place-remove">
          <button type="button" disabled={disabled} aria-describedby={ids.hint} onClick={remove}>
            Remove place
          </button>
          <p id={ids.hint} className="dialog-hint">
            {REMOVE_HINT}
          </p>
        </div>
      )}
    </div>
  )
}
