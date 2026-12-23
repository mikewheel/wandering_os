import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatTripDates } from '../lib/format'
import { REPUBLISH_GIVE_UP_MS, REPUBLISH_LOOK_TIMES_MS } from '../lib/republish'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import { OWNER_TOKEN_KEY } from './OwnerMode'
import { TripLoadError, type ShowTrip } from './TripLoadError'

const API = 'https://api.example.com'
const TRIP = 'sf-jul-2026'
const FAILURE = `Couldn't load “trips/${TRIP}” — HTTP 403 for /trips/${TRIP}/data.json`
const HINT = 'Reload the page to try again, or see all trips.'
const OWNER_TEXT =
  'If you unpublished this trip, Re-publish brings it back. It also publishes a trip that has no page yet.'
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  'The trip has not come back after 2 minutes. A trip with many photos can take longer to publish.'

type FetchArgs = [url: string, init: RequestInit]
/** Every request but the trip's GET: the publish, and a delete through /v1/produce. */
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** `GET /v1/trips/<id>`, which tells the screen whether the trip is held or has ended. */
const tripLookup = vi.fn<(...args: FetchArgs) => Promise<Response>>()

/** The trip as the API lists it: hidden, and ended. */
const HIDDEN_TRIP = {
  tripId: TRIP,
  name: 'SF · Jul 2026',
  startedAt: '2026-07-01T16:00:00.000Z',
  endedAt: '2026-07-03T02:00:00.000Z',
  status: 'archived',
  withheld: 'hidden',
  holdReleasedAt: null,
}
const tripAnswer = (trip: object) => async () => new Response(JSON.stringify(trip), { status: 200 })
/** Loads the trip again for the screen; rejects while the trip is missing. */
const reload = vi.fn<() => Promise<ShowTrip>>()
/** Shows the trip a look has found. */
const show = vi.fn<ShowTrip>()

/** A look the test settles by hand, standing in for a request in flight. */
function lookInFlight() {
  let resolve!: (show: ShowTrip) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<ShowTrip>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A look that never answers, as a request the network holds. */
const hangingLook = () => new Promise<ShowTrip>(() => {})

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
  fetchMock.mockReset()
  fetchMock.mockImplementation(
    async () => new Response(`{"tripId":"${TRIP}","status":"publishing"}`, { status: 202 }),
  )
  tripLookup.mockReset()
  tripLookup.mockImplementation(tripAnswer(HIDDEN_TRIP))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    init.method === 'GET' ? tripLookup(url, init) : fetchMock(url, init),
  )
  reload.mockReset()
  reload.mockRejectedValue(new Error(`HTTP 403 for /trips/${TRIP}/data.json`))
  show.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderScreen({ token = null, apiBase = API }: { token?: string | null; apiBase?: string } = {}) {
  if (token) localStorage.setItem(OWNER_TOKEN_KEY, token)
  return render(
    <TripLoadError tripId={TRIP} apiBase={apiBase} reload={reload} hint={<p>{HINT}</p>}>
      <p>{FAILURE}</p>
    </TripLoadError>,
  )
}

/** Renders the owner's screen and lets the API's answer about the trip arrive. */
async function renderOwnerScreen() {
  const view = renderScreen({ token: 'owner-secret' })
  await advance(0)
  return view
}

const buttonNames = () => screen.getAllByRole('button').map((b) => b.textContent)
/** What went wrong, and the hint to reload while the screen has one. */
const alertText = () => screen.getByRole('alert').textContent
const republish = () => screen.getByRole('button', { name: 'Re-publish' })
const waitStatus = () => screen.getByTestId('republish-status')
const publishCalls = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/publish'))

