import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatDayTime } from '../lib/format'
import type { OwnerChange } from '../lib/ownerChanges'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import type { Ev, LineString, TripMeta } from '../types'
import { DeleteEventDialog, EditEventDialog } from './OwnerEdit'

// jsdom has no WebGL: the place picker's map fails to start, as it does in
// such a browser, and its coordinate fields work alone.
vi.mock('../lib/maplibre', () => {
  class NoWebGl {
    constructor() {
      throw new Error('WebGL is not available')
    }
  }
  return { maplibregl: { Map: NoWebGl } }
})

const API = 'https://api.example.com'
const TOKEN = 'owner-secret'

const TRIP: TripMeta = {
  id: '0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b',
  name: 'SF · Jun 2026',
  startedAt: '2026-06-26T16:30:00.000Z',
  endedAt: '2026-06-26T19:09:14.931Z',
  tzOffsetMin: -420,
  summary: 'One long day on foot.',
  status: 'archived',
  stats: { km: 5.4, days: 1, events: 215 },
}
const ROUTE: LineString = {
  type: 'LineString',
  coordinates: [
    [-122.401, 37.784],
    [-122.393, 37.795],
  ],
}

const ev = (id: string, type: Ev['type'], text: string | null): Ev => ({
  id,
  type,
  t: '2026-06-26T16:41:00.000Z',
  text,
  coords: null,
  asset: null,
  replyTo: null,
})

const PHOTO = ev('53fcfa39-1c55-8849-962c-2ccb499c5009', 'photo', 'Badge pickup at Moscone')
const START = ev('7c1facac-6669-8141-8c85-f63be14b15bb', 'trip_start', null)
/** A photo with a place, taken at 9:41:05 trip time (UTC−07:00). */
const PLACED: Ev = { ...PHOTO, t: '2026-06-26T16:41:05.250Z', coords: [-122.399972, 37.785035] }
/** The same photo with no place of its own, at the one the route lends it. */
const LENT: Ev = { ...PLACED, coordsFrom: 'route' }
const EDIT_NOTE = 'The page and the AI tools show the new text. The private archive keeps the original.'
const REPLY_NOTE = "The bot's reply to it is deleted too."
const MOVE_NOTE = 'The page and the AI tools show the new text, time and place. The private archive keeps the original.'

type FetchArgs = [url: string, init: RequestInit]
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('{"duplicate":false}', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The envelope of the `call`th request. */
async function sent(call = 0): Promise<Record<string, unknown> & { eventId: string; meta: Record<string, unknown> }> {
  return sentEvent(fetchMock.mock.calls[call]?.[1])
}

/** A response the test sends by hand, standing in for a request in flight. */
function respondLater() {
  let respond!: (res: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (respond = resolve)))
  return (res: Response) => act(async () => respond(res))
}

/** What a page is told of its dialog. */
const hostMocks = () => ({ onClose: vi.fn(), onLeave: vi.fn(), onFail: vi.fn<(message: string) => void>() })
/** How the page shows its dialog: without its event once that has left the page, off the screen, and with a newer event. */
interface Shown {
  gone?: boolean
  hidden?: boolean
  now?: Ev
}

function renderEdit(event: Ev = PHOTO, trip: TripMeta = TRIP) {
  const onAccepted = vi.fn<(changes: OwnerChange[]) => void>()
  const onDelete = vi.fn()
  const host = hostMocks()
  const dialogFor = ({ gone = false, hidden = false, now = event }: Shown = {}) => (
    <EditEventDialog
      event={now}
      gone={gone}
      trip={trip}
      events={[START, PLACED]}
      route={ROUTE}
      styleUrl="osm"
      apiBase={API}
      token={TOKEN}
      onAccepted={onAccepted}
      onDelete={onDelete}
      hidden={hidden}
      {...host}
    />
  )
  const utils = render(dialogFor())
  return { ...host, onAccepted, onDelete, rerender: (shown: Shown) => utils.rerender(dialogFor(shown)) }
}

const editDialog = (name = 'Edit caption') => screen.getByRole('dialog', { name })
const field = (name = 'Caption') => screen.getByRole('textbox', { name }) as HTMLTextAreaElement | HTMLInputElement
const save = () => screen.getByRole('button', { name: /^Sav/ }) as HTMLButtonElement
const type = (text: string, name?: string) => fireEvent.change(field(name), { target: { value: text } })
const description = (name?: string) =>
  document.getElementById(editDialog(name).getAttribute('aria-describedby')!)?.textContent
