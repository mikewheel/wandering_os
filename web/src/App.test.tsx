import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import archivedFile from '../public/fixtures/sf-archived/data.json'
import liveFile from '../public/fixtures/sf-live/data.json'
import liveInfoFile from '../public/fixtures/sf-live/live.json'
import App from './App'
import { OWNER_TOKEN_KEY } from './components/OwnerMode'
import type { InsertEnvelope, OwnerTrip } from './lib/owner'
import {
  ELSEWHERE_STATUS,
  OVERLAY_TTL_MS,
  REFETCH_DELAYS_MS,
  ROUTE_PLACE_STATUS,
  UP_TO_DATE_STATUS,
} from './lib/ownerChanges'
import { eventName } from './lib/ownerRules'
import { REPUBLISH_LOOK_TIMES_MS } from './lib/republish'
import { toLocalInputValue } from './lib/tripTime'
import { waitToConfirm } from './test-confirm'
import { sentEvent } from './test-produce'
import type { Ev, LiveInfo, TripData } from './types'

/**
 * The trip page as the owner uses it after an edit: the page draws the change
 * over the last data.json and loads data.json again until the file shows it.
 * `fetch` stands in for the site and the API, and the test decides when each
 * load of data.json answers and with what.
 */

// jsdom has no WebGL: the map fails to start, as it does in such a browser,
// and the rest of the page renders without it.
vi.mock('./lib/maplibre', () => {
  class NoWebGl {
    constructor() {
      throw new Error('WebGL is not available')
    }
  }
  return { maplibregl: { Map: NoWebGl, Marker: NoWebGl, Popup: NoWebGl, NavigationControl: NoWebGl } }
})

const archived = archivedFile as unknown as TripData
const live = liveFile as unknown as TripData
const OWNER_PAGE = '/?trip=fixtures/sf-archived&api=/mock-api'
const LIVE_PAGE = '/?trip=fixtures/sf-live&api=/mock-api'
/** How often a live page loads data.json and live.json again. */
const POLL_MS = 30_000
// Card 2 is a photo with a place of its own, and card 3 a note at one the
// route lends it; card 7 is a photo whose caption asks the bot something, and
// card 8 the reply; card 9 is a note at 11:03:41 trip time.
const PHOTO = archived.events[1]!
const NOTE = archived.events[2]!
const QUESTION = archived.events[6]!
const REPLY = archived.events[7]!
const FERRY = archived.events[8]!
const CAPTION = 'Badge pickup at Moscone, with the lanyard counted twice.'
const NOTE_TEXT = 'Three people said agentic before the coffee ran out.'

const withText = (trip: TripData, id: string, text: string): TripData => ({
  ...trip,
  events: trip.events.map((e) => (e.id === id ? { ...e, text } : e)),
})

/** The trip as the publisher writes it once an event has a new time: in time order. */
const withTime = (trip: TripData, id: string, t: string): TripData => ({
  ...trip,
  events: trip.events.map((e) => (e.id === id ? { ...e, t } : e)).sort((a, b) => Date.parse(a.t) - Date.parse(b.t)),
})

/** The trip with the event at `coords`: its own place, or one the route lends it. */
const withCoords = (
  trip: TripData,
  id: string,
  coords: [number, number] | null,
  coordsFrom?: Ev['coordsFrom'],
): TripData => ({
  ...trip,
  events: trip.events.map((e) => (e.id === id ? { ...e, coords, coordsFrom } : e)),
})

/** What the site serves for the trip, and how it answers. */
const site = {
  /** The folder of the trip's files. */
  folder: '/fixtures/sf-archived',
  published: archived,
  /** live.json, which an archived trip does not have. */
  live: null as LiveInfo | null,
  /** data.json answers 500. */
  failing: false,
  /** The next load of data.json waits for the test to answer it. */
  held: null as Promise<TripData> | null,
  /** The trip as the API has it, for the owner's screen of a trip that fails to load. */
  ownerTrip: null as OwnerTrip | null,
  /** The id of a trip that the API says was deleted. */
  deletedTrip: null as string | null,
  /** The API answers the events it gets only once this resolves. The connection drops when it rejects. */
  heldEvent: null as Promise<void> | null,
}

/** Serves the live sample trip, which counts as live for 6 hours after its last event. */
function serveLiveTrip() {
  vi.setSystemTime(Date.parse('2026-07-02T16:45:41.886Z'))
  site.folder = '/fixtures/sf-live'
  site.published = live
  site.live = liveInfoFile as LiveInfo
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
  if (url === `${site.folder}/data.json`) {
    const held = site.held
    site.held = null
    if (held) return json(200, await held)
    return site.failing ? json(500, { error: 'internal error' }) : json(200, site.published)
  }
  if (url === `${site.folder}/live.json` && site.live) return json(200, site.live)
  if (url === `${location.origin}/mock-api/v1/produce`) {
    await site.heldEvent
    return json(202, { duplicate: false })
  }
  if (site.deletedTrip && url === `${location.origin}/mock-api/v1/trips/${site.deletedTrip}`) {
    return json(410, { error: 'this trip was deleted' })
  }
  if (site.ownerTrip) {
    const trip = `${location.origin}/mock-api/v1/trips/${site.ownerTrip.tripId}`
    if (url === trip) return json(200, site.ownerTrip)
    if (url === `${trip}/publish`) return json(202, { status: 'publishing' })
  }
  return json(404, { error: 'not found' })
})

/**
 * The browser storage the owner token is kept in. Node 25 and later define
 * their own `localStorage`, which hides jsdom's, so each test gets this one.
 */
function memoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('fetch', fetchMock)
  localStorage.setItem(OWNER_TOKEN_KEY, 'owner-secret')
  site.folder = '/fixtures/sf-archived'
  site.published = archived
  site.live = null
  site.failing = false
  site.held = null
  site.ownerTrip = null
  site.deletedTrip = null
  site.heldEvent = null
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fetchMock.mockClear()
  window.history.replaceState(null, '', '/')
})

/** A trip that friends see, as the API has it. */
const ownerTrip = ({ trip }: TripData): OwnerTrip => ({
  tripId: trip.id,
  name: trip.name,
  startedAt: trip.startedAt,
  endedAt: trip.endedAt,
  status: trip.status,
  withheld: null,
  holdReleasedAt: null,
})

/** Moves the clock on and lets the loads it sets off answer. */
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

/** Holds the next load of data.json back; the function returned answers it with `trip`. */
function holdNextLoad(): (trip: TripData) => Promise<void> {
  let answer!: (trip: TripData) => void
  site.held = new Promise<TripData>((resolve) => (answer = resolve))
  return async (trip) => {
    answer(trip)
    await advance(0)
  }
}

/** Holds the API's answer to an event back, until the test lets it through or drops the connection. */
function holdEvent(): { accept: () => Promise<void>; drop: () => Promise<void> } {
  let accept!: () => void
  let drop!: (err: Error) => void
  const held = new Promise<void>((resolve, reject) => {
    accept = resolve
    drop = reject
  })
  site.heldEvent = held
  return {
    accept: async () => {
      accept()
      await advance(0)
    },
    drop: async () => {
      drop(new TypeError('Failed to fetch'))
      await advance(0)
    },
  }
}

async function openTrip(url: string) {
  window.history.replaceState(null, '', url)
  render(<App />)
  await advance(0)
  expect(screen.getByTestId('event-counter').textContent).toMatch(/^Event \d+ \/ \d+$/)
}

/** Changes the text of the card on screen with its Edit button and the dialog's Save. */
async function editCard(button: string, field: string, text: string) {
  fireEvent.click(screen.getByRole('button', { name: button }))
  const dialog = screen.getByRole('dialog', { name: button })
  fireEvent.change(within(dialog).getByRole('textbox', { name: field }), { target: { value: text } })
  await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
  await advance(0)
  expect(screen.queryByRole('dialog')).toBeNull()
}

/** Opens the edit dialog of the card on screen, fills it with `fill`, and saves. */
async function saveEdit(button: string, fill: (dialog: HTMLElement) => void) {
  fireEvent.click(screen.getByRole('button', { name: button }))
  const dialog = screen.getByRole('dialog', { name: button })
  fill(dialog)
  await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
  await advance(0)
  expect(screen.queryByRole('dialog')).toBeNull()
}

