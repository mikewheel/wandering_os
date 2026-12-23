import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REPUBLISH_GIVE_UP_MS, REPUBLISH_LOOK_TIMES_MS } from '../lib/republish'
import { waitToConfirm } from '../test-confirm'
import { OWNER_TOKEN_KEY } from './OwnerMode'
import { TripLoadError } from './TripLoadError'

const API = 'https://api.example.com'
const TRIP = 'sf-jul-2026'
const FAILURE = `Couldn't load “trips/${TRIP}” — HTTP 403 for /trips/${TRIP}/data.json`
const OWNER_TEXT =
  'If you unpublished this trip, Re-publish brings it back. It also publishes a trip that has no page yet.'
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  'The trip has not come back after 2 minutes. A trip with many photos can take longer to publish.'

type FetchArgs = [url: string, init: RequestInit]
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** Loads the trip again for the screen; rejects while the trip is missing. */
const reload = vi.fn<() => Promise<void>>()

/** A look the test settles by hand, standing in for a request in flight. */
function lookInFlight() {
  let reject!: (reason: unknown) => void
  const promise = new Promise<void>((_, rej) => (reject = rej))
  return { promise, reject }
}

/** A look that never answers, as a request the network holds. */
const hangingLook = () => new Promise<void>(() => {})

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
  vi.stubGlobal('fetch', fetchMock)
  reload.mockReset()
  reload.mockRejectedValue(new Error(`HTTP 403 for /trips/${TRIP}/data.json`))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderScreen({ token = null, apiBase = API }: { token?: string | null; apiBase?: string } = {}) {
  if (token) localStorage.setItem(OWNER_TOKEN_KEY, token)
  return render(
    <TripLoadError tripId={TRIP} apiBase={apiBase} reload={reload}>
      <p>{FAILURE}</p>
    </TripLoadError>,
  )
}

const buttonNames = () => screen.getAllByRole('button').map((b) => b.textContent)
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
const question = () => screen.getByRole('alertdialog', { name: 'Publish this trip now?' })
/** Presses Re-publish and answers its question with Publish now. A refused publish leaves the question open. */
async function publishNow() {
  if (!screen.queryByRole('alertdialog')) {
    fireEvent.click(republish())
    waitToConfirm()
  }
  await press(within(question()).getByRole('button', { name: 'Publish now' }))
}

