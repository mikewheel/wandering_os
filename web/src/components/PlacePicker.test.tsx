import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OSM_RASTER_STYLE } from '../lib/basemap'
import type { LonLat } from '../lib/place'
import type { LineString } from '../types'
import { PlacePicker, type PlacePickerProps } from './PlacePicker'

/**
 * A stand-in for MapLibre's map that records what the picker asks of it. A
 * move the code makes fires `moveend` without an `originalEvent`, as
 * MapLibre does; `drag` stands for the owner moving the map.
 */
const fake = vi.hoisted(() => {
  type Handler = (event: Record<string, unknown>) => void
  const state = { maps: [] as FakeMap[], failToStart: false }

  class FakeMap {
    options: Record<string, unknown>
    center: { lng: number; lat: number }
    zoomLevel: number
    handlers = new Map<string, Handler[]>()
    jumps: Array<{ center: LonLat }> = []
    sources = new Map<string, unknown>()
    layers: string[] = []
    styles: unknown[] = []
    removed = false
    keyboard = { disableRotation: vi.fn() }
    touchZoomRotate = { disableRotation: vi.fn(), setZoomThreshold: vi.fn() }

    constructor(options: Record<string, unknown>) {
      if (state.failToStart) throw new Error('WebGL is not available')
      this.options = options
      const [lng, lat] = options.center as LonLat
      this.center = { lng, lat }
      this.zoomLevel = options.zoom as number
      state.maps.push(this)
    }
    on(type: string, handler: Handler) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler])
      return this
    }
    fire(type: string, event: Record<string, unknown> = {}) {
      for (const handler of this.handlers.get(type) ?? []) handler(event)
    }
    getCenter() {
      return { ...this.center }
    }
    getZoom() {
      return this.zoomLevel
    }
    jumpTo(options: { center: LonLat }) {
      this.jumps.push(options)
      const [lng, lat] = options.center
      this.center = { lng, lat }
      this.fire('moveend')
    }
    /** The owner drags the map until `center` is under the pin. */
    drag(lng: number, lat: number) {
      this.center = { lng, lat }
      this.fire('moveend', { originalEvent: new MouseEvent('mouseup') })
    }
    /** The owner zooms. The center stays, but for the last digits of the arithmetic. */
    zoom() {
      this.zoomLevel += 1
      this.center = { lng: this.center.lng + 1e-12, lat: this.center.lat - 1e-12 }
      this.fire('moveend', { originalEvent: new WheelEvent('wheel') })
    }
    /** The owner pinches, and the fingers take the map `px` to the east on the way. */
    pinch(px: number, zoomBy: number) {
      this.center.lng += (px * 360) / (512 * 2 ** this.zoomLevel)
      this.zoomLevel += zoomBy
      this.fire('moveend', { originalEvent: new Event('touchend') })
    }
    /** The owner clicks or taps the map at a place, `at` ms into the page's life. */
    click(lng: number, lat: number, at = 1000) {
      this.fire('click', { lngLat: { lng, lat }, originalEvent: { timeStamp: at } })
    }
    addSource(id: string, source: unknown) {
      this.sources.set(id, source)
    }
    getSource(id: string) {
      return this.sources.get(id)
    }
    addLayer(layer: { id: string }) {
      this.layers.push(layer.id)
    }
    getLayer(id: string) {
      return this.layers.includes(id) ? { id } : undefined
    }
    removeLayer(id: string) {
      this.layers = this.layers.filter((layer) => layer !== id)
    }
    setStyle(style: unknown) {
      this.styles.push(style)
    }
    remove() {
      this.removed = true
    }
  }
  return { state, FakeMap }
})

vi.mock('../lib/maplibre', () => ({ maplibregl: { Map: fake.FakeMap } }))

const PICK: LonLat = [-122.4058, 37.8024]
const ROUTE: LineString = {
  type: 'LineString',
  coordinates: [
    [-122.41, 37.78],
    [-122.4, 37.79],
  ],
}
const STYLE = 'https://tiles.openfreemap.org/styles/liberty'