/** Fills the edit dialog's coordinates, for `saveEdit`. */
const enterPlace =
  ([lon, lat]: [number, number]) =>
  (dialog: HTMLElement) => {
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Latitude' }), { target: { value: String(lat) } })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Longitude' }), { target: { value: String(lon) } })
  }
const removeButton = () => screen.queryByRole('button', { name: 'Remove place' })
/** Presses the edit dialog's Remove place, for `saveEdit`. */
const removePlace = () => fireEvent.click(removeButton()!)

/** Deletes the event on screen with its Delete button and the dialog's Delete. */
async function deleteCard(button: string) {
  fireEvent.click(screen.getByRole('button', { name: button }))
  const dialog = screen.getByRole('alertdialog', { name: `${button.replace('Delete', 'Delete this')}?` })
  waitToConfirm()
  await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' })))
  await advance(0)
  expect(screen.queryByRole('alertdialog')).toBeNull()
}

const cardText = () => screen.getByTestId('event-card').textContent
const counterText = () => screen.getByTestId('event-counter').textContent
const ownerStatus = () => within(document.querySelector<HTMLElement>('.card-pane')!).getByRole('status').textContent
const pendingNote = () => screen.queryByText('updating the public page…')
const navButton = (name: 'Previous event' | 'Next event') =>
  within(document.querySelector<HTMLElement>('.card-nav')!).getByRole('button', { name })