/** Moves the clock on and lets the looks it sets off settle. */
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
/** When the last press of a button happened, on the test's clock. */
let pressedAt = 0
/** Moves the clock on to `ms` after the last press. */
const advanceTo = (ms: number) => advance(pressedAt + ms - Date.now())
/** Moves the clock on to the look number `count` of the schedule, counted from 1. */
const runLooks = (count: number) => advanceTo(REPUBLISH_LOOK_TIMES_MS[count - 1]!)
async function press(button: HTMLElement) {
  await act(async () => fireEvent.click(button))
  pressedAt = Date.now()
}
/** The question before Re-publish, which names the trip once the API has answered about it. */
const question = () => screen.getByRole('alertdialog', { name: /^Publish .+ now\?$/ })
/** Presses Re-publish and answers its question with Publish now. A refused publish leaves the question open. */
async function publishNow() {
  if (!screen.queryByRole('alertdialog')) {
    fireEvent.click(republish())
    waitToConfirm()
  }
  await press(within(question()).getByRole('button', { name: 'Publish now' }))
}

describe('TripLoadError for a visitor without a token', () => {
  it('shows the failure and the hint as an alert, with the gear and nothing else of owner mode', () => {
    renderScreen()

    expect(alertText()).toBe(FAILURE + HINT)
    expect(buttonNames()).toEqual(['⚙'])
    expect(screen.getByRole('button', { name: 'Owner mode' })).toBeTruthy()
    expect(screen.queryByText(/Re-publish/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows nothing of owner mode but the gear on a page with no API address', () => {
    renderScreen({ apiBase: '' })

    expect(alertText()).toBe(FAILURE + HINT)
    expect(buttonNames()).toEqual(['⚙'])
    expect(screen.queryByText(/Re-publish|unpublished|API address/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('takes a token in the gear, and then offers Re-publish', () => {
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode' }))
    expect(screen.getByText('Unlocks Re-publish for this trip, and Delete trip… once it has ended.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: ' owner-secret ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe('owner-secret')
    expect(screen.getByText(OWNER_TEXT)).toBeTruthy()
    expect(republish()).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('TripLoadError for the owner, with an API base', () => {
  it('says what the owner can do and offers Re-publish, without Unpublish', async () => {
    await renderOwnerScreen()

    expect(alertText()).toBe(FAILURE + HINT)
    expect(screen.getByText(OWNER_TEXT)).toBeTruthy()
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…'])
    expect(waitStatus().getAttribute('role')).toBe('status')
    expect(waitStatus().textContent).toBe('')

    // The gear holds the token only; Re-publish is on the screen.
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    expect(buttonNames()).toEqual(['⚙', 'Save', 'Sign out', 'Re-publish', 'Delete trip…'])
  })

  it('sends one Re-publish with the token, then looks for the trip on the schedule', async () => {
    await renderOwnerScreen()
    await publishNow()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer owner-secret')
    expect(waitStatus().textContent).toBe(WAITING)

    // Nothing before the first look is due, then one look at each time on the schedule.
    await advanceTo(REPUBLISH_LOOK_TIMES_MS[0]! - 1)
    expect(reload).not.toHaveBeenCalled()
    await advance(1)
    expect(reload).toHaveBeenCalledTimes(1)
    await runLooks(4)
    expect(reload).toHaveBeenCalledTimes(4)
    expect(waitStatus().textContent).toBe(WAITING)
    expect(publishCalls()).toHaveLength(1)
  })

  it('asks before it publishes, and Cancel sends nothing', async () => {
    await renderOwnerScreen()
    fireEvent.click(republish())

    expect(question().textContent).toContain('It will show on the site.')
    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(republish())
    await advance(10 * 60_000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('closes the question and gives focus back to Re-publish once the API accepts the publish', async () => {
    await renderOwnerScreen()
    await publishNow()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(waitStatus().textContent).toBe(WAITING)
    expect(document.activeElement).toBe(republish())
  })

  it('shows the trip once a look finds it, and stops looking', async () => {
    await renderOwnerScreen()
    await publishNow()
    reload.mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValueOnce(show)

    await runLooks(1)
    expect(show).not.toHaveBeenCalled()
    await runLooks(2)
    expect(reload).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenCalledTimes(1)
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('shows the trip that a look finds after the screen has given up', async () => {
    const inFlight = lookInFlight()
    reload.mockReturnValueOnce(inFlight.promise)
    await renderOwnerScreen()
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)

    await act(async () => inFlight.resolve(show))
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('says so after two minutes and offers Try again, which looks again without another publish', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)

    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…', 'Try again'])
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)

    const tryAgain = screen.getByRole('button', { name: 'Try again' })
    tryAgain.focus()
    await press(tryAgain)
    expect(publishCalls()).toHaveLength(1)
    expect(waitStatus().textContent).toBe(WAITING)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…'])
    // Try again leaves the page; focus goes to the control that stays.
    expect(document.activeElement).toBe(republish())
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length + 1)
  })

  it('clears a refusal when Try again starts the looks over', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    fetchMock.mockImplementation(async () => new Response('{"error":"try later"}', { status: 503 }))
    await publishNow()
    expect(waitStatus().textContent).toBe('Publish failed: try later')

    await press(screen.getByRole('button', { name: 'Try again' }))
    expect(waitStatus().textContent).toBe(WAITING)
  })

  it('sends the publish again from Re-publish once the looks have run out', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)

    await publishNow()
    expect(publishCalls()).toHaveLength(2)
    expect(waitStatus().textContent).toBe(WAITING)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…'])
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length + 1)
  })

  it('keeps to the schedule while a look hangs, and gives up after the last look', async () => {
    reload.mockReturnValueOnce(hangingLook())
    await renderOwnerScreen()
    await publishNow()

    await runLooks(3)
    expect(reload).toHaveBeenCalledTimes(3)
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)
  })

  it('gives up on time when no look answers', async () => {
    reload.mockImplementation(hangingLook)
    await renderOwnerScreen()
    await publishNow()

    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(WAITING)
    await advanceTo(REPUBLISH_GIVE_UP_MS - 1)
    expect(waitStatus().textContent).toBe(WAITING)
    await advance(1)
    expect(waitStatus().textContent).toBe(GAVE_UP)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…', 'Try again'])
  })

  it('starts the looks over when Re-publish is pressed again while it waits', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(2)
    expect(reload).toHaveBeenCalledTimes(2)

    await publishNow()
    expect(publishCalls()).toHaveLength(2)
    await advanceTo(REPUBLISH_LOOK_TIMES_MS[0]! - 1)
    expect(reload).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(reload).toHaveBeenCalledTimes(3)
  })

  it("shows the API's error in the status line until the next press, and waits for nothing", async () => {
    fetchMock.mockImplementation(
      async () => new Response(`{"error":"no trip ${TRIP}"}`, { status: 404 }),
    )
    await renderOwnerScreen()
    await publishNow()

    expect(screen.getAllByRole('status')).toEqual([waitStatus()])
    expect(waitStatus().textContent).toBe(`Publish failed: no trip ${TRIP}`)
    await advance(10 * 60_000)
    expect(waitStatus().textContent).toBe(`Publish failed: no trip ${TRIP}`)
    expect(reload).not.toHaveBeenCalled()
  })

  it('clears the error when Re-publish is pressed again, and waits once the API accepts it', async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response('{"error":"missing or invalid bearer token"}', { status: 401 }),
    )
    await renderOwnerScreen()
    await publishNow()
    expect(waitStatus().textContent).toBe('Publish failed: missing or invalid bearer token')

    let respond!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (respond = resolve)))
    await publishNow()
    expect(screen.getByRole('button', { name: 'Publishing…' })).toBeTruthy()
    expect(waitStatus().textContent).toBe('')

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    expect(waitStatus().textContent).toBe(WAITING)
  })

  it('keeps looking when a later Re-publish is refused, and says so when the looks run out', async () => {
    await renderOwnerScreen()
    await publishNow()
    const accepted = pressedAt
    await runLooks(1)

    fetchMock.mockImplementation(async () => new Response('{"error":"try later"}', { status: 503 }))
    await publishNow()
    expect(waitStatus().textContent).toBe('Publish failed: try later')

    pressedAt = accepted
    await runLooks(3)
    expect(reload).toHaveBeenCalledTimes(3)
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)
  })

  it('stops looking when the owner signs out', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(screen.queryByRole('button', { name: 'Re-publish' })).toBeNull()
    expect(screen.queryByTestId('republish-status')).toBeNull()
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('stops looking when the screen goes', async () => {
    const { unmount } = await renderOwnerScreen()
    await publishNow()
    unmount()
    await advance(10 * 60_000)
    expect(reload).not.toHaveBeenCalled()
  })

  it('sets off no look after one that was in flight when the screen went', async () => {
    const inFlight = lookInFlight()
    reload.mockReturnValueOnce(inFlight.promise)
    const { unmount } = await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(1)

    unmount()
    await act(async () => inFlight.reject(new Error('HTTP 403')))
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('keeps one round of looks when Re-publish is pressed again during a look', async () => {
    const inFlight = lookInFlight()
    reload.mockReturnValueOnce(inFlight.promise)
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    await publishNow()
    await act(async () => inFlight.reject(new Error('HTTP 403')))

    // Only the new round looks, on the schedule counted from the second press.
    await runLooks(2)
    expect(reload).toHaveBeenCalledTimes(3)
  })
})

describe('TripLoadError: what the API says about the trip', () => {
  const HELD_TRIP = { ...HIDDEN_TRIP, name: 'Lisbon', endedAt: null, status: 'live', withheld: 'held' }
  const publishDialog = (name: string) => screen.getByRole('alertdialog', { name: `Publish ${name} now?` })
  /** The lines under the question: the trip's dates, once the API gives them, and what publishing does. */
  const linesOf = (dialog: HTMLElement) =>
    dialog.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent)

  it('asks the API for the trip with the owner token, past the browser cache', async () => {
    await renderOwnerScreen()

    expect(tripLookup).toHaveBeenCalledTimes(1)
    const [url, init] = tripLookup.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}`)
    expect(init.cache).toBe('no-store')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer owner-secret')
  })

  it.each([
    [
      'a held trip',
      HELD_TRIP,
      'It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back.',
    ],
    ['a hidden trip that has ended', HIDDEN_TRIP, 'It will show on the site.'],
    ['a hidden trip that is live', { ...HIDDEN_TRIP, status: 'live', endedAt: null }, 'It will show on the site while it is live.'],
    ['a trip friends see that is live', { ...HELD_TRIP, withheld: null }, 'It will show on the site while it is live.'],
    ['a trip friends see that has ended', { ...HIDDEN_TRIP, withheld: null }, 'It will show on the site.'],
  ])('names %s in the question, and says what publishing does', async (_case, trip, body) => {
    tripLookup.mockImplementation(tripAnswer(trip))
    await renderOwnerScreen()
    fireEvent.click(republish())

    expect(linesOf(publishDialog(trip.name))).toEqual([formatTripDates(trip.startedAt, trip.endedAt), body])
  })

  it('publishes a held trip once the owner confirms, then looks for it', async () => {
    tripLookup.mockImplementation(tripAnswer(HELD_TRIP))
    await renderOwnerScreen()
    await publishNow()

    expect(publishCalls()).toHaveLength(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(waitStatus().textContent).toBe(WAITING)
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['is pending', () => new Promise<Response>(() => {})],
    ['failed', async () => new Response('{"error":"internal error"}', { status: 500 })],
    ['could not be sent', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['is not a trip', async () => new Response('{"tripId":"sf-jul-2026"}', { status: 200 })],
  ])('asks before Re-publish while the answer %s, and offers no Delete', async (_case, answer) => {
    tripLookup.mockImplementation(answer)
    await renderOwnerScreen()
    expect(buttonNames()).toEqual(['⚙', 'Re-publish'])

    fireEvent.click(republish())
    const dialog = screen.getByRole('alertdialog', { name: 'Publish this trip now?' })
    expect(linesOf(dialog)).toEqual(['It will show on the site at once, even if it is still live.'])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  describe('that it was deleted', () => {
    const deletedAnswer = () => new Response('{"error":"this trip was deleted"}', { status: 410 })
    const GONE = 'This trip was deleted. Go to the homepage'

    it('says so in place of Re-publish and the hint to reload, with a link to the homepage', async () => {
      tripLookup.mockImplementation(async () => deletedAnswer())
      await renderOwnerScreen()

      expect(alertText()).toBe(FAILURE)
      expect(screen.getByRole('status').textContent).toBe(GONE)
      expect(screen.getByRole('link', { name: 'Go to the homepage' }).getAttribute('href')).toBe('/')
      expect(screen.queryByText(OWNER_TEXT)).toBeNull()
      expect(buttonNames()).toEqual(['⚙'])
    })

    it('gives the hint back when the owner signs out, as a visitor sees no line about the delete', async () => {
      tripLookup.mockImplementation(async () => deletedAnswer())
      await renderOwnerScreen()
      fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

      expect(screen.queryByText(/deleted/)).toBeNull()
      expect(alertText()).toBe(FAILURE + HINT)
    })

    /** Renders the screen with its question about the trip out, and returns what answers it. */
    async function renderUnanswered() {
      let answer!: (res: Response) => void
      tripLookup.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)))
      await renderOwnerScreen()
      return () => act(async () => answer(deletedAnswer()))
    }
    const homeLink = () => screen.getByRole('link', { name: 'Go to the homepage' })

    it('gives the focus of Re-publish to the link that takes its place', async () => {
      const answerDeleted = await renderUnanswered()
      republish().focus()
      await answerDeleted()
      expect(document.activeElement).toBe(homeLink())
    })

    it.each([
      ['Cancel', (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))],
      ['Escape', (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: 'Escape' })],
    ])('gives the focus to the link when %s closes the question that was open', async (_name, close) => {
      const answerDeleted = await renderUnanswered()
      fireEvent.click(republish())
      await answerDeleted()
      close(question())
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(document.activeElement).toBe(homeLink())
    })

    it('leaves the focus where it was outside the buttons', async () => {
      const answerDeleted = await renderUnanswered()
      fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
      const field = screen.getByLabelText('Owner token')
      field.focus()
      await answerDeleted()
      expect(homeLink()).toBeTruthy()
      expect(document.activeElement).toBe(field)
    })

    it('takes no focus when nothing had it', async () => {
      const answerDeleted = await renderUnanswered()
      await answerDeleted()
      expect(homeLink()).toBeTruthy()
      expect(document.activeElement).toBe(document.body)
    })

    it('waits for a question that is open when the answer arrives', async () => {
      const answerDeleted = await renderUnanswered()
      fireEvent.click(republish())
      await answerDeleted()

      const dialog = screen.getByRole('alertdialog', { name: 'Publish this trip now?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(screen.getByRole('status').textContent).toBe(GONE)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['Re-publish', 'Publish now', 'Publishing…', 'Publish failed: HTTP 500'],
    ['Delete trip…', 'Delete trip', 'Deleting…', 'Delete failed: HTTP 500 from the server. Trying again is safe.'],
  ])('says in the status line why %s failed after its question was closed', async (name, confirm, running, failure) => {
    let settle!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (settle = resolve)))
    await renderOwnerScreen()
    fireEvent.click(screen.getByRole('button', { name }))
    waitToConfirm()
    await press(screen.getByRole('button', { name: confirm }))
    await press(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement?.textContent).toBe(running)

    await act(async () => settle(new Response('<html>bad</html>', { status: 500 })))
    await advance(10 * 60_000)
    expect(screen.getAllByRole('status')).toEqual([waitStatus()])
    expect(waitStatus().textContent).toBe(failure)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Delete trip…'])
  })

  it('says to end a trip that is still live on the phone before deleting it', async () => {
    tripLookup.mockImplementation(tripAnswer({ ...HIDDEN_TRIP, status: 'live', endedAt: null }))
    await renderOwnerScreen()

    expect(buttonNames()).toEqual(['⚙', 'Re-publish'])
    expect(screen.getByText('To delete this trip, end it on the phone first.')).toBeTruthy()
  })

  it('deletes a trip that has ended, and says so in place of Re-publish, the wait and the hint to reload', async () => {
    await renderOwnerScreen()
    await publishNow()
    expect(waitStatus().textContent).toBe(WAITING)
    expect(alertText()).toBe(FAILURE + HINT)

    fireEvent.click(screen.getByRole('button', { name: 'Delete trip…' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete SF · Jul 2026?' })
    expect(linesOf(dialog)[0]).toBe(formatTripDates(HIDDEN_TRIP.startedAt, HIDDEN_TRIP.endedAt))
    waitToConfirm()
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' })))

    const produce = fetchMock.mock.calls.filter(([url]) => url === `${API}/v1/produce`)
    expect(produce).toHaveLength(1)
    expect(sentEvent(produce[0]![1])).toMatchObject({ type: 'trip_delete', tripId: TRIP })
    expect(screen.getByRole('status').textContent).toBe(
      "Deleted. The trip's page and its homepage entry go within a minute. Go to the homepage",
    )
    expect(screen.queryByText(OWNER_TEXT)).toBeNull()
    expect(screen.queryByTestId('republish-status')).toBeNull()
    expect(alertText()).toBe(FAILURE)
    expect(buttonNames()).toEqual(['⚙'])
    // the looks for the trip stop
    await advance(10 * 60_000)
    expect(reload).not.toHaveBeenCalled()
  })
})

describe('TripLoadError: a Re-publish that the API refuses because the trip was deleted', () => {
  const GONE = 'This trip was deleted. Go to the homepage'
  const REFUSED = 'Publish failed: this trip was deleted'
  const refusal = () => new Response('{"error":"this trip was deleted"}', { status: 410 })
  const expectGone = () => {
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(GONE)
    expect(screen.queryByText(OWNER_TEXT)).toBeNull()
    expect(buttonNames()).toEqual(['⚙'])
    expect(alertText()).toBe(FAILURE)
  }

  it('says why in the question, and that the trip was deleted once the question closes', async () => {
    fetchMock.mockImplementation(async () => refusal())
    await renderOwnerScreen()
    await publishNow()
    expect(within(question()).getByRole('alert').textContent).toBe(REFUSED)

    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
    expectGone()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Go to the homepage' }))
  })

  it('says so at once when the question was closed before the answer', async () => {
    let settle!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (settle = resolve)))
    await renderOwnerScreen()
    await publishNow()
    await press(within(question()).getByRole('button', { name: 'Close' }))
    expect(document.activeElement?.textContent).toBe('Publishing…')

    await act(async () => settle(refusal()))
    expectGone()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Go to the homepage' }))
  })

  it('looks for the trip no more', async () => {
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    fetchMock.mockImplementation(async () => refusal())
    await publishNow()
    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
    await advance(10 * 60_000)

    expectGone()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not show the trip that an earlier look finds', async () => {
    const look = lookInFlight()
    reload.mockReturnValueOnce(look.promise)
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    fetchMock.mockImplementation(async () => refusal())
    await publishNow()
    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
    await act(async () => look.resolve(show))

    expectGone()
    expect(show).not.toHaveBeenCalled()
  })
})

describe('TripLoadError: a look that finds the trip while a question is open', () => {
  const question = () => screen.getByRole('alertdialog', { name: 'Delete SF · Jul 2026?' })
  const pressIn = (dialog: HTMLElement, name: string) => press(within(dialog).getByRole('button', { name }))
  const produceCalls = () => fetchMock.mock.calls.filter(([url]) => url === `${API}/v1/produce`)

  /** Re-publish is accepted, the first look is out, and the owner has pressed Delete trip…. */
  async function askDuringLook() {
    const look = lookInFlight()
    reload.mockReturnValueOnce(look.promise)
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    await press(screen.getByRole('button', { name: 'Delete trip…' }))
    waitToConfirm()
    return (found: ShowTrip) => act(async () => look.resolve(found))
  }

  it('waits for Cancel before it shows the trip', async () => {
    const answerLook = await askDuringLook()
    await answerLook(show)
    expect(show).not.toHaveBeenCalled()

    await pressIn(question(), 'Cancel')
    expect(show).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledWith(null)
    expect(produceCalls()).toEqual([])
  })

  describe('closed while the delete runs', () => {
    /** Confirms the delete, closes the question, and lets the look find the trip. */
    async function leaveDelete() {
      const answerLook = await askDuringLook()
      let settle!: (res: Response) => void
      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (settle = resolve)))
      await pressIn(question(), 'Delete trip')
      await pressIn(question(), 'Close')
      await answerLook(show)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(screen.getByRole('button', { name: 'Deleting…' })).toBeTruthy()
      expect(show).not.toHaveBeenCalled()
      return (res: Response) => act(async () => settle(res))
    }

    it('waits for the answer, and hands the trip what went wrong', async () => {
      const answerDelete = await leaveDelete()
      await answerDelete(new Response('{"error":"internal error"}', { status: 500 }))
      expect(show).toHaveBeenCalledTimes(1)
      expect(show).toHaveBeenCalledWith('Delete of the trip failed: HTTP 500 from the server. Trying again is safe.')
    })

    it('does not show the trip when the API accepts the delete', async () => {
      const answerDelete = await leaveDelete()
      await answerDelete(new Response('{"duplicate":false}', { status: 202 }))
      expect(show).not.toHaveBeenCalled()
      expect(screen.getByRole('status').textContent).toMatch(/^Deleted\./)
    })
  })

  it('hands the trip no refusal of a second Re-publish, as the trip is back', async () => {
    const look = lookInFlight()
    reload.mockReturnValueOnce(look.promise)
    await renderOwnerScreen()
    await publishNow()
    await runLooks(1)
    fetchMock.mockImplementation(async () => new Response('{"error":"try later"}', { status: 503 }))
    await publishNow()
    await press(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(waitStatus().textContent).toBe('Publish failed: try later')
    await act(async () => look.resolve(show))
    expect(show).toHaveBeenCalledWith(null)
  })

  it('leaves a refused delete its error, and shows the trip after Cancel', async () => {
    const answerLook = await askDuringLook()
    fetchMock.mockImplementation(async () => new Response('{"error":"internal error"}', { status: 500 }))
    await pressIn(question(), 'Delete trip')
    await answerLook(show)

    expect(within(question()).getByRole('alert').textContent).toContain('failed')
    expect(show).not.toHaveBeenCalled()
    await pressIn(question(), 'Cancel')
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('does not show the trip once the API has accepted the delete', async () => {
    const answerLook = await askDuringLook()
    await pressIn(question(), 'Delete trip')
    await answerLook(show)
    await advance(10 * 60_000)

    expect(produceCalls()).toHaveLength(1)
    expect(show).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toMatch(/^Deleted\./)
  })
})

describe('TripLoadError for the owner, without an API base', () => {
  it('says Re-publish needs an API address and offers no Re-publish', () => {
    renderScreen({ token: 'owner-secret', apiBase: '' })

    const owner = screen.getByText(/If you unpublished this trip/)
    expect(owner.textContent).toBe(
      'If you unpublished this trip, Re-publish brings it back. This page has no API address to ' +
        'send it to: open the page with ?api=<API base URL>.',
    )
    expect(buttonNames()).toEqual(['⚙'])
    expect(within(document.body).queryByTestId('republish-status')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tripLookup).not.toHaveBeenCalled()
  })
})