beforeEach(() => {
  fake.state.maps.length = 0
  fake.state.failToStart = false
})
afterEach(() => {
  vi.restoreAllMocks()
})

function renderPicker(props: Partial<PlacePickerProps> = {}) {
  const onChange = vi.fn<PlacePickerProps['onChange']>()
  const all: PlacePickerProps = {
    initial: PICK,
    center: PICK,
    route: ROUTE,
    styleUrl: STYLE,
    color: '#4A90D9',
    canRemove: true,
    onChange,
    ...props,
  }
  const utils = render(<PlacePicker {...all} />)
  return { onChange, utils, rerender: (next: Partial<PlacePickerProps>) => utils.rerender(<PlacePicker {...all} {...next} />) }
}

const map = () => {
  const shown = fake.state.maps[0]
  if (!shown) throw new Error('no map was made')
  return shown
}
/** The line under the map: for a place of the event's own, for no place, and for one the route lends it. */
const TAP = 'Tap or click the map to set the place.'
const NONE = 'No place. Tap or click the map, or enter coordinates, to set one.'
const LENT =
  'The event has no place of its own, so it follows the route. Tap or click the map, or enter coordinates, to set one.'
const latitude = () => screen.getByRole('textbox', { name: 'Latitude' }) as HTMLInputElement
const longitude = () => screen.getByRole('textbox', { name: 'Longitude' }) as HTMLInputElement
const pin = () => document.querySelector('.place-pin')
const problemOf = (input: HTMLInputElement) =>
  (input.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
    .trim()

describe('PlacePicker', () => {
  it('opens on the center at zoom 15 with the place in the fields and the pin over it', () => {
    renderPicker()
    expect(map().options).toMatchObject({
      center: PICK,
      zoom: 15,
      style: STYLE,
      locale: { 'Map.Title': 'Map. Pan so the pin marks the place.' },
    })
    expect(latitude().value).toBe('37.802400')
    expect(longitude().value).toBe('-122.405800')
    expect(pin()?.getAttribute('aria-hidden')).toBe('true')
    expect((window as unknown as { __wosPicker?: { map: unknown } }).__wosPicker?.map).toBe(map())
  })

  it('keeps the map from turning, so north stays up', () => {
    renderPicker()
    expect(map().options).toMatchObject({ dragRotate: false, touchPitch: false, pitchWithRotate: false })
    expect(map().keyboard.disableRotation).toHaveBeenCalled()
    expect(map().touchZoomRotate.disableRotation).toHaveBeenCalled()
  })

  it('draws the route and the place the event has once the style loads', () => {
    renderPicker()
    act(() => map().fire('style.load'))
    expect(map().sources.get('place-route')).toMatchObject({ type: 'geojson', data: { geometry: ROUTE } })
    expect(map().sources.get('place-current')).toMatchObject({
      type: 'geojson',
      data: { type: 'Feature', geometry: { type: 'Point', coordinates: PICK } },
    })
    expect(map().layers).toEqual(['place-route-casing', 'place-route-line', 'place-current-ring'])
  })

  it('opens on the whole world, with no pin, when nothing on the page has a place', () => {
    renderPicker({ initial: null, center: null })
    expect(map().options).toMatchObject({ zoom: 1 })
    expect(pin()).toBeNull()
    expect(latitude().value).toBe('')
    expect(screen.getByText(NONE)).toBeTruthy()
  })

  it('says under the map that a tap sets the place', () => {
    renderPicker()
    expect(screen.getByText(TAP)).toBeTruthy()
    expect(screen.queryByText(/^No place\./)).toBeNull()
  })

  it('describes both fields with the line on a missing or a lent place, while it shows', () => {
    const missing = renderPicker({ initial: null })
    for (const field of [latitude(), longitude()]) expect(problemOf(field)).toBe(NONE)
    fireEvent.change(latitude(), { target: { value: '37.8' } })
    expect(problemOf(longitude())).toBe('Enter a longitude.')
    expect(latitude().getAttribute('aria-describedby')).toBeNull()
    missing.utils.unmount()

    fake.state.maps.length = 0
    renderPicker({ canRemove: false, lent: true })
    for (const field of [latitude(), longitude()]) expect(problemOf(field)).toBe(LENT)
    act(() => map().drag(-122.41, 37.79))
    for (const field of [latitude(), longitude()]) expect(field.getAttribute('aria-describedby')).toBeNull()
  })

  it('writes the center into the fields and reports it when the owner moves the map', () => {
    const { onChange } = renderPicker()
    act(() => map().drag(-122.4100004, 37.79))
    expect(latitude().value).toBe('37.790000')
    expect(longitude().value).toBe('-122.410000')
    expect(onChange).toHaveBeenLastCalledWith([-122.41, 37.79])
  })

  it('leaves one finger and the plain wheel to the dialog, which scrolls', () => {
    renderPicker()
    expect(map().options.cooperativeGestures).toBe(true)
  })

  it('takes no place from a zoom, which keeps the center', () => {
    const { onChange } = renderPicker({ initial: null })
    act(() => map().zoom())
    expect(onChange).not.toHaveBeenCalled()
    expect(latitude().value).toBe('')
    expect(pin()).toBeNull()

    act(() => map().drag(-122.41, 37.79))
    act(() => map().zoom())
    expect(onChange.mock.calls).toEqual([[[-122.41, 37.79]]])
  })

  it('takes no place from a zoom after typed coordinates moved the map and the place was removed', () => {
    const { onChange } = renderPicker()
    fireEvent.change(latitude(), { target: { value: '37.79' } })
    fireEvent.click(screen.getByRole('button', { name: 'Remove place' }))
    act(() => map().zoom())
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(latitude().value).toBe('')
  })

  it('follows two fingers until their spacing has changed by a quarter', () => {
    renderPicker()
    expect(map().touchZoomRotate.setZoomThreshold).toHaveBeenCalledWith(0.3)
  })

  it('counts a pinch that moves the map a little as a zoom, and puts the pin back on the place', () => {
    const { onChange } = renderPicker()
    act(() => map().pinch(20, 1.5))
    act(() => map().pinch(-20, -2))
    expect(onChange).not.toHaveBeenCalled()
    expect(map().getCenter()).toEqual({ lng: PICK[0], lat: PICK[1] })
    expect(longitude().value).toBe('-122.405800')
  })

  it('takes the place under the pin when a pinch moves the map far', () => {
    const { onChange } = renderPicker()
    act(() => map().pinch(60, 1.5))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(longitude().value).toBe('-122.404513')
  })

  it('brings a longitude from a copy of the world back into range', () => {
    const { onChange } = renderPicker()
    act(() => map().drag(-122.41 + 360, 37.79))
    expect(onChange).toHaveBeenLastCalledWith([-122.41, 37.79])
  })

  it('ignores a move the page made itself', () => {
    const { onChange } = renderPicker()
    act(() => {
      map().center = { lng: 0, lat: 0 }
      map().fire('moveend')
    })
    expect(onChange).not.toHaveBeenCalled()
    expect(latitude().value).toBe('37.802400')
  })

  it('jumps to a clicked point and reports it, so the pin is on the place before the next touch', () => {
    const { onChange } = renderPicker()
    act(() => map().click(-122.4, 37.8))
    expect(map().jumps).toEqual([{ center: [-122.4, 37.8] }])
    expect(onChange).toHaveBeenLastCalledWith([-122.4, 37.8])
    expect(latitude().value).toBe('37.800000')
  })

  it('picks the point of the first tap of a double-tap, which moves the map under the second', () => {
    const { onChange } = renderPicker()
    act(() => map().click(-122.4, 37.8, 5000))
    act(() => map().click(-122.395, 37.798, 5200))
    act(() => map().click(-122.39, 37.796, 5400))
    expect(onChange.mock.calls).toEqual([[[-122.4, 37.8]]])

    act(() => map().click(-122.395, 37.798, 5800))
    expect(onChange).toHaveBeenLastCalledWith([-122.395, 37.798])
  })

  it('jumps the map to a valid pair typed into the fields, and leaves the typing as it is', () => {
    const { onChange } = renderPicker()
    fireEvent.change(latitude(), { target: { value: '37.8' } })
    expect(onChange).toHaveBeenLastCalledWith([-122.4058, 37.8])
    expect(map().jumps).toEqual([{ center: [-122.4058, 37.8] }])
    expect(latitude().value).toBe('37.8')
  })

  it('shows a problem and reports no place while a field holds no coordinate', () => {
    const { onChange } = renderPicker()
    fireEvent.change(latitude(), { target: { value: 'north' } })
    expect(onChange).toHaveBeenLastCalledWith('invalid')
    expect(latitude().getAttribute('aria-invalid')).toBe('true')
    expect(problemOf(latitude())).toBe('Latitude must be a number from −90 to 90.')
    expect(map().jumps).toEqual([])

    fireEvent.change(latitude(), { target: { value: '' } })
    expect(problemOf(latitude())).toBe('Enter a latitude.')
    fireEvent.change(longitude(), { target: { value: '-190' } })
    expect(problemOf(longitude())).toBe('Longitude must be a number from −180 to 180.')
    expect(longitude().getAttribute('aria-invalid')).toBe('true')
    expect(onChange).toHaveBeenLastCalledWith('invalid')
  })

  it('fills both fields from a pair pasted into either', () => {
    const { onChange } = renderPicker({ initial: null, center: PICK })
    fireEvent.paste(longitude(), { clipboardData: { getData: () => '37.8024, -122.4058' } })
    expect(latitude().value).toBe('37.802400')
    expect(longitude().value).toBe('-122.405800')
    expect(onChange).toHaveBeenLastCalledWith([-122.4058, 37.8024])
    expect(map().jumps).toEqual([{ center: [-122.4058, 37.8024] }])
  })

  it('pastes a single number into one field as usual', () => {
    renderPicker()
    const paste = fireEvent.paste(latitude(), { clipboardData: { getData: () => '37.8' } })
    expect(paste).toBe(true)
  })

  it('removes the place: no pin, empty fields, and focus on the latitude', () => {
    const { onChange } = renderPicker()
    const remove = screen.getByRole('button', { name: 'Remove place' })
    expect(problemOf(remove as HTMLInputElement)).toBe(
      'Without a place of its own, the event sits on the route at the point nearest its time, when there is one within 15 minutes.',
    )
    fireEvent.click(remove)
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(pin()).toBeNull()
    expect(latitude().value).toBe('')
    expect(longitude().value).toBe('')
    expect(document.activeElement).toBe(latitude())
    expect(problemOf(latitude())).toBe(NONE)
    expect(screen.queryByRole('button', { name: 'Remove place' })).toBeNull()

    act(() => map().drag(-122.41, 37.79))
    expect(onChange).toHaveBeenLastCalledWith([-122.41, 37.79])
    expect(pin()).not.toBeNull()
  })

  it('counts two empty fields as no place when the place can be removed, and as a problem when not', () => {
    const removable = renderPicker()
    fireEvent.change(latitude(), { target: { value: '' } })
    fireEvent.change(longitude(), { target: { value: '' } })
    expect(removable.onChange).toHaveBeenLastCalledWith(null)
    removable.utils.unmount()

    const kept = renderPicker({ canRemove: false })
    expect(screen.queryByRole('button', { name: 'Remove place' })).toBeNull()
    fireEvent.change(latitude(), { target: { value: '' } })
    fireEvent.change(longitude(), { target: { value: '' } })
    expect(kept.onChange).toHaveBeenLastCalledWith('invalid')
    expect(problemOf(latitude())).toBe('Enter a latitude and a longitude.')
  })

  it('says that a place the route lends follows the route, in place of the button', () => {
    const { onChange } = renderPicker({ canRemove: false, lent: true })
    expect(screen.queryByRole('button', { name: 'Remove place' })).toBeNull()
    expect(screen.getByText(LENT)).toBeTruthy()
    expect(screen.queryByText(TAP)).toBeNull()
    // The fields and the pin show the place, as the page does.
    expect(latitude().value).toBe('37.802400')
    expect(pin()).not.toBeNull()

    act(() => map().drag(-122.41, 37.79))
    expect(onChange).toHaveBeenLastCalledWith([-122.41, 37.79])
    expect(screen.queryByText(LENT)).toBeNull()
    expect(screen.getByText(TAP)).toBeTruthy()
    fireEvent.paste(latitude(), { clipboardData: { getData: () => '37.8024, -122.4058' } })
    expect(screen.getByText(LENT)).toBeTruthy()
  })

  it("leaves an event on the route's place when both fields are empty", () => {
    const { onChange } = renderPicker({ canRemove: false, lent: true })
    fireEvent.change(latitude(), { target: { value: '' } })
    expect(problemOf(latitude())).toBe('Enter a latitude.')
    expect(screen.queryByText(LENT)).toBeNull()
    fireEvent.change(longitude(), { target: { value: '' } })
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(latitude().getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByText(LENT)).toBeTruthy()
    expect(screen.queryByText(NONE)).toBeNull()
  })

  it('leaves the fields working when the map cannot start', () => {
    fake.state.failToStart = true
    const { onChange } = renderPicker()
    expect(screen.getByText('Map unavailable in this browser — enter coordinates.')).toBeTruthy()
    expect(screen.queryByText(/Tap or click the map/)).toBeNull()
    expect(pin()).toBeNull()
    fireEvent.change(latitude(), { target: { value: '37.8' } })
    expect(onChange).toHaveBeenLastCalledWith([-122.4058, 37.8])
    fireEvent.click(screen.getByRole('button', { name: 'Remove place' }))
    expect(screen.getByText('No place. Enter coordinates to set one.')).toBeTruthy()
  })

  it('points a lent place to the fields alone when the map cannot start', () => {
    fake.state.failToStart = true
    renderPicker({ canRemove: false, lent: true })
    expect(problemOf(latitude())).toBe(
      'The event has no place of its own, so it follows the route. Enter coordinates to set one.',
    )
    expect(screen.queryByText(/Tap or click the map/)).toBeNull()
  })

  it('switches to the OSM raster style once when the style fails before it loads', () => {
    renderPicker()
    act(() => map().fire('error'))
    expect(map().styles).toEqual([OSM_RASTER_STYLE])
    act(() => map().fire('error'))
    expect(map().styles).toHaveLength(1)
  })

  it('keeps the style once it has loaded, and starts on the raster style for osm', () => {
    renderPicker()
    act(() => {
      map().fire('style.load')
      map().fire('error')
    })
    expect(map().styles).toEqual([])
    fake.state.maps.length = 0
    renderPicker({ styleUrl: 'osm' })
    expect(map().options.style).toBe(OSM_RASTER_STYLE)
  })

  it('puts the map back and turns the fields off while disabled', () => {
    const { onChange, rerender } = renderPicker()
    rerender({ disabled: true })
    act(() => map().drag(-122.41, 37.79))
    act(() => map().click(-122.4, 37.8))
    expect(onChange).not.toHaveBeenCalled()
    expect(map().getCenter()).toEqual({ lng: PICK[0], lat: PICK[1] })
    expect(latitude().disabled).toBe(true)
    expect(longitude().disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Remove place' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('removes the map and the test hook when it unmounts', () => {
    const { utils } = renderPicker()
    utils.unmount()
    expect(map().removed).toBe(true)
    expect((window as unknown as { __wosPicker?: unknown }).__wosPicker).toBeUndefined()
  })
})