describe('Viewer after an owner change', () => {
  it('keeps the newer file when a load answers after a newer one', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)

    // The first load after the edit waits; the publisher catches up meanwhile.
    const answerFirstLoad = holdNextLoad()
    await advance(5_000)
    site.published = withText(archived, PHOTO.id, CAPTION)
    await advance(7_000)
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
    expect(pendingNote()).toBeNull()

    // The file from before the publish arrives last.
    await answerFirstLoad(archived)
    expect(cardText()).toContain(CAPTION)
    expect(cardText()).not.toContain(PHOTO.text!)
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
  })

  it('keeps a change the API accepts while a load is on its way', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    const answerLoad = holdNextLoad()
    await advance(5_000)

    fireEvent.click(navButton('Next event'))
    await editCard('Edit note', 'Note', NOTE_TEXT)
    // The load started before the second edit and shows neither.
    await answerLoad(archived)

    expect(cardText()).toContain(NOTE_TEXT)
    expect(pendingNote()).not.toBeNull()
    fireEvent.click(navButton('Previous event'))
    expect(cardText()).toContain(CAPTION)
    expect(pendingNote()).not.toBeNull()
    expect(ownerStatus()).toBe('Saved. The public page updates within a minute.')
  })

  it('takes a change off the page when the public file has not shown it in 3 minutes', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)

    await advance(150_000)
    expect(cardText()).toContain(CAPTION)
    expect(pendingNote()).not.toBeNull()
    expect(ownerStatus()).toBe('Saved. The public page updates within a minute.')

    await advance(OVERLAY_TTL_MS - 150_000)
    expect(cardText()).toContain(PHOTO.text!)
    expect(cardText()).not.toContain(CAPTION)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
  })

  it('counts no change as missing when a newer edit made on the phone replaced it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)

    site.published = withText(archived, PHOTO.id, 'From the phone.')
    await advance(150_000)
    expect(cardText()).toContain(CAPTION)
    expect(pendingNote()).not.toBeNull()

    await advance(OVERLAY_TTL_MS - 150_000)
    expect(cardText()).toContain('From the phone.')
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
  })

  it('takes a change off the page at 3 minutes when data.json cannot be loaded', async () => {
    await openTrip(`${OWNER_PAGE}#e=${NOTE.id}`)
    await editCard('Edit note', 'Note', NOTE_TEXT)
    site.failing = true

    await advance(150_000)
    expect(cardText()).toContain(NOTE_TEXT)
    expect(pendingNote()).not.toBeNull()

    await advance(OVERLAY_TTL_MS - 150_000)
    expect(cardText()).toContain(NOTE.text!)
    expect(cardText()).not.toContain(NOTE_TEXT)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(
      'The public page could not be checked for 1 change. Reload to check, or Re-publish from the gear menu.',
    )
  })

  it("takes the bot's reply off the page with its deleted question, and brings both back at 3 minutes", async () => {
    expect(REPLY).toMatchObject({ type: 'bot_reply', replyTo: QUESTION.id })
    await openTrip(`${OWNER_PAGE}#e=${QUESTION.id}`)
    expect(counterText()).toBe('Event 7 / 16')
    await deleteCard('Delete photo')
    expect(counterText()).toBe('Event 7 / 14')
    expect(cardText()).toContain(FERRY.text!)
    expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')

    await advance(OVERLAY_TTL_MS)
    expect(counterText()).toBe('Event 9 / 16')
    expect(cardText()).toContain(FERRY.text!)
    expect(ownerStatus()).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
    fireEvent.click(navButton('Previous event'))
    expect(cardText()).toContain(REPLY.text!)
  })

  it("says before a delete that the bot's reply goes too, while the page shows one", async () => {
    await openTrip(`${OWNER_PAGE}#e=${QUESTION.id}`)
    const question = () => screen.getByRole('alertdialog', { name: 'Delete this photo?' }).textContent
    fireEvent.click(screen.getByRole('button', { name: 'Delete photo' }))
    expect(question()).toContain("The bot's reply to it is deleted too.")
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    fireEvent.click(navButton('Next event'))
    await deleteCard('Delete reply')
    fireEvent.click(navButton('Previous event'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete photo' }))
    expect(question()).not.toContain('reply')
  })

  it('shows the next event when the reply to the deleted question is listed before it', async () => {
    // The question was moved to a later time than its reply and the Ferry Building note.
    site.published = withTime(archived, QUESTION.id, '2026-06-26T18:04:00.000Z')
    const next = site.published.events[9]!
    await openTrip(`${OWNER_PAGE}#e=${QUESTION.id}`)
    expect(counterText()).toBe('Event 9 / 16')
    await deleteCard('Delete photo')
    expect(counterText()).toBe('Event 8 / 14')
    expect(cardText()).toContain(next.text!)
  })

  it('keeps a moved event selected at its new place in the list until the page has it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${FERRY.id}`)
    expect(counterText()).toBe('Event 9 / 16')
    await saveEdit('Edit note', (dialog) =>
      fireEvent.change(within(dialog).getByLabelText('Time'), { target: { value: '2026-06-26T10:03:41' } }),
    )
    expect(counterText()).toBe('Event 5 / 16')
    expect(cardText()).toContain(FERRY.text!)
    expect(pendingNote()).not.toBeNull()
    expect(ownerStatus()).toBe('Saved. The public page updates within a minute.')

    site.published = withTime(archived, FERRY.id, '2026-06-26T17:03:41.469Z')
    await advance(5_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
    expect(counterText()).toBe('Event 5 / 16')
    expect(cardText()).toContain(FERRY.text!)
  })

  it('says so when the page shows a new place somewhere else', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await saveEdit('Edit caption', enterPlace([-122.4058, 37.8024]))
    expect(pendingNote()).not.toBeNull()
    expect(ownerStatus()).toBe('Saved. The public page updates within a minute.')

    // The spot is inside a mask zone, and the page shows the zone's decoy.
    site.published = withCoords(archived, PHOTO.id, [-122.41, 37.79])
    await advance(5_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(ELSEWHERE_STATUS)
  })

  it("is up to date once the page marks a removed place as the route's, also at the same spot", async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await saveEdit('Edit caption', removePlace)
    expect(pendingNote()).not.toBeNull()

    site.published = withCoords(archived, PHOTO.id, PHOTO.coords, 'route')
    await advance(5_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
    // The place is now the route's, so there is none to remove.
    fireEvent.click(screen.getByRole('button', { name: 'Edit caption' }))
    expect(removeButton()).toBeNull()
  })

  it("treats a place given to an event on the route's as its own until the page has it, and after", async () => {
    expect(NOTE.coordsFrom).toBe('route')
    const pick: [number, number] = [-122.4058, 37.8024]
    const press = (name: 'Edit note' | 'Cancel') => fireEvent.click(screen.getByRole('button', { name }))
    await openTrip(`${OWNER_PAGE}#e=${NOTE.id}`)
    press('Edit note')
    expect(removeButton()).toBeNull()
    press('Cancel')

    await saveEdit('Edit note', enterPlace(pick))
    press('Edit note')
    expect(removeButton()).not.toBeNull()
    press('Cancel')

    // A load from before the edit still marks the place, and settles nothing.
    await advance(5_000)
    expect(pendingNote()).not.toBeNull()
    site.published = withCoords(archived, NOTE.id, pick)
    await advance(7_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
    press('Edit note')
    expect(removeButton()).not.toBeNull()
  })

  it('says where a removed place the page keeps after 3 minutes can come from, and points to Re-publish', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await saveEdit('Edit caption', removePlace)
    expect(pendingNote()).not.toBeNull()

    // The page keeps the place without a mark: the removal has not reached
    // the file, or the file is from before the mark.
    await advance(150_000)
    expect(pendingNote()).not.toBeNull()
    await advance(OVERLAY_TTL_MS - 150_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(ROUTE_PLACE_STATUS)
    expect(ownerStatus()).toContain('Re-publish from the gear menu.')
  })

  it('takes a removal off the page at 3 minutes when the page still shows the pick it replaced', async () => {
    const pick: [number, number] = [-122.4058, 37.8024]
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await saveEdit('Edit caption', enterPlace(pick))
    await saveEdit('Edit caption', removePlace)

    // The pick reaches the page, and the removal does not.
    site.published = withCoords(archived, PHOTO.id, pick)
    await advance(150_000)
    expect(pendingNote()).not.toBeNull()
    await advance(OVERLAY_TTL_MS - 150_000)
    expect(pendingNote()).toBeNull()
    expect(ownerStatus()).toBe(
      'The public page does not show 1 change yet. Reload to check, or Re-publish from the gear menu.',
    )
  })
})

describe('Viewer: a dialog closed while its request runs', () => {
  const SAVED = 'Saved. The public page updates within a minute.'
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  /** Presses a button of the dialog on the screen. */
  const answerDialog = (name: string) => {
    const dialog = [...screen.queryAllByRole('dialog'), ...screen.queryAllByRole('alertdialog')].at(-1)!
    fireEvent.click(within(dialog).getByRole('button', { name }))
  }
  const dialogs = () => [...screen.queryAllByRole('dialog'), ...screen.queryAllByRole('alertdialog')]
  const caption = () => screen.getByRole('textbox', { name: 'Caption' }) as HTMLTextAreaElement
  /** The events that the API got. */
  const produced = () =>
    fetchMock.mock.calls.filter(([url]) => url.endsWith('/v1/produce')).map(([, init]) => sentEvent(init))
  /** How often the page has loaded data.json. */
  const dataLoads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/data.json')).length
  /** Saves a new caption for the photo on the card, and closes the dialog while the request runs. */
  const saveAndLeave = async (text = CAPTION) => {
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: text } })
    answerDialog('Save')
    await advance(0)
    answerDialog('Close')
    expect(dialogs()).toEqual([])
  }
  /** Confirms the delete of the event on the card, and closes the question while the request runs. */
  const deleteAndLeave = async (button: string) => {
    press(button)
    waitToConfirm()
    answerDialog('Delete')
    await advance(0)
    answerDialog('Close')
    expect(dialogs()).toEqual([])
  }

  it('says what is saved, leaves the page to the owner, and shows the edit once the API has it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    expect(ownerStatus()).toBe(`Saving ${eventName(PHOTO)}…`)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit caption' }))
    expect(cardText()).toContain(PHOTO.text!)

    fireEvent.keyDown(document.body, { key: 'ArrowRight' })
    expect(cardText()).toContain(NOTE.text!)
    await answer.accept()
    expect(ownerStatus()).toBe(SAVED)
    expect(cardText()).toContain(NOTE.text!)
    fireEvent.click(navButton('Previous event'))
    expect(cardText()).toContain(CAPTION)
    expect(pendingNote()).not.toBeNull()
  })

  it('shows the running request again at the next press, which sends nothing', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    press('Edit caption')
    expect(dialogs()).toHaveLength(1)
    expect(caption().value).toBe(CAPTION)
    expect((screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(ownerStatus()).toBe('')
    fireEvent.submit(caption().form!)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(dialogs()).toEqual([])
    expect(ownerStatus()).toBe(`Saving ${eventName(PHOTO)}…`)

    // On the screen again when the answer comes, it closes as an edit always does.
    press('Edit caption')
    await answer.accept()
    expect(dialogs()).toEqual([])
    expect(ownerStatus()).toBe(SAVED)
    expect(produced()).toHaveLength(1)
  })

  it('names the event that an edit failed for, and keeps the text for a retry with the same event', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    fireEvent.click(navButton('Next event'))
    await answer.drop()
    expect(ownerStatus()).toMatch(`Edit of ${eventName(PHOTO)}: couldn't reach the API`)
    expect(cardText()).toContain(NOTE.text!)

    site.heldEvent = null
    fireEvent.click(navButton('Previous event'))
    expect(cardText()).toContain(PHOTO.text!)
    press('Edit caption')
    expect(caption().value).toBe(CAPTION)
    expect(within(dialogs()[0]!).getByRole('alert').textContent).toMatch(/^Edit: couldn't reach the API/)
    expect(ownerStatus()).toBe('')
    answerDialog('Save')
    await advance(0)
    expect(dialogs()).toEqual([])
    expect(ownerStatus()).toBe(SAVED)
    expect(cardText()).toContain(CAPTION)
    expect(produced()).toHaveLength(2)
    expect(produced()[1]).toEqual(produced()[0])
  })

  it('loads an ended trip again after a lost answer, and drops the failure once the file has the edit', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    const loads = dataLoads()
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(dataLoads()).toBe(loads + 1)
    expect(ownerStatus()).toMatch(`Edit of ${eventName(PHOTO)}: couldn't reach the API`)

    site.published = withText(archived, PHOTO.id, CAPTION)
    await advance(REFETCH_DELAYS_MS[1]! - REFETCH_DELAYS_MS[0]!)
    expect(cardText()).toContain(CAPTION)
    expect(ownerStatus()).toBe('')
    press('Edit caption')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('loads the file again when the answer to a retry is lost too', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    let answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    await advance(OVERLAY_TTL_MS)
    const loads = dataLoads()
    answer = holdEvent()
    press('Edit caption')
    answerDialog('Save')
    await advance(0)
    await answer.drop()
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(dataLoads()).toBe(loads + 1)
  })

  it('loads the file again after a lost answer that follows a Re-publish', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    site.ownerTrip = ownerTrip(archived)
    press('Owner mode (on)')
    await advance(0)
    press('Re-publish')
    await advance(OVERLAY_TTL_MS)
    const loads = dataLoads()
    const answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(dataLoads()).toBe(loads + 1)
  })

  it('loads nothing more after a lost answer once the trip is deleted', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    site.heldEvent = null
    site.ownerTrip = ownerTrip(archived)
    press('Owner mode (on)')
    await advance(0)
    press('Delete trip…')
    waitToConfirm()
    answerDialog('Delete trip')
    await advance(0)
    const loads = dataLoads()
    await advance(OVERLAY_TTL_MS)
    expect(dataLoads()).toBe(loads)
  })

  it('shows an edit whose answer was lost while its dialog was open, once the owner has closed the dialog', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: CAPTION } })
    answerDialog('Save')
    await advance(0)
    await answer.drop()
    await advance(1_000)
    answerDialog('Cancel')
    expect(cardText()).toContain(PHOTO.text!)
    site.published = withText(archived, PHOTO.id, CAPTION)
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(cardText()).toContain(CAPTION)
  })

  it('retries an edit from its open dialog after a lost answer, also once the page shows the edit', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: CAPTION } })
    answerDialog('Save')
    await advance(0)
    await answer.drop()
    site.heldEvent = null
    site.published = withText(archived, PHOTO.id, CAPTION)
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(cardText()).toContain(CAPTION)
    expect(within(dialogs()[0]!).getByRole('alert').textContent).toMatch(/trying again is safe\.$/)
    answerDialog('Save')
    await advance(0)
    expect(dialogs()).toEqual([])
    expect(ownerStatus()).toBe(SAVED)
    expect(produced()).toHaveLength(2)
    expect(produced()[1]).toEqual(produced()[0])
  })

  it('forgets the text of a failed edit once the owner cancels it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    press('Edit caption')
    answerDialog('Cancel')
    expect(ownerStatus()).toBe('')
    press('Edit caption')
    expect(caption().value).toBe(PHOTO.text)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes a deleted event off the page, and gives the card the focus only when it had the button with it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${NOTE.id}`)
    let answer = holdEvent()
    await deleteAndLeave('Delete note')
    expect(ownerStatus()).toBe(`Deleting ${eventName(NOTE)}…`)
    fireEvent.click(navButton('Previous event'))
    navButton('Previous event').focus()
    await answer.accept()
    expect(counterText()).toBe('Event 2 / 15')
    expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')
    expect(document.activeElement).toBe(navButton('Previous event'))

    answer = holdEvent()
    await deleteAndLeave('Delete photo')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete photo' }))
    await answer.accept()
    expect(counterText()).toBe('Event 2 / 14')
    expect(document.activeElement).toBe(screen.getByTestId('event-card'))
  })

  it('gives the card no focus when a tap on the page had taken it off the button of the deleted event', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await deleteAndLeave('Delete photo')
    act(() => (document.activeElement as HTMLElement).blur())
    await answer.accept()
    expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')
    expect(document.activeElement).toBe(document.body)
  })

  /** Changes the caption in the edit dialog of the photo on the card, and asks from there to delete the photo. */
  const openFormAndAsk = () => {
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: CAPTION } })
    answerDialog('Delete photo…')
    expect(dialogs()).toHaveLength(2)
  }

  describe("the edit dialog's Delete", () => {
    it('asks over the form, and goes back to it on Cancel', async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      openFormAndAsk()
      answerDialog('Cancel')
      expect(dialogs()).toHaveLength(1)
      expect(caption().value).toBe(CAPTION)
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete photo…' }))
    })

    it('takes the form along when the question is closed, and asks again with the reason it failed', async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      openFormAndAsk()
      waitToConfirm()
      const answer = holdEvent()
      answerDialog('Delete')
      await advance(0)
      answerDialog('Close')
      expect(dialogs()).toEqual([])
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit caption' }))
      await answer.drop()
      expect(ownerStatus()).toMatch(`Delete of ${eventName(PHOTO)}: couldn't reach the API`)

      // The question comes back over a form that opened since.
      openFormAndAsk()
      const question = screen.getByRole('alertdialog')
      expect(within(question).getByRole('alert').textContent).toMatch(/^Delete: couldn't reach the API/)
      expect(screen.getByRole('dialog').compareDocumentPosition(question)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      waitToConfirm()
      site.heldEvent = null
      answerDialog('Delete')
      await advance(0)
      expect(dialogs()).toEqual([])
      expect(counterText()).toBe('Event 2 / 15')
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
      expect(produced()).toHaveLength(2)
      expect(produced()[1]).toEqual(produced()[0])
    })
  })

  it('says in an edit dialog opened since that a delete took its event off the page', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await deleteAndLeave('Delete photo')
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: CAPTION } })
    await answer.accept()
    expect(dialogs()).toHaveLength(1)
    expect(dialogs()[0]!.textContent).toContain('This event is no longer on the page.')
    answerDialog('Close')
    expect(document.activeElement).toBe(screen.getByTestId('event-card'))
  })

  const backdated = () => screen.getByRole('textbox', { name: 'Backdated note' }) as HTMLTextAreaElement
  /** Inserts a note after the card, and closes the dialog while the request runs. */
  const insertAndLeave = async () => {
    press('+ insert here (after this card)')
    fireEvent.change(backdated(), { target: { value: 'The missing quarter hour.' } })
    answerDialog('Insert')
    await advance(0)
    answerDialog('Close')
    expect(dialogs()).toEqual([])
  }

  it('inserts a note without leaving the card that the owner has moved to', async () => {
    // Halfway between card 2 at 16:34:00 and card 3 at 16:39:03.
    const at = /the note at Jun 26 · \d+:36\s[AP]M/
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    let answer = holdEvent()
    await insertAndLeave()
    expect(ownerStatus()).toMatch(new RegExp(`^Inserting ${at.source}…$`))
    await answer.drop()
    expect(ownerStatus()).toMatch(new RegExp(`^Insert of ${at.source}: couldn't reach the API`))

    press('+ insert here (after this card)')
    expect(backdated().value).toBe('The missing quarter hour.')
    answer = holdEvent()
    answerDialog('Insert')
    await advance(0)
    answerDialog('Close')
    fireEvent.click(navButton('Previous event'))
    expect(counterText()).toBe('Event 1 / 16')
    await answer.accept()
    expect(counterText()).toBe('Event 1 / 17')
    expect(ownerStatus()).toBe('Inserted. The public page updates within a few minutes.')
    expect(produced()[1]).toEqual(produced()[0])
  })

  it('leads back to a failed insert from the gap that has its time once an event beside it is gone', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await insertAndLeave()
    await answer.drop()
    site.heldEvent = null
    await deleteCard('Delete photo')
    expect(ownerStatus()).toMatch(/^Insert of the note at Jun 26 .+: couldn't reach the API.+\nDeleted\. /)

    // The gap after the card is a later one, and the one before it now starts at card 1.
    expect(cardText()).toContain(NOTE.text!)
    press('+ insert here (after this card)')
    expect(backdated().value).toBe('')
    answerDialog('Cancel')
    press('+ insert here (before this card)')
    expect(backdated().value).toBe('The missing quarter hour.')
    expect(within(dialogs()[0]!).getByRole('alert').textContent).toMatch(/^Insert: couldn't reach the API/)
    answerDialog('Insert')
    await advance(0)
    expect(dialogs()).toEqual([])
    expect(ownerStatus()).toBe('Inserted. The public page updates within a few minutes.')
    expect(counterText()).toBe('Event 2 / 16')
    expect(cardText()).toContain('The missing quarter hour.')
    const [first, , retry] = produced()
    expect(retry).toEqual(first)
  })

  it('leaves the dialog that the owner has open since, and says how each request went', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const edit = holdEvent()
    await saveAndLeave()
    fireEvent.click(navButton('Next event'))
    const removal = holdEvent()
    await deleteAndLeave('Delete note')
    expect(ownerStatus()).toBe(`Saving ${eventName(PHOTO)}…\nDeleting ${eventName(NOTE)}…`)

    fireEvent.click(navButton('Next event'))
    press('Edit caption')
    fireEvent.change(caption(), { target: { value: 'Canyon light.' } })
    caption().focus()
    await edit.accept()
    expect(ownerStatus()).toBe(`Deleting ${eventName(NOTE)}…\n${SAVED}`)
    await removal.accept()
    expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')
    expect(dialogs()).toHaveLength(1)
    expect(caption().value).toBe('Canyon light.')
    expect(document.activeElement).toBe(caption())
  })

  it("drops an edit's failure with its event", async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    await answer.drop()
    expect(ownerStatus()).toMatch(/^Edit of /)
    site.heldEvent = null
    await deleteCard('Delete photo')
    expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')
  })

  describe('on a live trip', () => {
    beforeEach(serveLiveTrip)
    /** The next poll no longer has the newest card, a photo. */
    const takeHeadAway = async () => {
      site.published = { ...live, events: live.events.slice(0, -1) }
      await advance(POLL_MS)
      expect(counterText()).toBe(`Event ${live.events.length - 1} / ${live.events.length - 1}`)
    }
    const bringHeadBack = async () => {
      site.published = live
      await advance(POLL_MS)
      expect(counterText()).toMatch(` / ${live.events.length}`)
    }

    it('keeps the question of a delete on top when a poll takes its event off the page, and closes the form with it', async () => {
      await openTrip(LIVE_PAGE)
      openFormAndAsk()
      waitToConfirm()
      const answer = holdEvent()
      answerDialog('Delete')
      await advance(0)
      await takeHeadAway()
      const question = screen.getByRole('alertdialog')
      expect(screen.getByRole('dialog').compareDocumentPosition(question)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(question.contains(document.activeElement)).toBe(true)

      await answer.drop()
      expect(within(question).getByRole('alert').textContent).toMatch(/^Delete: couldn't reach the API/)
      expect(question.contains(document.activeElement)).toBe(true)
      await advance(1_000)
      answerDialog('Cancel')
      expect(dialogs()).toEqual([])
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
    })

    it('says once that an event has left when its question was open over the form', async () => {
      await openTrip(LIVE_PAGE)
      openFormAndAsk()
      await takeHeadAway()
      const question = screen.getByRole('dialog', { name: 'Delete this photo?' })
      expect(question.contains(screen.getByText('This event is no longer on the page.'))).toBe(true)
      expect(question.contains(document.activeElement)).toBe(true)
      answerDialog('Close')
      expect(dialogs()).toEqual([])
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
    })

    it.each(['only asked', 'sent and failed'])(
      'goes back to the form as it was from a delete that was %s when its event has left the page and come back',
      async (state) => {
        await openTrip(LIVE_PAGE)
        openFormAndAsk()
        if (state === 'sent and failed') {
          waitToConfirm()
          const answer = holdEvent()
          answerDialog('Delete')
          await advance(0)
          await answer.drop()
        }
        await takeHeadAway()
        site.published = live
        await advance(POLL_MS)
        const question = screen.getByRole('alertdialog')
        expect(screen.getByRole('dialog').compareDocumentPosition(question)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
        expect(question.contains(document.activeElement)).toBe(true)
        answerDialog('Cancel')
        expect(dialogs()).toHaveLength(1)
        expect(caption().value).toBe(CAPTION)
        expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete photo…' }))
      },
    )

    it('gives the card the focus when a poll takes the event of a closed edit off the page, and leaves it there', async () => {
      await openTrip(LIVE_PAGE)
      const answer = holdEvent()
      await saveAndLeave()
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit caption' }))
      const focus = vi.spyOn(screen.getByTestId('event-card'), 'focus')
      await takeHeadAway()
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
      await answer.accept()
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
    })

    describe('when the button that opened a dialog has left with its event', () => {
      const confirmDelete = () => {
        waitToConfirm()
        answerDialog('Delete')
      }
      /** Opens each dialog from the card, and sends its request. */
      const DIALOGS = {
        edit: {
          open: () => press('Edit caption'),
          send: () => {
            fireEvent.change(caption(), { target: { value: CAPTION } })
            answerDialog('Save')
          },
        },
        delete: { open: () => press('Delete photo'), send: confirmDelete },
        'delete asked in the edit dialog': { open: openFormAndAsk, send: confirmDelete },
        // The button of an insert leaves with the event after the gap.
        insert: {
          open: () => {
            fireEvent.click(navButton('Previous event'))
            press('+ insert here (after this card)')
          },
          send: () => {
            fireEvent.change(backdated(), { target: { value: 'The missing quarter hour.' } })
            answerDialog('Insert')
          },
        },
      }

      it.each(['Cancel', 'Save'])('gives the card the focus on %s in the edit dialog once the event is back', async (button) => {
        await openTrip(LIVE_PAGE)
        DIALOGS.edit.open()
        fireEvent.change(caption(), { target: { value: CAPTION } })
        await takeHeadAway()
        expect(screen.queryByRole('textbox', { name: 'Caption' })).toBeNull()
        await bringHeadBack()
        expect(caption().value).toBe(CAPTION)
        expect(document.activeElement).toBe(caption())
        answerDialog(button)
        await advance(0)
        expect(dialogs()).toEqual([])
        expect(document.activeElement).toBe(screen.getByTestId('event-card'))
      })

      describe.each(['edit', 'delete', 'delete asked in the edit dialog', 'insert'] as const)('the dialog of the %s', (kind) => {
        it.each([
          ['runs', 'gone'],
          ['runs', 'back'],
          ['has just failed', 'gone'],
          ['has just failed', 'back'],
        ] as const)('gives the card the focus when it is closed while its request %s and the event is %s', async (request, event) => {
          await openTrip(LIVE_PAGE)
          const answer = holdEvent()
          DIALOGS[kind].open()
          if (event === 'back') {
            await takeHeadAway()
            await bringHeadBack()
          }
          DIALOGS[kind].send()
          await advance(0)
          if (event === 'gone') await takeHeadAway()
          if (request === 'has just failed') await answer.drop()
          const focus = vi.spyOn(screen.getByTestId('event-card'), 'focus')
          answerDialog(request === 'runs' ? 'Close' : 'Cancel')
          expect(dialogs()).toEqual([])
          expect(document.activeElement).toBe(screen.getByTestId('event-card'))
          expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
        })
      })
    })

    it('gives the card the focus on Cancel when the insert button has left with the event after the gap', async () => {
      await openTrip(`${LIVE_PAGE}#e=${live.events.at(-2)!.id}`)
      press('+ insert here (after this card)')
      expect(dialogs()).toHaveLength(1)
      await takeHeadAway()
      answerDialog('Cancel')
      expect(dialogs()).toEqual([])
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
    })

    it('keeps the dialog of a running edit closed when its event leaves under the question of a delete', async () => {
      await openTrip(LIVE_PAGE)
      const edit = holdEvent()
      await saveAndLeave()
      press('Delete photo')
      await takeHeadAway()
      expect(ownerStatus()).toBe(`Saving ${eventName(live.events.at(-1)!)}…`)
      await edit.drop()
      expect(ownerStatus()).toBe('')
      answerDialog('Close')
      expect(dialogs()).toEqual([])
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))

      // Once a file has the event again, its button leads to what the owner typed.
      site.published = live
      await advance(POLL_MS)
      fireEvent.click(navButton('Next event'))
      expect(ownerStatus()).toMatch(/^Edit of .+: couldn't reach the API/)
      press('Edit caption')
      expect(caption().value).toBe(CAPTION)
    })

    it('keeps the dialog of a failed edit closed when its event leaves while a delete of it runs', async () => {
      await openTrip(LIVE_PAGE)
      const edit = holdEvent()
      await saveAndLeave()
      await edit.drop()
      expect(ownerStatus()).toMatch(/^Edit of .+: couldn't reach the API/)
      press('Delete photo')
      waitToConfirm()
      const removal = holdEvent()
      answerDialog('Delete')
      await advance(0)
      await takeHeadAway()
      await removal.accept()
      expect(dialogs()).toEqual([])
      expect(ownerStatus()).toBe('Deleted. The public page updates within a minute.')
      expect(document.activeElement).toBe(screen.getByTestId('event-card'))
    })

    it('drops the failure of an insert whose answer was lost once the page shows the note', async () => {
      await openTrip(`${LIVE_PAGE}#e=${live.events[0]!.id}`)
      const answer = holdEvent()
      await insertAndLeave()
      await answer.drop()
      expect(ownerStatus()).toMatch(/^Insert of the note at Jul 2 .+: couldn't reach the API/)
      const { eventId: id, createdAt: t, text } = sentEvent<InsertEnvelope>(
        fetchMock.mock.calls.find(([url]) => url.endsWith('/v1/produce'))![1],
      )
      const note: Ev = { id, type: 'note', t, text, coords: null, asset: null, replyTo: null }
      site.published = { ...live, events: [live.events[0]!, note, ...live.events.slice(1)] }
      await advance(POLL_MS)
      expect(ownerStatus()).toBe('')
      press('+ insert here (after this card)')
      expect(backdated().value).toBe('')
    })

    /** The newest card of the live trip, a photo. */
    const HEAD = live.events.at(-1)!
    const PICK: [number, number] = [-122.41, 37.79]
    const LATER = new Date(Date.parse(HEAD.t) - 60_000).toISOString()
    const setField = (name: string, value: string) =>
      fireEvent.change(screen.getByLabelText(name), { target: { value } })
    const fillPlace = () => enterPlace(PICK)(dialogs()[0]!)
    const fillTime = () => setField('Time', toLocalInputValue(LATER, live.trip.tzOffsetMin ?? null))

    it.each<[string, () => void, TripData, TripData]>([
      ['caption', () => setField('Caption', CAPTION), withText(live, HEAD.id, CAPTION), withText(live, HEAD.id, 'Else.')],
      ['time', fillTime, withTime(live, HEAD.id, LATER), withTime(live, HEAD.id, live.trip.startedAt)],
      ['place', fillPlace, withCoords(live, HEAD.id, PICK), withCoords(live, HEAD.id, PICK, 'route')],
      ['removed place', () => removePlace(), withCoords(live, HEAD.id, [1, 1], 'route'), withCoords(live, HEAD.id, [1, 1])],
      [
        'caption and place',
        () => [setField('Caption', CAPTION), fillPlace()],
        withText(withCoords(live, HEAD.id, PICK), HEAD.id, CAPTION),
        withCoords(live, HEAD.id, PICK),
      ],
    ])('drops the failure of an edit whose answer was lost once the page shows the %s it sent', async (_, fill, shown, other) => {
      await openTrip(LIVE_PAGE)
      const answer = holdEvent()
      press('Edit caption')
      fill()
      answerDialog('Save')
      await advance(0)
      answerDialog('Close')
      await answer.drop()
      expect(ownerStatus()).toMatch(/^Edit of .+: couldn't reach the API/)
      site.published = other
      await advance(POLL_MS)
      expect(ownerStatus()).toMatch(/^Edit of .+: couldn't reach the API/)
      site.published = shown
      await advance(POLL_MS)
      expect(ownerStatus()).toBe('')
    })

    it('keeps a failed edit that the owner has gone back to when the page shows what it sent', async () => {
      await openTrip(LIVE_PAGE)
      const answer = holdEvent()
      await saveAndLeave()
      await answer.drop()
      press('Edit caption')
      site.published = withText(live, HEAD.id, CAPTION)
      await advance(POLL_MS)
      expect(within(dialogs()[0]!).getByRole('alert').textContent).toMatch(/^Edit: couldn't reach the API/)
      expect(caption().value).toBe(CAPTION)
    })

    it('drops the failure of an insert when no gap on the page has its time', async () => {
      await openTrip(`${LIVE_PAGE}#e=${live.events[0]!.id}`)
      const answer = holdEvent()
      await insertAndLeave()
      await answer.drop()
      await advance(POLL_MS)
      expect(ownerStatus()).toMatch(/^Insert of the note at Jul 2 .+: couldn't reach the API/)
      site.published = { ...live, events: live.events.slice(2) }
      await advance(POLL_MS)
      expect(ownerStatus()).toBe('')
    })
  })

  /** The status lines under the card, of which a visitor has none. */
  const statusLines = () => document.querySelectorAll('.card-pane [role="status"]')

  it('says nothing more of a request once the owner has signed out', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const answer = holdEvent()
    await saveAndLeave()
    press('Owner mode (on)')
    press('Sign out')
    await answer.drop()
    expect(statusLines()).toHaveLength(0)
    expect(dialogs()).toEqual([])

    // Signed in again, the owner finds no request that still runs.
    press('Owner mode')
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: 'owner-secret' } })
    press('Save')
    expect(ownerStatus()).toBe('')
  })

  it('tells a visitor nothing of a change that the API accepted before the sign-out', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    expect(ownerStatus()).toBe(SAVED)
    press('Owner mode (on)')
    press('Sign out')
    expect(statusLines()).toHaveLength(0)
  })
})

describe('Viewer: deleting the trip from the gear', () => {
  const askToDelete = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete trip…' }))
    return screen.getByRole('alertdialog', { name: `Delete ${archived.trip.name}?` })
  }
  const deleteTrip = async () => {
    const dialog = askToDelete()
    waitToConfirm()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }))
    await advance(0)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  }
  const loads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/data.json')).length
  /** The buttons that the card has for the owner, and their status line. */
  const ownerParts = () => [
    ...screen.queryAllByRole('button', { name: /^(Edit|Delete|Rename) |insert here/ }),
    ...document.querySelectorAll('.card-pane [role="status"]'),
  ]

  it('offers Delete trip… for a trip that has ended, and the dialog names the trip', async () => {
    await openTrip(OWNER_PAGE)
    const dialog = askToDelete()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/v1/produce'))).toHaveLength(0)
  })

  it("leaves the trip to read, without the owner's buttons, and asks for data.json no more", async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    expect(ownerParts()).not.toEqual([])
    await deleteTrip()

    expect(ownerParts()).toEqual([])
    expect(pendingNote()).toBeNull()
    // The edit was waiting for a file that no publish will write now.
    const before = loads()
    await advance(OVERLAY_TTL_MS)
    expect(loads()).toBe(before)
    expect(document.body.textContent).not.toMatch(/The public page|Re-publish from the gear/)
    expect(cardText()).toContain(CAPTION)
    fireEvent.click(navButton('Next event'))
    expect(cardText()).toContain(NOTE.text!)
  })

  it('says nothing of the changes that had left the page before the delete', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    await advance(OVERLAY_TTL_MS)
    expect(ownerStatus()).toMatch(/^The public page does not show 1 change yet\./)
    await deleteTrip()
    expect(ownerParts()).toEqual([])
    expect(document.body.textContent).not.toMatch(/The public page/)
  })

  it('says and shows nothing of an edit that the API accepts after the delete', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    const edit = holdEvent()
    fireEvent.click(screen.getByRole('button', { name: 'Edit caption' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Caption' }), { target: { value: CAPTION } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await advance(0)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(ownerStatus()).toBe(`Saving ${eventName(PHOTO)}…`)
    site.heldEvent = null
    await deleteTrip()
    expect(ownerParts()).toEqual([])

    await edit.accept()
    expect(ownerParts()).toEqual([])
    expect(cardText()).toContain(PHOTO.text!)
    expect(loads()).toBe(1)
    await advance(OVERLAY_TTL_MS)
    expect(loads()).toBe(1)
  })

  it('keeps the page as it is when a load that was on its way answers after the delete', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    const answerLoad = holdNextLoad()
    await advance(5_000)
    await deleteTrip()
    await answerLoad(withText(archived, NOTE.id, 'Changed elsewhere.'))
    expect(cardText()).toContain(CAPTION)
    expect(ownerParts()).toEqual([])
    fireEvent.click(navButton('Next event'))
    expect(cardText()).toContain(NOTE.text!)
  })

  describe('when the API tells the gear that the trip was deleted before', () => {
    const openGear = async (tripId: string) => {
      site.deletedTrip = tripId
      fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
      await advance(0)
      expect(screen.getByText(/^This trip was deleted\./)).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Re-publish' })).toBeNull()
    }

    it("leaves the trip to read, without the owner's buttons, and asks for data.json no more", async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      await editCard('Edit caption', 'Caption', CAPTION)
      await openGear(archived.trip.id)
      expect(ownerParts()).toEqual([])
      expect(pendingNote()).toBeNull()
      const before = loads()
      await advance(OVERLAY_TTL_MS)
      expect(loads()).toBe(before)
      expect(cardText()).toContain(CAPTION)
    })

    it('follows a live trip no longer', async () => {
      vi.setSystemTime(Date.parse('2026-07-02T16:45:41.886Z'))
      site.folder = '/fixtures/sf-live'
      site.published = liveFile as unknown as TripData
      site.live = liveInfoFile as LiveInfo
      await openTrip('/?trip=fixtures/sf-live&api=/mock-api')
      expect(screen.getByTestId('live-pill')).toBeTruthy()
      await openGear(liveFile.trip.id)
      expect(screen.queryByTestId('live-pill')).toBeNull()
      const before = loads()
      await advance(60_000)
      expect(loads()).toBe(before)
    })
  })

  describe('while the panel is closed', () => {
    const gear = () => screen.getByRole('button', { name: 'Owner mode (on)' })
    const DELETED = "Deleted. The trip's page and its homepage entry go within a minute."
    /** Confirms the delete, and closes the question and the panel while the API has not answered. */
    const deleteAndLeave = async () => {
      const dialog = askToDelete()
      waitToConfirm()
      const answer = holdEvent()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }))
      await advance(0)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      fireEvent.click(gear())
      return answer
    }

    it("says in the card's status line that the delete runs, and then that the trip is deleted", async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      const answer = await deleteAndLeave()
      expect(ownerStatus()).toBe('Deleting the trip…')
      expect(screen.getByRole('button', { name: 'Edit caption' })).toBeTruthy()

      await answer.accept()
      expect(ownerStatus()).toBe(DELETED)
      expect(screen.queryByRole('button', { name: 'Edit caption' })).toBeNull()

      // The panel says it itself while it is open.
      fireEvent.click(gear())
      expect(ownerParts()).toEqual([])
      expect(screen.getByText(DELETED)).toBeTruthy()
    })

    it.each([
      ['takes the focus of a button that leaves with the delete', 'Edit caption', true],
      ['leaves the focus on a button that stays', 'Next event', false],
    ])('%s', async (_case, name, moves) => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      const answer = await deleteAndLeave()
      const button = screen.getAllByRole('button', { name })[0]!
      button.focus()
      await answer.accept()
      expect(document.activeElement).toBe(moves ? screen.getByTestId('event-card') : button)
    })

    it("keeps the failure of a delete beside what became of the owner's changes", async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      const answer = await deleteAndLeave()
      await answer.drop()
      const failed = ownerStatus()!
      expect(failed).toMatch(/^Delete of the trip: couldn't reach the API/)

      site.heldEvent = null
      await editCard('Edit caption', 'Caption', CAPTION)
      expect(ownerStatus()).toBe(`${failed}\nSaved. The public page updates within a minute.`)
      await advance(5_000)
      expect(ownerStatus()).toContain(failed)
    })

    it('says nothing of the trip after a sign-out', async () => {
      await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
      const answer = await deleteAndLeave()
      fireEvent.click(gear())
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
      await answer.drop()
      expect(ownerParts()).toEqual([])
    })
  })

  it('says to end a live trip on the phone before deleting it', async () => {
    vi.setSystemTime(Date.parse('2026-07-02T16:45:41.886Z'))
    site.folder = '/fixtures/sf-live'
    site.published = liveFile as unknown as TripData
    site.live = liveInfoFile as LiveInfo
    await openTrip('/?trip=fixtures/sf-live&api=/mock-api')
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))

    expect(screen.queryByRole('button', { name: 'Delete trip…' })).toBeNull()
    expect(screen.getByText('To delete this trip, end it on the phone first.')).toBeTruthy()
  })
})