const time = () => screen.getByLabelText('Time') as HTMLInputElement
const setTime = (value: string) => fireEvent.change(time(), { target: { value } })
const latitude = () => screen.getByRole('textbox', { name: 'Latitude' }) as HTMLInputElement
const longitude = () => screen.getByRole('textbox', { name: 'Longitude' }) as HTMLInputElement
const setLatitude = (value: string) => fireEvent.change(latitude(), { target: { value } })
/** The text of the elements that describe `element`. */
const described = (element: Element) =>
  (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
    .trim()

describe('EditEventDialog', () => {
  it('opens on a field holding the text, titled by what the text is', () => {
    renderEdit()
    expect(editDialog().getAttribute('aria-modal')).toBe('true')
    expect(field().tagName).toBe('TEXTAREA')
    expect(field().value).toBe('Badge pickup at Moscone')
    expect(document.activeElement).toBe(field())
    expect(description()).toBe(MOVE_NOTE)
  })

  it('keeps Save off until the text changes', () => {
    renderEdit()
    expect(save().disabled).toBe(true)
    type('  Badge pickup at Moscone \n')
    expect(save().disabled).toBe(true)
    type('Corrected caption')
    expect(save().disabled).toBe(false)
  })

  it('counts a text that the page has got meanwhile as no change', () => {
    const { rerender } = renderEdit()
    type('Corrected caption')
    rerender({ now: { ...PHOTO, text: 'Corrected caption' } })
    expect(save().disabled).toBe(true)
    type('Corrected caption, again')
    expect(save().disabled).toBe(false)
  })

  it('lets the owner clear a caption', () => {
    renderEdit()
    type('')
    expect(save().disabled).toBe(false)
  })

  it('renames the trip in a text field holding the trip name, and keeps Save off for an empty name', () => {
    renderEdit(START)
    expect(field('Trip name').tagName).toBe('INPUT')
    expect(field('Trip name').value).toBe('SF · Jun 2026')
    expect(screen.getByRole('dialog', { name: 'Rename trip' })).toBeTruthy()
    type('   ', 'Trip name')
    expect(save().disabled).toBe(true)
    type('San Francisco, one day', 'Trip name')
    expect(save().disabled).toBe(false)
  })

  it('sends the trimmed text as an event_edit and reports the change on a 202', async () => {
    const respond = respondLater()
    const { onAccepted, onClose } = renderEdit()
    type('  Corrected caption  ')
    fireEvent.click(save())

    expect(save().textContent).toBe('Saving…')
    expect(save().disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false)

    await respond(new Response('{"duplicate":false}', { status: 202 }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/produce`)
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    const envelope = await sent()
    expect(envelope).toMatchObject({
      type: 'event_edit',
      tripId: TRIP.id,
      text: 'Corrected caption',
      meta: { targetEventId: PHOTO.id },
    })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted.mock.calls[0]?.[0]).toEqual([
      {
        kind: 'text',
        eventId: PHOTO.id,
        text: 'Corrected caption',
        from: 'Badge pickup at Moscone',
        acceptedAt: expect.any(Number),
      },
    ])
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renames with the trip_start event as the target', async () => {
    const { onAccepted } = renderEdit(START)
    type('San Francisco, one day', 'Trip name')
    await act(async () => fireEvent.click(save()))
    expect(await sent()).toMatchObject({ text: 'San Francisco, one day', meta: { targetEventId: START.id } })
    expect(onAccepted.mock.calls[0]?.[0]).toMatchObject([{ kind: 'text', eventId: START.id, from: 'SF · Jun 2026' }])
  })

  it('shows a refusal in an alert, keeps the text, and turns Save back on', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"a trip needs a name"}', { status: 400 }))
    const { onAccepted, onClose } = renderEdit()
    type('Corrected caption')
    await act(async () => fireEvent.click(save()))

    expect(screen.getByRole('alert').textContent).toBe('Edit failed: a trip needs a name')
    expect(field().value).toBe('Corrected caption')
    expect(save().disabled).toBe(false)
    expect(save().textContent).toBe('Save')
    expect(onAccepted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('sends the same eventId when the owner tries the same text again', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('<html>bad gateway</html>', { status: 502 }))
    const { onAccepted } = renderEdit()
    type('Corrected caption')
    await act(async () => fireEvent.click(save()))
    expect(screen.getByRole('alert').textContent).toBe('Edit failed: HTTP 502 from the server. Trying again is safe.')

    await act(async () => fireEvent.click(save()))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await sent(1)).eventId).toBe((await sent(0)).eventId)
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('sends a new eventId for a different text', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"nope"}', { status: 400 }))
    renderEdit()
    type('Corrected caption')
    await act(async () => fireEvent.click(save()))
    type('Corrected caption, again')
    await act(async () => fireEvent.click(save()))
    expect((await sent(1)).eventId).not.toBe((await sent(0)).eventId)
    expect((await sent(1)).text).toBe('Corrected caption, again')
  })

  it('saves on Cmd+Enter or Ctrl+Enter in the text area, and Enter alone adds a line', async () => {
    renderEdit()
    type('Corrected caption')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => fireEvent.keyDown(field(), { key: 'Enter', metaKey: true }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send on Ctrl+Enter while Save is off', () => {
    renderEdit()
    fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says so when the event leaves the page while the dialog is open', () => {
    const { rerender, onClose } = renderEdit()
    rerender({ gone: true })
    // The owner may be typing. On the Close button the next space would drop the draft.
    expect(document.activeElement).toBe(within(editDialog()).getByText('This event is no longer on the page.'))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('offers Delete for a type that can be deleted, with the focus on the pressed button, and none for the trip start', () => {
    const { onDelete } = renderEdit()
    const remove = screen.getByRole('button', { name: 'Delete photo…' })
    fireEvent.click(remove)
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(remove)
    expect(editDialog()).toBeTruthy()
    cleanup()
    renderEdit(START)
    expect(within(screen.getByRole('dialog', { name: 'Rename trip' })).queryByRole('button', { name: /Delete/ })).toBeNull()
  })

  it.each(['Close', 'Escape'])('leaves the screen at %s while the edit runs, and hands the page its failure', async (by) => {
    const respond = respondLater()
    const { rerender, onClose, onLeave, onFail } = renderEdit()
    type('Corrected caption')
    fireEvent.click(save())
    if (by === 'Escape') fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    else fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onLeave).toHaveBeenCalledTimes(1)
    rerender({ hidden: true })
    expect(screen.queryByRole('dialog')).toBeNull()

    // The event can leave the page meanwhile.
    rerender({ hidden: true, gone: true })
    await respond(new Response('{"error":"nope"}', { status: 400 }))
    expect(onFail).toHaveBeenCalledWith('Edit failed: nope')
    expect(onClose).not.toHaveBeenCalled()

    rerender({})
    expect(field().value).toBe('Corrected caption')
    expect(screen.getByRole('alert').textContent).toBe('Edit failed: nope')
    await act(async () => fireEvent.click(save()))
    expect((await sent(1)).eventId).toBe((await sent(0)).eventId)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the form for the answer when the event leaves the page while its edit runs', async () => {
    const respond = respondLater()
    const { rerender } = renderEdit()
    type('Corrected caption')
    fireEvent.click(save())
    rerender({ gone: true })
    await respond(new Response('{"error":"nope"}', { status: 400 }))
    expect(screen.getByRole('alert').textContent).toBe('Edit failed: nope')
    expect(field().value).toBe('Corrected caption')
  })
})

describe('EditEventDialog: time and place', () => {
  // Times on the page show in the reader's zone; these tests read as New York.
  const zone = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'America/New_York'
  })
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it('adds Time and Place for a type that can move, and says the dialog changes all three', () => {
    renderEdit(PLACED)
    expect(time().type).toBe('datetime-local')
    expect(time().step).toBe('1')
    expect(screen.getByRole('group', { name: 'Place' })).toBeTruthy()
    expect(latitude().value).toBe('37.785035')
    expect(longitude().value).toBe('-122.399972')
    expect(description()).toBe(MOVE_NOTE)
    expect(document.activeElement).toBe(field())
  })

  it.each(['trip_start', 'trip_summary'] as const)('has no Time or Place for a %s event', (eventType) => {
    renderEdit(ev('3d1c7d0e-0d0e-4d5c-9a43-0c5a8f1d2e77', eventType, 'One long day on foot.'))
    expect(screen.queryByLabelText('Time')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Place' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Latitude' })).toBeNull()
    expect(description(eventType === 'trip_start' ? 'Rename trip' : 'Edit summary')).toBe(EDIT_NOTE)
  })

  it("shows the time at the trip's offset, within the trip, with the reader's own time beneath", () => {
    renderEdit(PLACED)
    expect(time().value).toBe('2026-06-26T09:41:05')
    expect(time().min).toBe('2026-06-26T09:30:00')
    expect(time().max).toBe('2026-06-26T12:09:14')
    expect(described(time())).toBe('Trip time (UTC−07:00). On the page it shows as Jun 26 · 12:41 PM, your local time.')
  })

  it("follows the new time in the reader's line", () => {
    renderEdit(PLACED)
    setTime('2026-06-26T10:41')
    expect(described(time())).toBe('Trip time (UTC−07:00). On the page it shows as Jun 26 · 1:41 PM, your local time.')
  })

  it("leaves the reader's time out when the reader is in the trip's zone", () => {
    process.env.TZ = 'America/Los_Angeles'
    renderEdit(PLACED)
    expect(described(time())).toBe('Trip time (UTC−07:00).')
  })

  it("uses the browser's zone, and says so, on a page without the trip's offset", () => {
    renderEdit(PLACED, { ...TRIP, tzOffsetMin: null })
    expect(time().value).toBe('2026-06-26T12:41:05')
    expect(described(time())).toBe('Your time zone (UTC−04:00).')
  })

  it('counts a time that names the same instant as no change', () => {
    renderEdit()
    setTime('2026-06-26T09:41')
    expect(save().disabled).toBe(true)
    setTime('2026-06-26T09:42')
    expect(save().disabled).toBe(false)
    setTime('2026-06-26T09:41:00')
    expect(save().disabled).toBe(true)
  })

  it('sends :00 seconds for a value without seconds, as Chromium writes a time at :00', async () => {
    const { onAccepted } = renderEdit(PLACED)
    // The owner sets the seconds of 09:41:05 to 00.
    setTime('2026-06-26T09:41')
    expect(save().disabled).toBe(false)
    await act(async () => fireEvent.click(save()))

    expect((await sent()).meta).toEqual({ targetEventId: PLACED.id, newCreatedAt: '2026-06-26T16:41:00.250Z' })
    expect(onAccepted).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'time', eventId: PLACED.id, t: '2026-06-26T16:41:00.250Z' }),
    ])
  })

  it("keeps the event's own seconds on the iPhone, whose picker sets whole minutes", async () => {
    // WebKit on iOS is told by this property.
    vi.stubGlobal('CSS', { supports: (property: string) => property === '-webkit-touch-callout' })
    renderEdit(PLACED)
    setTime('2026-06-26T10:41')
    expect(save().disabled).toBe(false)
    // Back at the photo's own minute: no change.
    setTime('2026-06-26T09:41')
    expect(save().disabled).toBe(true)
    setTime('2026-06-26T10:41')
    await act(async () => fireEvent.click(save()))
    expect((await sent()).meta).toEqual({ targetEventId: PLACED.id, newCreatedAt: '2026-06-26T17:41:05.250Z' })
  })

  it("counts the event's own minute as no change in the hour that comes twice when summer time ends", () => {
    vi.stubGlobal('CSS', { supports: (property: string) => property === '-webkit-touch-callout' })
    // The page has no offset. New York turned its clocks back from 2 AM to 1 AM, and the photo is from after that.
    const late: Ev = { ...PLACED, t: '2026-11-01T06:41:05.250Z' }
    renderEdit(late, { ...TRIP, startedAt: '2026-10-31T12:00:00.000Z', endedAt: '2026-11-02T12:00:00.000Z', tzOffsetMin: null })
    expect(time().value).toBe('2026-11-01T01:41:05')
    expect(described(time())).toBe('Your time zone (UTC−05:00).')
    setTime('2026-11-01T01:41')
    expect(described(time())).toBe('Your time zone (UTC−05:00).')
    expect(save().disabled).toBe(true)
  })

  it('saves a new caption on a photo whose time lies outside the trip, and leaves its time alone', async () => {
    // A photo taken before the trip started, at 8:58 trip time.
    const early: Ev = { ...PLACED, t: '2026-06-26T15:58:12.000Z' }
    renderEdit(early)
    expect(time().min).toBe('2026-06-26T09:30:00')
    type('Corrected caption')
    expect(save().disabled).toBe(false)
    await act(async () => fireEvent.click(save()))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await sent()).toMatchObject({ text: 'Corrected caption', meta: { targetEventId: early.id } })
    expect((await sent()).meta).not.toHaveProperty('newCreatedAt')
  })

  it.each([
    ['2026-06-26T09:29', 'That is before the trip started.'],
    ['2026-06-26T12:10', 'That is after the trip ended.'],
    ['', 'Enter a date and time.'],
  ])('keeps Save off for the time %j and says why', (value, problem) => {
    renderEdit(PLACED)
    type('Corrected caption')
    setTime(value)
    expect(save().disabled).toBe(true)
    expect(time().getAttribute('aria-invalid')).toBe('true')
    expect(described(time())).toContain(problem)
  })

  it('refuses a time in the future on a live trip, whose field ends now', () => {
    renderEdit(PLACED, { ...TRIP, endedAt: null, status: 'live' })
    expect(time().max).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
    setTime('2099-06-26T10:00')
    expect(described(time())).toContain('That time is in the future.')
    expect(save().disabled).toBe(true)
  })

  it('sends a new time alone, with text: null, and reports a time change', async () => {
    const respond = respondLater()
    const { onAccepted } = renderEdit(PLACED)
    setTime('2026-06-26T10:41:05')
    fireEvent.click(save())
    expect(time().disabled).toBe(true)
    expect(latitude().disabled).toBe(true)
    await respond(new Response('{"duplicate":false}', { status: 202 }))

    const envelope = await sent()
    expect(envelope.text).toBeNull()
    expect(envelope.meta).toEqual({ targetEventId: PLACED.id, newCreatedAt: '2026-06-26T17:41:05.250Z' })
    expect(onAccepted).toHaveBeenCalledWith([
      {
        kind: 'time',
        eventId: PLACED.id,
        t: '2026-06-26T17:41:05.250Z',
        from: '2026-06-26T16:41:05.250Z',
        acceptedAt: expect.any(Number),
      },
    ])
  })

  it('sends a new place alone, and reports where the event was', async () => {
    const { onAccepted } = renderEdit(PLACED)
    fireEvent.change(latitude(), { target: { value: '37.8024' } })
    fireEvent.change(longitude(), { target: { value: '-122.4058' } })
    await act(async () => fireEvent.click(save()))

    const envelope = await sent()
    expect(envelope.text).toBeNull()
    expect(envelope.meta).toEqual({ targetEventId: PLACED.id, place: { lat: 37.8024, lon: -122.4058 } })
    expect(onAccepted).toHaveBeenCalledWith([
      {
        kind: 'place',
        eventId: PLACED.id,
        coords: [-122.4058, 37.8024],
        from: [-122.399972, 37.785035],
        lent: false,
        acceptedAt: expect.any(Number),
      },
    ])
  })

  it('sends text, time and place in one event_edit, and reports three changes accepted together', async () => {
    const { onAccepted } = renderEdit(PLACED)
    type('Corrected caption')
    setTime('2026-06-26T10:41:05')
    fireEvent.paste(latitude(), { clipboardData: { getData: () => '37.8024, -122.4058' } })
    await act(async () => fireEvent.click(save()))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await sent()).toMatchObject({
      type: 'event_edit',
      text: 'Corrected caption',
      meta: {
        targetEventId: PLACED.id,
        newCreatedAt: '2026-06-26T17:41:05.250Z',
        place: { lat: 37.8024, lon: -122.4058 },
      },
    })
    const changes = onAccepted.mock.calls[0]![0]
    expect(changes.map((change) => change.kind)).toEqual(['text', 'time', 'place'])
    expect(new Set(changes.map((change) => change.acceptedAt)).size).toBe(1)
  })

  it('goes on with what the owner entered when the event has left the page and is there again', async () => {
    const { rerender } = renderEdit(PLACED)
    type('Corrected caption')
    setTime('2026-06-26T09:50')
    fireEvent.change(latitude(), { target: { value: '37.8024' } })
    fireEvent.change(longitude(), { target: { value: '-122.4058' } })
    rerender({ gone: true })
    expect(editDialog().textContent).toContain('This event is no longer on the page.')
    rerender({})
    expect(field().value).toBe('Corrected caption')
    expect(time().value).toBe('2026-06-26T09:50')
    expect(latitude().value).toBe('37.8024')
    expect(longitude().value).toBe('-122.4058')
    await act(async () => fireEvent.click(save()))
    expect(await sent()).toMatchObject({
      text: 'Corrected caption',
      meta: { newCreatedAt: '2026-06-26T16:50:00.250Z', place: { lat: 37.8024, lon: -122.4058 } },
    })
  })

  it('removes the place with place: null', async () => {
    const { onAccepted } = renderEdit(PLACED)
    expect(save().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove place' }))
    expect(save().disabled).toBe(false)
    await act(async () => fireEvent.click(save()))

    expect((await sent()).meta).toEqual({ targetEventId: PLACED.id, place: null })
    expect(onAccepted).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'place', eventId: PLACED.id, coords: null, from: PLACED.coords }),
    ])
  })

  describe('a place the route lends the event', () => {
    const removeButton = () => screen.queryByRole('button', { name: 'Remove place' })
    const followsRoute = () => screen.queryByText(/^The event has no place of its own, so it follows the route\./)

    it('has no Remove place, and says that the event follows the route', () => {
      renderEdit(LENT)
      expect(latitude().value).toBe('37.785035')
      expect(removeButton()).toBeNull()
      expect(described(latitude())).toBe(followsRoute()?.textContent)
    })

    it("has Remove place for the event's own place, and on a page without the mark", () => {
      renderEdit(PLACED)
      expect(removeButton()).toBeTruthy()
      expect(followsRoute()).toBeNull()
    })

    it('counts two empty fields as no change, and saves the other fields', async () => {
      const { onAccepted } = renderEdit(LENT)
      fireEvent.change(latitude(), { target: { value: '' } })
      fireEvent.change(longitude(), { target: { value: '' } })
      expect(save().disabled).toBe(true)
      type('Corrected caption')
      await act(async () => fireEvent.click(save()))
      expect((await sent()).meta).toEqual({ targetEventId: LENT.id })
      expect(onAccepted.mock.calls[0]?.[0]).toMatchObject([{ kind: 'text', eventId: LENT.id }])
    })

    it('takes a new place, which becomes its own', async () => {
      const { onAccepted } = renderEdit(LENT)
      fireEvent.paste(latitude(), { clipboardData: { getData: () => '37.8024, -122.4058' } })
      expect(followsRoute()).toBeNull()
      await act(async () => fireEvent.click(save()))
      expect((await sent()).meta).toEqual({ targetEventId: LENT.id, place: { lat: 37.8024, lon: -122.4058 } })
      expect(onAccepted).toHaveBeenCalledWith([
        {
          kind: 'place',
          eventId: LENT.id,
          coords: [-122.4058, 37.8024],
          from: LENT.coords,
          lent: true,
          acceptedAt: expect.any(Number),
        },
      ])
    })
  })

  it('keeps Save off while a coordinate field names no place', () => {
    renderEdit(PLACED)
    type('Corrected caption')
    fireEvent.change(latitude(), { target: { value: 'north' } })
    expect(save().disabled).toBe(true)
  })

  it('counts a place moved back as no change', () => {
    renderEdit(PLACED)
    fireEvent.change(latitude(), { target: { value: '37.8' } })
    expect(save().disabled).toBe(false)
    fireEvent.change(latitude(), { target: { value: '37.785035' } })
    expect(save().disabled).toBe(true)
  })

  it('sends the same eventId when the owner tries the same move again', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('<html>bad gateway</html>', { status: 502 }))
    renderEdit(PLACED)
    setTime('2026-06-26T10:41:05')
    await act(async () => fireEvent.click(save()))
    await act(async () => fireEvent.click(save()))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await sent(1)).eventId).toBe((await sent(0)).eventId)
  })

  it('leaves alone a text that the owner did not touch and the page got anew while the dialog was open', async () => {
    const { onAccepted, rerender } = renderEdit(PLACED)
    rerender({ now: { ...PLACED, text: 'From the phone.' } })
    expect(save().disabled).toBe(true)
    setTime('2026-06-26T10:41:05')
    await act(async () => fireEvent.click(save()))
    expect((await sent()).text).toBeNull()
    expect(onAccepted.mock.calls[0]?.[0]).toMatchObject([{ kind: 'time' }])
  })

  it('sends the same event again when the owner has put the time back, which the field writes without its :00', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('<html>bad gateway</html>', { status: 502 }))
    renderEdit()
    type('Corrected caption')
    await act(async () => fireEvent.click(save()))
    setTime('2026-06-26T09:50')
    setTime('2026-06-26T09:41')
    await act(async () => fireEvent.click(save()))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await sent(1)).toEqual(await sent(0))
  })

  it('sends the same event again after a failure, also when the page has got a newer text meanwhile', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('<html>bad gateway</html>', { status: 502 }))
    const { rerender } = renderEdit(PLACED)
    setTime('2026-06-26T10:41:05')
    await act(async () => fireEvent.click(save()))
    rerender({ now: { ...PLACED, text: 'From the phone.' } })
    await act(async () => fireEvent.click(save()))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await sent(0)).text).toBeNull()
    expect(await sent(1)).toEqual(await sent(0))
  })

  it.each([
    ['time', () => setTime('2026-06-26T10:41:05'), () => setTime('2026-06-26T10:42:05')],
    ['place', () => setLatitude('37.8024'), () => setLatitude('37.8025')],
  ])('sends a new eventId for a different %s', async (_field, first, second) => {
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"nope"}', { status: 400 }))
    renderEdit(PLACED)
    first()
    await act(async () => fireEvent.click(save()))
    second()
    await act(async () => fireEvent.click(save()))
    const [before, after] = [await sent(0), await sent(1)]
    expect(after.eventId).not.toBe(before.eventId)
    expect(after.meta).not.toEqual(before.meta)
  })

  describe('an edit whose answer was lost', () => {
    const EDITED: Ev = {
      ...PLACED,
      text: 'Corrected caption',
      t: '2026-06-26T17:41:05.250Z',
      coords: [PLACED.coords![0], 37.8024],
    }
    /** Changes the text, the time and the place, saves, and loses the answer. The page then has `now`. */
    const loseAnswer = async (now: Ev) => {
      fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))
      const { rerender, onAccepted } = renderEdit(PLACED)
      type(EDITED.text!)
      setTime('2026-06-26T10:41:05')
      setLatitude('37.8024')
      await act(async () => fireEvent.click(save()))
      expect(screen.getByRole('alert').textContent).toMatch(/trying again is safe\.$/)
      rerender({ now })
      return onAccepted
    }

    it.each([
      ['all of it', EDITED],
      ['its text alone', { ...PLACED, text: EDITED.text }],
    ])('goes out again as the same event once the page shows %s', async (_part, now) => {
      const onAccepted = await loseAnswer(now)
      expect(save().disabled).toBe(false)
      await act(async () => fireEvent.click(save()))
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(await sent(1)).toEqual(await sent(0))
      expect(onAccepted.mock.calls[0]?.[0]).toMatchObject([
        { kind: 'text', text: EDITED.text },
        { kind: 'time', t: EDITED.t },
        { kind: 'place', coords: EDITED.coords },
      ])
    })

    it('goes out again only while the form holds what was sent', async () => {
      await loseAnswer(EDITED)
      type(PLACED.text!)
      expect(save().disabled).toBe(true)
      type(EDITED.text!)
      expect(save().disabled).toBe(false)
    })
  })

  it("shows the API's reason when it refuses a time", async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response('{"error":"meta.newCreatedAt is before the trip, which started at 2026-06-26T16:30:00.000Z"}', {
          status: 400,
        }),
    )
    renderEdit(PLACED)
    setTime('2026-06-26T10:41:05')
    await act(async () => fireEvent.click(save()))
    expect(screen.getByRole('alert').textContent).toBe(
      'Edit failed: meta.newCreatedAt is before the trip, which started at 2026-06-26T16:30:00.000Z',
    )
    expect(save().disabled).toBe(false)
  })
})

function renderDelete(replied = false) {
  const onAccepted = vi.fn<(change: OwnerChange) => void>()
  const host = hostMocks()
  const dialogFor = ({ gone = false, hidden = false }: Shown = {}) => (
    <DeleteEventDialog
      event={PHOTO}
      gone={gone}
      replied={replied}
      tripId={TRIP.id}
      apiBase={API}
      token={TOKEN}
      onAccepted={onAccepted}
      hidden={hidden}
      {...host}
    />
  )
  const utils = render(dialogFor())
  return { ...host, onAccepted, rerender: (shown: Shown) => utils.rerender(dialogFor(shown)) }
}

const confirmDialog = () => screen.getByRole('alertdialog', { name: 'Delete this photo?' })
const deleteButton = () => within(confirmDialog()).getByRole('button', { name: /^Delet/ }) as HTMLButtonElement

describe('DeleteEventDialog', () => {
  it("asks with the type's noun and says what a delete does, with Cancel focused", () => {
    renderDelete()
    expect(confirmDialog().textContent).toContain(
      'It leaves the page, the map and the AI tools. This cannot be undone from the website or the app. The private archive keeps the original.',
    )
    expect(document.activeElement).toBe(within(confirmDialog()).getByRole('button', { name: 'Cancel' }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("says that the bot's reply is deleted too when the page shows one, and nothing of a reply otherwise", () => {
    renderDelete(true)
    expect(confirmDialog().textContent).toContain(
      `It leaves the page, the map and the AI tools. ${REPLY_NOTE} This cannot be undone from the website or the app.`,
    )
    cleanup()
    renderDelete()
    expect(confirmDialog().textContent).not.toContain('reply')
  })

  it('names the event by its first words and its time', () => {
    renderDelete()
    expect(described(confirmDialog())).toMatch(`“Badge pickup at Moscone” · ${formatDayTime(PHOTO.t)}`)
  })

  it('sends one event_delete and reports the change', async () => {
    const respond = respondLater()
    const { onAccepted, onClose } = renderDelete()
    waitToConfirm()
    fireEvent.click(deleteButton())
    fireEvent.click(deleteButton())
    expect(deleteButton().textContent).toBe('Deleting…')

    await respond(new Response('{"duplicate":false}', { status: 202 }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await sent()).toMatchObject({
      type: 'event_delete',
      tripId: TRIP.id,
      text: null,
      meta: { targetEventId: PHOTO.id },
    })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledWith({ kind: 'delete', eventId: PHOTO.id, acceptedAt: expect.any(Number) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a refusal in the dialog, and a retry sends the same eventId', async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response('{"error":"missing or invalid bearer token"}', { status: 401 }),
    )
    const { onAccepted } = renderDelete()
    waitToConfirm()
    await act(async () => fireEvent.click(deleteButton()))
    expect(screen.getByRole('alert').textContent).toBe(
      'Delete failed: missing or invalid bearer token. Check the owner token in the gear menu.',
    )
    expect(onAccepted).not.toHaveBeenCalled()

    await act(async () => fireEvent.click(deleteButton()))
    expect((await sent(1)).eventId).toBe((await sent(0)).eventId)
    expect(onAccepted).toHaveBeenCalledTimes(1)
  })

  it('says so when the event leaves the page while it asks', () => {
    const { onClose, rerender } = renderDelete()
    rerender({ gone: true })
    const gone = screen.getByRole('dialog', { name: 'Delete this photo?' })
    expect(gone.textContent).toContain('This event is no longer on the page.')
    expect(within(gone).queryByRole('button', { name: 'Delete' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the question for the answer when the event leaves the page while its delete runs', async () => {
    const respond = respondLater()
    const { onLeave, onFail, rerender } = renderDelete()
    waitToConfirm()
    fireEvent.click(deleteButton())
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Close' }))
    expect(onLeave).toHaveBeenCalledTimes(1)
    rerender({ hidden: true, gone: true })
    await respond(new Response('{"error":"nope"}', { status: 400 }))
    expect(onFail).toHaveBeenCalledWith('Delete failed: nope')
    rerender({ gone: true })
    expect(within(confirmDialog()).getByRole('alert').textContent).toBe('Delete failed: nope')
  })
})