describe('TripLoadError for a visitor without a token', () => {
  it('shows the failure as an alert, with the gear and nothing else of owner mode', () => {
    renderScreen()

    expect(screen.getByRole('alert').textContent).toContain(FAILURE)
    expect(buttonNames()).toEqual(['⚙'])
    expect(screen.getByRole('button', { name: 'Owner mode' })).toBeTruthy()
    expect(screen.queryByText(/Re-publish/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows nothing of owner mode but the gear on a page with no API address', () => {
    renderScreen({ apiBase: '' })

    expect(screen.getByRole('alert').textContent).toContain(FAILURE)
    expect(buttonNames()).toEqual(['⚙'])
    expect(screen.queryByText(/Re-publish|unpublished|API address/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('takes a token in the gear, and then offers Re-publish', () => {
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode' }))
    expect(screen.getByText('Unlocks Re-publish for this trip.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: ' owner-secret ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(localStorage.getItem(OWNER_TOKEN_KEY)).toBe('owner-secret')
    expect(screen.getByText(OWNER_TEXT)).toBeTruthy()
    expect(republish()).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('TripLoadError for the owner, with an API base', () => {
  it('says what the owner can do and offers Re-publish, without Unpublish', () => {
    renderScreen({ token: 'owner-secret' })

    expect(screen.getByRole('alert').textContent).toContain(FAILURE)
    expect(screen.getByText(OWNER_TEXT)).toBeTruthy()
    expect(screen.getByRole('alert').textContent).not.toContain(OWNER_TEXT)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish'])
    expect(waitStatus().getAttribute('role')).toBe('status')
    expect(waitStatus().textContent).toBe('')

    // The gear holds the token only; Re-publish is on the screen.
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode (on)' }))
    expect(buttonNames()).toEqual(['⚙', 'Save', 'Sign out', 'Re-publish'])
  })

  it('sends one Re-publish with the token, then looks for the trip on the schedule', async () => {
    renderScreen({ token: 'owner-secret' })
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

  it('asks before it publishes, as the trip may be held until it ends, and Cancel sends nothing', async () => {
    renderScreen({ token: 'owner-secret' })
    fireEvent.click(republish())

    expect(question().textContent).toContain('If it is held until it ends, it will show on the site while it is live.')
    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(republish())
    await advance(10 * 60_000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('closes the question and gives focus back to Re-publish once the API accepts the publish', async () => {
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(waitStatus().textContent).toBe(WAITING)
    expect(document.activeElement).toBe(republish())
  })

  it('stops looking once a look finds the trip', async () => {
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    reload.mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValueOnce(undefined)

    await runLooks(2)
    expect(reload).toHaveBeenCalledTimes(2)
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('says so after two minutes and offers Try again, which looks again without another publish', async () => {
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)

    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Try again'])
    await advance(10 * 60_000)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)

    const tryAgain = screen.getByRole('button', { name: 'Try again' })
    tryAgain.focus()
    await press(tryAgain)
    expect(publishCalls()).toHaveLength(1)
    expect(waitStatus().textContent).toBe(WAITING)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish'])
    // Try again leaves the page; focus goes to the control that stays.
    expect(document.activeElement).toBe(republish())
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length + 1)
  })

  it('clears a refusal when Try again starts the looks over', async () => {
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    fetchMock.mockImplementation(async () => new Response('{"error":"try later"}', { status: 503 }))
    await publishNow()
    expect(waitStatus().textContent).toBe('Publish failed: try later')

    await press(screen.getByRole('button', { name: 'Try again' }))
    expect(waitStatus().textContent).toBe(WAITING)
  })

  it('sends the publish again from Re-publish once the looks have run out', async () => {
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)

    await publishNow()
    expect(publishCalls()).toHaveLength(2)
    expect(waitStatus().textContent).toBe(WAITING)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish'])
    await runLooks(1)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length + 1)
  })

  it('keeps to the schedule while a look hangs, and gives up after the last look', async () => {
    reload.mockReturnValueOnce(hangingLook())
    renderScreen({ token: 'owner-secret' })
    await publishNow()

    await runLooks(3)
    expect(reload).toHaveBeenCalledTimes(3)
    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(GAVE_UP)
  })

  it('gives up on time when no look answers', async () => {
    reload.mockImplementation(hangingLook)
    renderScreen({ token: 'owner-secret' })
    await publishNow()

    await runLooks(REPUBLISH_LOOK_TIMES_MS.length)
    expect(reload).toHaveBeenCalledTimes(REPUBLISH_LOOK_TIMES_MS.length)
    expect(waitStatus().textContent).toBe(WAITING)
    await advanceTo(REPUBLISH_GIVE_UP_MS - 1)
    expect(waitStatus().textContent).toBe(WAITING)
    await advance(1)
    expect(waitStatus().textContent).toBe(GAVE_UP)
    expect(buttonNames()).toEqual(['⚙', 'Re-publish', 'Try again'])
  })

  it('starts the looks over when Re-publish is pressed again while it waits', async () => {
    renderScreen({ token: 'owner-secret' })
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
    renderScreen({ token: 'owner-secret' })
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
    renderScreen({ token: 'owner-secret' })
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
    renderScreen({ token: 'owner-secret' })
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
    renderScreen({ token: 'owner-secret' })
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
    const { unmount } = renderScreen({ token: 'owner-secret' })
    await publishNow()
    unmount()
    await advance(10 * 60_000)
    expect(reload).not.toHaveBeenCalled()
  })

  it('sets off no look after one that was in flight when the screen went', async () => {
    const inFlight = lookInFlight()
    reload.mockReturnValueOnce(inFlight.promise)
    const { unmount } = renderScreen({ token: 'owner-secret' })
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
    renderScreen({ token: 'owner-secret' })
    await publishNow()
    await runLooks(1)
    await publishNow()
    await act(async () => inFlight.reject(new Error('HTTP 403')))

    // Only the new round looks, on the schedule counted from the second press.
    await runLooks(2)
    expect(reload).toHaveBeenCalledTimes(3)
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
  })
})