describe('App after Re-publish from the gear', () => {
  const PHONE_TEXT = 'Changed on the phone.'
  const loads = () => fetchMock.mock.calls.filter(([url]) => url === `${site.folder}/data.json`).length
  /** Opens the gear and re-publishes the trip, which friends see. */
  async function republish() {
    site.ownerTrip = ownerTrip(archived)
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    await advance(0)
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    await advance(0)
  }

  it('loads the page of a trip that has ended again, until three minutes after', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await republish()
    expect(screen.getByText('Publishing… the page refreshes shortly.')).toBeTruthy()
    expect(loads()).toBe(1)

    site.published = withText(archived, PHOTO.id, PHONE_TEXT)
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(cardText()).toContain(PHONE_TEXT)
    await advance(10 * 60_000)
    expect(loads()).toBe(1 + REFETCH_DELAYS_MS.length)
  })

  it('counts a change as missing no longer once the page shows it', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await editCard('Edit caption', 'Caption', CAPTION)
    await advance(OVERLAY_TTL_MS)
    expect(ownerStatus()).toContain('The public page does not show 1 change yet.')

    await republish()
    site.published = withText(archived, PHOTO.id, CAPTION)
    await advance(REFETCH_DELAYS_MS[0]!)
    expect(cardText()).toContain(CAPTION)
    expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
  })

  it('loads nothing more when the trip is then deleted', async () => {
    await openTrip(`${OWNER_PAGE}#e=${PHOTO.id}`)
    await republish()
    fireEvent.click(screen.getByRole('button', { name: 'Delete trip…' }))
    waitToConfirm()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete trip' }))
    await advance(0)
    await advance(OVERLAY_TTL_MS)
    expect(loads()).toBe(1)
  })
})

describe("App on a hidden trip's page, while Re-publish looks for the trip", () => {
  const TRIP = 'test-sf'
  const PUBLISHED: TripData = { ...archived, trip: { ...archived.trip, id: TRIP } }
  const HIDDEN: OwnerTrip = { ...ownerTrip(archived), tripId: TRIP, withheld: 'hidden' }
  const press = async (button: HTMLElement) => {
    fireEvent.click(button)
    await advance(0)
  }
  const publishQuestion = () => screen.getByRole('alertdialog', { name: `Publish ${archived.trip.name} now?` })
  const question = () => screen.getByRole('alertdialog', { name: `Delete ${archived.trip.name}?` })
  const confirmDelete = async () => {
    waitToConfirm()
    await press(within(question()).getByRole('button', { name: 'Delete trip' }))
  }
  const tripShown = () => screen.queryByTestId('event-card') !== null
  const announced = () => screen.getByTestId('trip-announcer').textContent
  const DELETED = /^Deleted\. The trip's page and its homepage entry go within a minute\./

  /** Opens the page, re-publishes the trip, and returns what answers the first look for it. */
  async function republishAndLook(): Promise<(trip: TripData) => Promise<void>> {
    site.folder = `/trips/${TRIP}`
    site.failing = true
    site.ownerTrip = HIDDEN
    window.history.replaceState(null, '', `/?trip=trips/${TRIP}&api=/mock-api`)
    render(<App />)
    await advance(0)
    await press(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    await press(within(publishQuestion()).getByRole('button', { name: 'Publish now' }))
    const answerLook = holdNextLoad()
    await advance(REPUBLISH_LOOK_TIMES_MS[0]!)
    return answerLook
  }

  it('shows the trip a look finds, and says it is published again', async () => {
    const answerLook = await republishAndLook()
    expect(tripShown()).toBe(false)
    await answerLook(PUBLISHED)
    expect(tripShown()).toBe(true)
    expect(announced()).toBe(`${archived.trip.name} is published again.`)
  })

  it('does not bring a deleted trip back when a look sent before the delete finds its files', async () => {
    const answerLook = await republishAndLook()
    await press(screen.getByRole('button', { name: 'Delete trip…' }))
    await confirmDelete()
    expect(screen.getByText(DELETED)).toBeTruthy()

    await answerLook(PUBLISHED)
    expect(tripShown()).toBe(false)
    expect(announced()).toBe('')
    expect(screen.getByText(DELETED)).toBeTruthy()
  })

  it('says the trip is deleted when a look finds it while the delete is out', async () => {
    const answerLook = await republishAndLook()
    await press(screen.getByRole('button', { name: 'Delete trip…' }))
    const answer = holdEvent()
    await confirmDelete()

    await answerLook(PUBLISHED)
    expect(question()).toBeTruthy()
    await answer.accept()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(tripShown()).toBe(false)
    expect(screen.getByText(DELETED)).toBeTruthy()
  })

  it("shows the trip once a delete has failed whose question was closed, and says so on the trip's page", async () => {
    const answerLook = await republishAndLook()
    await press(screen.getByRole('button', { name: 'Delete trip…' }))
    const answer = holdEvent()
    await confirmDelete()
    await press(within(question()).getByRole('button', { name: 'Close' }))
    await answerLook(PUBLISHED)
    expect(tripShown()).toBe(false)

    await answer.drop()
    expect(tripShown()).toBe(true)
    expect(announced()).toBe(`${archived.trip.name} is published again.`)
    expect(ownerStatus()).toMatch(/^Delete of the trip: couldn't reach the API/)
  })

  it('keeps the question before a delete on the page, and shows the trip once the owner cancels', async () => {
    const answerLook = await republishAndLook()
    await press(screen.getByRole('button', { name: 'Delete trip…' }))
    await answerLook(PUBLISHED)
    expect(question()).toBeTruthy()
    expect(tripShown()).toBe(false)

    await press(within(question()).getByRole('button', { name: 'Cancel' }))
    expect(tripShown()).toBe(true)
    expect(announced()).toBe(`${archived.trip.name} is published again.`)
  })
})

describe('a trip that fails to load', () => {
  async function openMissing(url: string) {
    window.history.replaceState(null, '', url)
    render(<App />)
    await advance(0)
    const alert = screen.getByRole('alert')
    const links = within(alert).queryAllByRole('link').map((a) => a.getAttribute('href'))
    return { text: alert.textContent, links }
  }

  it('points a visitor of a trip page to the homepage and to no sample trip', async () => {
    const { text, links } = await openMissing('/trips/no-such-trip/')
    expect(text).toContain('Couldn\'t load “trips/no-such-trip”')
    expect(text).toContain('Reload the page to try again, or see all trips.')
    expect(links).toEqual(['/'])
  })

  it('offers no reload to an owner whom the API tells that the trip was deleted', async () => {
    site.deletedTrip = 'no-such-trip'
    const { text, links } = await openMissing('/trips/no-such-trip/?api=/mock-api')
    expect(text).toBe('Wandering OSCouldn\'t load “trips/no-such-trip” — HTTP 404 for /trips/no-such-trip/data.json')
    expect(links).toEqual([])
    expect(screen.getByText(/^This trip was deleted\./)).toBeTruthy()
  })

  it('points to the sample trips on any other path', async () => {
    const { links } = await openMissing('/?trip=fixtures/no-such-sample')
    expect(links).toEqual(['?trip=fixtures/sf-archived', '?trip=fixtures/sf-live'])
  })
})

describe('Viewer in a browser without WebGL 2', () => {
  it('shows a message in place of the map, and the card and timeline still work', async () => {
    await openTrip('/?trip=fixtures/sf-archived')

    expect(screen.getByText(/^Map unavailable in this browser/)).toBeTruthy()
    expect(screen.queryByLabelText('Basemap style')).toBeNull()
    expect(screen.getByRole('slider', { name: 'Timeline scrubber' })).toBeTruthy()
  })
})

describe('Viewer on a live trip', () => {
  // The newest card, a photo, is the one a live page follows.
  const HEAD = live.events[live.events.length - 1]!
  const LATER: Ev = {
    id: 'live-later-note',
    type: 'note',
    t: '2026-07-02T16:45:30.000Z',
    text: 'Oysters secured.',
    coords: [-122.393261, 37.794713],
    asset: null,
    replyTo: null,
  }
  const counter = () => screen.getByTestId('event-counter').textContent

  beforeEach(serveLiveTrip)

  describe('changes that the page has not shown for 3 minutes', () => {
    const NOT_SHOWN = (changes: string) =>
      `The public page does not show ${changes} yet. Reload to check, or Re-publish from the gear menu.`
    const SAVED = 'Saved. The public page updates within a minute.'

    /** Opens the live page and saves a caption that data.json has not shown for 3 minutes. */
    async function leaveUnshown() {
      await openTrip(LIVE_PAGE)
      await editCard('Edit caption', 'Caption', CAPTION)
      await advance(OVERLAY_TTL_MS)
      expect(cardText()).toContain(HEAD.text!)
      expect(ownerStatus()).toBe(NOT_SHOWN('1 change'))
    }

    it.each([
      ['the change', CAPTION],
      ['a newer edit made on the phone', 'From the phone.'],
    ])('are no longer counted once a poll shows %s', async (_what, text) => {
      await leaveUnshown()
      site.published = withText(live, HEAD.id, text)
      await advance(POLL_MS)
      expect(cardText()).toContain(text)
      expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
      await advance(POLL_MS)
      expect(ownerStatus()).toBe('')
    })

    it('are counted through a poll that fails, and again after a newer change has settled', async () => {
      await leaveUnshown()
      site.failing = true
      await advance(POLL_MS)
      expect(ownerStatus()).toBe(NOT_SHOWN('1 change'))
      site.failing = false

      fireEvent.click(navButton('Previous event'))
      const other = live.events[live.events.length - 2]!
      expect(other.type).toBe('note')
      await editCard('Edit note', 'Note', NOTE_TEXT)
      expect(ownerStatus()).toBe(SAVED)
      await advance(5_000)
      expect(ownerStatus()).toBe(SAVED)
      site.published = withText(live, other.id, NOTE_TEXT)
      await advance(POLL_MS)
      expect(ownerStatus()).toBe(NOT_SHOWN('1 change'))
    })

    it('are no longer counted once the owner changes the event again', async () => {
      await leaveUnshown()
      await editCard('Edit caption', 'Caption', 'Second try.')
      expect(ownerStatus()).toBe(SAVED)
      // The page does not show the second edit either.
      await advance(OVERLAY_TTL_MS)
      expect(ownerStatus()).toBe(NOT_SHOWN('1 change'))
      site.published = withText(live, HEAD.id, 'Second try.')
      await advance(POLL_MS)
      expect(ownerStatus()).toBe(UP_TO_DATE_STATUS)
      await advance(POLL_MS)
      expect(ownerStatus()).toBe('')
    })

    it('do not pass for an edit made on the phone when the page shows them after a newer change', async () => {
      await leaveUnshown()
      await editCard('Edit caption', 'Caption', 'Second try.')
      site.published = withText(live, HEAD.id, CAPTION)
      await advance(OVERLAY_TTL_MS)
      expect(cardText()).toContain(CAPTION)
      expect(ownerStatus()).toBe(NOT_SHOWN('1 change'))
    })
  })

  it('gives the card the focus when a poll brings another card without the button that had it', async () => {
    await openTrip(LIVE_PAGE)
    const edit = screen.getByRole('button', { name: 'Edit caption' })
    edit.focus()
    const card = screen.getByTestId('event-card')
    const focus = vi.spyOn(card, 'focus')
    site.published = { ...live, events: [...live.events, LATER] }
    await advance(POLL_MS)
    expect(edit.isConnected).toBe(false)
    expect(document.activeElement).toBe(card)
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
  })

  it('gives the card the focus when a poll says that the trip has ended, and "Jump to live" had it', async () => {
    await openTrip(LIVE_PAGE)
    fireEvent.click(navButton('Previous event'))
    const jump = screen.getByTestId('jump-to-live')
    jump.focus()
    site.live = { ...site.live!, status: 'archived' }
    await advance(POLL_MS)
    expect(jump.isConnected).toBe(false)
    expect(document.activeElement).toBe(screen.getByTestId('event-card'))
  })

  it('leaves the focus on a button that stays when a poll brings another card', async () => {
    await openTrip(LIVE_PAGE)
    const previous = navButton('Previous event')
    previous.focus()
    site.published = { ...live, events: [...live.events, LATER] }
    await advance(POLL_MS)
    expect(counter()).toBe(`Event ${live.events.length + 1} / ${live.events.length + 1}`)
    expect(document.activeElement).toBe(previous)
  })

  it('keeps the card an owner dialog is open for when a poll brings a newer event', async () => {
    await openTrip(LIVE_PAGE)
    const count = live.events.length
    expect(counter()).toBe(`Event ${count} / ${count}`)
    expect(screen.getByTestId('live-pill').textContent).toContain('following')

    const edit = screen.getByRole('button', { name: 'Edit caption' })
    fireEvent.click(edit)
    const dialog = screen.getByRole('dialog', { name: 'Edit caption' })

    // The next poll brings a newer event while the dialog is open.
    site.published = { ...live, events: [...live.events, LATER] }
    await advance(POLL_MS)
    expect(counter()).toBe(`Event ${count} / ${count + 1}`)
    expect(cardText()).toContain(HEAD.text!)

    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Caption' }), { target: { value: CAPTION } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    await advance(0)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(counter()).toBe(`Event ${count} / ${count + 1}`)
    expect(cardText()).toContain(CAPTION)
    expect(document.activeElement).toBe(edit)
    // Jump to live goes on to the newer event.
    fireEvent.click(screen.getByTestId('jump-to-live'))
    expect(counter()).toBe(`Event ${count + 1} / ${count + 1}`)
  })
})
