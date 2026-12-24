import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerTrip } from '../lib/owner'
import type { OwnerChange } from '../lib/ownerChanges'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import type { Ev } from '../types'
import { InsertComposer, OwnerGear, TripAdminActions, type PublishCheck, type TripAction } from './OwnerMode'

const API = 'https://api.example.com'
const TRIP = 'sf-jul-2026'
const UNPUBLISHED = 'Unpublished — hidden from the web and MCP. Re-publish brings it back.'

type FetchArgs = [url: string, init: RequestInit]
/** The requests that change something. */
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** `GET /v1/trips/<id>`, which the gear asks about its trip. */
const tripLookup = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** A trip that friends see, and that has ended. */
const PUBLIC: OwnerTrip = {
  tripId: TRIP,
  name: 'Lisbon',
  startedAt: '2026-07-01T09:00:00.000Z',
  endedAt: '2026-07-04T18:00:00.000Z',
  status: 'archived',
  withheld: null,
  holdReleasedAt: null,
}
/** The API's answer with other fields than the public trip's, which can be ones that the site does not know. */
const tripWith = (fields: object) => new Response(JSON.stringify({ ...PUBLIC, ...fields }), { status: 200 })
const lookedUp = (trip: Partial<OwnerTrip> = {}) => tripWith(trip)
/** The browser's own confirm box, which the Blog tab's web view answers with Cancel. */
let nativeConfirm: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('{"status":"hidden"}', { status: 202 }))
  tripLookup.mockReset()
  tripLookup.mockImplementation(async () => lookedUp())
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => (init.method === 'GET' ? tripLookup : fetchMock)(url, init))
  nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const press = (button: HTMLElement) => act(async () => fireEvent.click(button))

/** Renders the gear signed in on a trip page and opens its panel. */
async function openGear(token: string | null = 'owner-secret') {
  const onToken = vi.fn()
  render(<OwnerGear token={token} onToken={onToken} tripId={TRIP} apiBase={API} />)
  await press(screen.getByRole('button', { name: /^Owner mode/ }))
  return { onToken }
}

const unpublishButton = () => screen.getByRole('button', { name: 'Unpublish' })
const dialog = () => screen.getByRole('alertdialog', { name: 'Unpublish this trip?' })

describe('OwnerGear: Unpublish', () => {
  it('asks in an in-page dialog and sends nothing until it is confirmed', async () => {
    await openGear()
    fireEvent.click(unpublishButton())

    expect(dialog().textContent).toContain(
      'Hides the trip from the website and MCP. Re-publish brings it back.',
    )
    expect(within(dialog()).getByRole('button', { name: 'Unpublish' })).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('Cancel sends nothing and returns focus to the Unpublish button', async () => {
    await openGear()
    fireEvent.click(unpublishButton())
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(document.activeElement).toBe(unpublishButton())
  })

  it('Confirm sends DELETE /v1/trips/<id> once, then shows the status note', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    await openGear()
    fireEvent.click(unpublishButton())
    waitToConfirm()
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Unpublish' }))

    // In flight: the dialog stays up with the busy label.
    expect(within(dialog()).getByRole('button', { name: 'Hiding…' })).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()

    await act(async () => respond(new Response('{"status":"hidden"}', { status: 202 })))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}`)
    expect(init.method).toBe('DELETE')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer owner-secret')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(UNPUBLISHED)
    expect(document.activeElement).toBe(unpublishButton())
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('shows a refusal in the dialog, which stays open', async () => {
    fetchMock.mockImplementation(
      async () => new Response('{"error":"trip publishing is owner-only"}', { status: 403 }),
    )
    await openGear()
    fireEvent.click(unpublishButton())
    waitToConfirm()
    await act(async () => {
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Unpublish' }))
    })

    expect(within(dialog()).getByRole('alert').textContent).toBe(
      'Unpublish failed: trip publishing is owner-only',
    )
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('clears an older status note when the request starts', async () => {
    await openGear()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    })
    expect(screen.getByRole('status').textContent).toBe('Publishing… the page refreshes shortly.')

    fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
    fireEvent.click(unpublishButton())
    waitToConfirm()
    expect(screen.getByRole('status')).toBeTruthy() // still there while the owner decides
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Unpublish' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the dialog out of the token form, so nothing in it can submit the form', async () => {
    const { onToken } = await openGear()
    const opener = unpublishButton()
    fireEvent.click(opener)

    expect(dialog().closest('form')).toBeNull()
    expect(opener.closest('form')).toBeNull()
    // React delivers events to the ancestors of the component that rendered
    // the dialog; a submit from inside it must not reach the token form.
    fireEvent.submit(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(onToken).not.toHaveBeenCalled()
  })
})

describe('OwnerGear: panel', () => {
  it('Re-publish posts at once, without a confirmation', async () => {
    await openGear()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    })

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(screen.getByRole('status').textContent).toBe('Publishing… the page refreshes shortly.')
  })

  it('takes no press on a trip action while a Re-publish is in flight, and leaves the focus on it', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    await openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    await press(republish)

    expect(republish.textContent).toBe('Publishing…')
    for (const button of [republish, unpublishButton()]) {
      expect(button.getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(button)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()

    republish.focus()
    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    expect(republish.textContent).toBe('Re-publish')
    expect(document.activeElement).toBe(republish)
    for (const button of [republish, unpublishButton()]) expect(button.hasAttribute('aria-disabled')).toBe(false)
  })

  it('shows a failed Re-publish in the status note until the next press', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('<html>bad</html>', { status: 502 }))
    await openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    await act(async () => fireEvent.click(republish))
    act(() => void vi.advanceTimersByTime(60_000))
    expect(screen.getByRole('status').textContent).toBe('Publish failed: HTTP 502')

    await act(async () => fireEvent.click(republish))
    expect(screen.getByRole('status').textContent).toBe('Publishing… the page refreshes shortly.')
  })

  it('takes away the note about an accepted request after a few seconds', async () => {
    await openGear()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Re-publish' })))
    expect(screen.getByRole('status')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(8_000))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('Save stores the trimmed token and closes the panel', async () => {
    const { onToken } = await openGear(null)
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: '  tok-1  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onToken).toHaveBeenCalledTimes(1)
    expect(onToken).toHaveBeenCalledWith('tok-1')
    expect(screen.queryByLabelText('Owner token')).toBeNull()
  })

  it('Sign out clears the token', async () => {
    const { onToken } = await openGear()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(onToken).toHaveBeenCalledWith(null)
  })

  it('offers the trip actions only when signed in', async () => {
    await openGear(null)
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Re-publish' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
})

describe('OwnerGear: keyboard', () => {
  const gear = () => screen.getByRole('button', { name: /^Owner mode/ })

  it('closes the panel on Escape and gives focus back to the gear', async () => {
    await openGear()
    const field = screen.getByLabelText('Owner token')
    field.focus()
    fireEvent.keyDown(field, { key: 'Escape' })

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })

  it('leaves Escape in the Unpublish dialog to the dialog', async () => {
    await openGear()
    fireEvent.click(unpublishButton())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByLabelText('Owner token')).toBeTruthy()
    expect(document.activeElement).toBe(unpublishButton())
  })

  it('gives focus back to the gear after Save', async () => {
    await openGear(null)
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: 'tok-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })

  it('gives focus back to the gear after Sign out', async () => {
    await openGear()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })
})

describe('OwnerGear: hint', () => {
  it('says what the token unlocks on a trip page', async () => {
    await openGear(null)
    expect(screen.getByText('Unlocks Edit, Delete and “+ insert here” on the cards.')).toBeTruthy()
  })

  it('takes the hint of the page it is on', () => {
    render(<OwnerGear token={null} onToken={vi.fn()} hint="Unlocks Re-publish for this trip." />)
    fireEvent.click(screen.getByRole('button', { name: 'Owner mode' }))
    expect(screen.getByText('Unlocks Re-publish for this trip.')).toBeTruthy()
    expect(screen.queryByText(/insert here/)).toBeNull()
  })
})

describe('TripAdminActions for a page that reports the requests itself', () => {
  function renderActions(props: Partial<Parameters<typeof TripAdminActions>[0]> = {}) {
    const onRequest = vi.fn<(action: TripAction, request: Promise<unknown>) => void>()
    render(
      <TripAdminActions
        tripId={TRIP}
        apiBase={API}
        token="owner-secret"
        offerUnpublish={false}
        confirmPublish={async () => 'publish'}
        publishBody=""
        onRequest={onRequest}
        {...props}
      />,
    )
    return { onRequest }
  }

  it('offers Re-publish alone', () => {
    renderActions()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-publish'])
  })

  it('hands the page each request as it is sent, and shows no note of its own', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    const { onRequest } = renderActions()
    await press(screen.getByRole('button', { name: 'Re-publish' }))

    expect(screen.getByRole('button', { name: 'Publishing…' })).toBeTruthy()
    expect(onRequest).toHaveBeenCalledTimes(1)
    const [action, request] = onRequest.mock.calls[0]!
    expect(action).toBe('publish')

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    await expect(request).resolves.toEqual({ status: 'publishing' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: 'Re-publish' })).toBeTruthy()
  })

  it('hands the page a refused request, and shows no note of its own', async () => {
    fetchMock.mockImplementation(async () => new Response(`{"error":"no trip ${TRIP}"}`, { status: 404 }))
    const { onRequest } = renderActions()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    })

    expect(onRequest).toHaveBeenCalledTimes(1)
    await expect(onRequest.mock.calls[0]![1]).rejects.toThrow(`Publish failed: no trip ${TRIP}`)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: 'Re-publish' })).toBeTruthy()
  })
})

describe('TripAdminActions: Delete trip', () => {
  const NAME = 'SF · Jul 2026'
  const EVENT_ID = '9e8d7c6b-5a49-4f38-9e27-d16c05b4a392'
  const DELETED = "Deleted. The trip's page and its homepage entry go within a minute."

  function renderDelete(props: Partial<Parameters<typeof TripAdminActions>[0]> = {}) {
    const onDeleted = vi.fn()
    render(
      <TripAdminActions
        tripId={TRIP}
        tripName={NAME}
        apiBase={API}
        token="owner-secret"
        ended
        confirmPublish
        publishBody=""
        onDeleted={onDeleted}
        {...props}
      />,
    )
    return { onDeleted }
  }
  const deleteButton = () => screen.getByRole('button', { name: 'Delete trip…' })
  const deleteDialog = () => screen.getByRole('alertdialog', { name: `Delete ${NAME}?` })
  /** The envelope of each request, as the API received it. */
  const sentEnvelopes = () => fetchMock.mock.calls.map(([, init]) => sentEvent<Record<string, unknown>>(init))
  const accepted = (duplicate = false) =>
    new Response(JSON.stringify({ eventId: EVENT_ID, duplicate, seq: '01KDZ7X6M3QW8E5R2T9Y4V1P0N' }), { status: 202 })

  it('offers Delete trip… for a trip that has ended', () => {
    renderDelete()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-publish', 'Unpublish', 'Delete trip…'])
    expect(screen.queryByText(/end it on the phone/)).toBeNull()
  })

  it('says to end a live or held trip on the phone first, and offers no Delete', () => {
    renderDelete({ ended: false })
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
    expect(screen.getByText('To delete this trip, end it on the phone first.')).toBeTruthy()
  })

  it('offers neither while the page does not know whether the trip has ended', () => {
    renderDelete({ ended: undefined })
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
    expect(screen.queryByText(/end it on the phone/)).toBeNull()
  })

  it('asks in an in-page dialog that names the trip, and Cancel sends nothing', () => {
    renderDelete()
    fireEvent.click(deleteButton())

    expect(deleteDialog().textContent).toContain(
      'Its page, its homepage entry and its answers in MCP go. The private archive keeps its events. This cannot be undone.',
    )
    expect(within(deleteDialog()).getByRole('button', { name: 'Delete trip' })).toBeTruthy()
    expect(document.activeElement).toBe(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(deleteButton())
  })

  it('sends one trip_delete through /v1/produce, then says the trip is deleted and links to the homepage', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    const { onDeleted } = renderDelete()
    fireEvent.click(deleteButton())
    waitToConfirm()
    fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Delete trip' }))
    expect(within(deleteDialog()).getByRole('button', { name: 'Deleting…' })).toBeTruthy()

    await act(async () => respond(accepted()))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/produce`)
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer owner-secret')
    const [envelope] = sentEnvelopes()
    expect(envelope).toEqual({
      schema: 1,
      eventId: expect.any(String),
      type: 'trip_delete',
      createdAt: expect.any(String),
      tzOffsetMin: expect.any(Number),
      tripId: TRIP,
      streamSessionId: null,
      text: null,
      meta: {},
    })

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(`${DELETED} Go to the homepage`)
    const home = screen.getByRole('link', { name: 'Go to the homepage' })
    expect(home.getAttribute('href')).toBe('/')
    expect(document.activeElement).toBe(home)
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(onDeleted).toHaveBeenCalledTimes(1)
  })

  it('shows each failure in the dialog, and every retry sends the same eventId', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{"error":"owner token required"}', { status: 403 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(accepted(true))
    const { onDeleted } = renderDelete()
    fireEvent.click(deleteButton())
    const confirm = () => within(deleteDialog()).getByRole('button', { name: 'Delete trip' })

    waitToConfirm()
    await act(async () => fireEvent.click(confirm()))
    expect(within(deleteDialog()).getByRole('alert').textContent).toBe(
      'Delete failed: owner token required. Check the owner token in the gear menu.',
    )

    await act(async () => fireEvent.click(confirm()))
    expect(within(deleteDialog()).getByRole('alert').textContent).toBe(
      `Delete: couldn't reach the API at ${API} — if the request got through, trying again is safe.`,
    )

    // Closing and opening the dialog again keeps the envelope too.
    fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(deleteButton())
    waitToConfirm()
    await act(async () => fireEvent.click(confirm()))

    // the API answers the repeat as a duplicate, which counts as deleted
    expect(screen.getByRole('status').textContent).toContain(DELETED)
    expect(onDeleted).toHaveBeenCalledTimes(1)
    const ids = sentEnvelopes().map((envelope) => envelope.eventId)
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(1)
  })

  it('takes its label from the page, for a list whose rows name the trip', () => {
    renderDelete({ deleteLabel: 'Delete…', offerUnpublish: false })
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-publish', 'Delete…'])
  })

  it('reaches the delete from the gear on a trip page', async () => {
    render(<OwnerGear token="owner-secret" onToken={vi.fn()} tripId={TRIP} tripName={NAME} ended apiBase={API} />)
    await press(screen.getByRole('button', { name: /^Owner mode/ }))
    fireEvent.click(deleteButton())
    expect(deleteDialog()).toBeTruthy()
  })

  describe('from the gear, once its panel has closed and opened again', () => {
    const gear = () => screen.getByRole('button', { name: /^Owner mode/ })
    const renderGear = (tripId = TRIP) => (
      <OwnerGear token="owner-secret" onToken={vi.fn()} tripId={tripId} tripName={NAME} ended apiBase={API} />
    )
    const reopen = async () => {
      await press(gear())
      await press(gear())
    }
    const confirmDelete = () => {
      waitToConfirm()
      return act(async () => fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Delete trip' })))
    }

    it('sends the same eventId from a retry after the panel closed', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(accepted(true))
      render(renderGear())
      await press(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()
      fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))

      await reopen()
      fireEvent.click(deleteButton())
      await confirmDelete()

      expect(screen.getByRole('status').textContent).toContain(DELETED)
      const ids = sentEnvelopes().map((envelope) => envelope.eventId)
      expect(ids).toHaveLength(2)
      expect(new Set(ids).size).toBe(1)
    })

    it('still says the trip is deleted when the panel opens again, and offers none of its actions', async () => {
      fetchMock.mockResolvedValueOnce(accepted())
      render(renderGear())
      await press(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()

      await reopen()
      expect(screen.getByRole('status').textContent).toBe(`${DELETED} Go to the homepage`)
      expect(screen.queryByRole('button', { name: /^(Re-publish|Unpublish|Delete trip…)$/ })).toBeNull()
      // the link took focus when the delete was accepted, and does not take it again
      expect(document.activeElement).not.toBe(screen.getByRole('link', { name: 'Go to the homepage' }))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // The API has nothing more to say about a deleted trip.
      expect(tripLookup).toHaveBeenCalledTimes(1)
    })

    it("builds a new trip_delete for another trip, and keeps no other trip's", async () => {
      fetchMock.mockResolvedValue(accepted())
      const { rerender } = render(renderGear())
      await press(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()

      rerender(renderGear('test-porto'))
      await reopen()
      fireEvent.click(deleteButton())
      await confirmDelete()

      const [first, second] = sentEnvelopes()
      expect(second).toMatchObject({ type: 'trip_delete', tripId: 'test-porto' })
      expect(second!.eventId).not.toBe(first!.eventId)
    })
  })
})

describe('TripAdminActions: Re-publish of a trip that may be held', () => {
  const NAME = 'Lisbon'
  function renderHeld(props: Partial<Parameters<typeof TripAdminActions>[0]> = {}) {
    const onRequest = vi.fn<(action: TripAction, request: Promise<unknown>) => void>()
    const onPublished = vi.fn<() => void>()
    render(
      <TripAdminActions
        tripId={TRIP}
        tripName={NAME}
        apiBase={API}
        token="owner-secret"
        offerUnpublish={false}
        confirmPublish
        publishBody="It will show on the site while it is live."
        onRequest={onRequest}
        onPublished={onPublished}
        {...props}
      />,
    )
    return { onRequest, onPublished }
  }
  const publishDialog = () => screen.getByRole('alertdialog', { name: `Publish ${NAME} now?` })

  it('asks first, naming the trip, and Cancel sends nothing', () => {
    const { onRequest } = renderHeld()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    fireEvent.click(republish)

    expect(publishDialog().textContent).toContain('It will show on the site while it is live.')
    expect(document.activeElement).toBe(within(publishDialog()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onRequest).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(republish)
  })

  it('Publish now sends the publish once and hands the page the request', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    const { onRequest, onPublished } = renderHeld()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' }))
    expect(within(publishDialog()).getByRole('button', { name: 'Publishing…' })).toBeTruthy()
    expect(onPublished).not.toHaveBeenCalled()

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(onRequest).toHaveBeenCalledTimes(1)
    await expect(onRequest.mock.calls[0]![1]).resolves.toEqual({ status: 'publishing' })
    expect(onPublished).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows a refused publish in the dialog, which stays open', async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":"this trip was deleted"}', { status: 410 }))
    const { onPublished } = renderHeld()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    await act(async () => fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' })))
    expect(within(publishDialog()).getByRole('alert').textContent).toBe('Publish failed: this trip was deleted')
    expect(onPublished).not.toHaveBeenCalled()
  })

  it('asks about this trip when the page does not know its name', () => {
    renderHeld({ tripName: undefined })
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    expect(screen.getByRole('alertdialog', { name: 'Publish this trip now?' })).toBeTruthy()
  })

  it('shows a note of its own when the page does not report the publish', async () => {
    renderHeld({ onRequest: undefined })
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    await act(async () => fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' })))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Publishing… the page refreshes shortly.')
  })
})

describe('OwnerGear: Re-publish after Unpublish', () => {
  const NAME = 'Lisbon'
  const gear = () => screen.getByRole('button', { name: /^Owner mode/ })
  const republish = () => screen.getByRole('button', { name: 'Re-publish' })
  const question = () => screen.queryByRole('alertdialog', { name: `Publish ${NAME} now?` })
  const methods = () => fetchMock.mock.calls.map(([, init]) => init.method)

  /** Opens the gear on the trip's page and hides the trip; the API answers the Unpublish with `answer`. */
  async function unpublishFromGear({ ended, answer }: { ended: boolean; answer?: Response }) {
    tripLookup.mockImplementation(async () => lookedUp(ended ? {} : { status: 'live', endedAt: null }))
    render(<OwnerGear token="owner-secret" onToken={vi.fn()} tripId={TRIP} tripName={NAME} ended={ended} apiBase={API} />)
    await press(gear())
    if (answer) fetchMock.mockResolvedValueOnce(answer)
    fireEvent.click(unpublishButton())
    waitToConfirm()
    await press(within(dialog()).getByRole('button', { name: 'Unpublish' }))
    if (answer) fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(methods()).toEqual(['DELETE'])
  }

  it.each([
    ['is live', false, 'It will show on the site while it is live.'],
    ['has ended', true, 'It will show on the site.'],
  ])('asks before it puts a trip that %s back on the site, also after the panel closed', async (_state, ended, body) => {
    await unpublishFromGear({ ended })
    await press(republish())
    expect(question()!.querySelector('p')!.textContent).toBe(body)
    fireEvent.click(within(question()!).getByRole('button', { name: 'Cancel' }))

    await press(gear())
    await press(gear())
    await press(republish())
    expect(question()).not.toBeNull()
    expect(methods()).toEqual(['DELETE'])
  })

  it('publishes with one press again once the API has accepted the Re-publish', async () => {
    await unpublishFromGear({ ended: false })
    await press(republish())
    waitToConfirm()
    await press(within(question()!).getByRole('button', { name: 'Publish now' }))
    expect(question()).toBeNull()

    await press(republish())
    expect(question()).toBeNull()
    expect(methods()).toEqual(['DELETE', 'POST', 'POST'])
  })

  it('asks after an Unpublish that failed, which may have hidden the trip', async () => {
    await unpublishFromGear({ ended: false, answer: new Response('{"error":"internal error"}', { status: 500 }) })
    await press(republish())
    expect(question()).not.toBeNull()
    expect(methods()).toEqual(['DELETE'])
  })
})

describe('OwnerGear: a trip that has changed since its page loaded', () => {
  const GONE = 'This trip was deleted.'
  const HELD_BODY =
    'It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back.'
  const UNKNOWN_BODY = 'It will show on the site at once, even if it is still live.'
  const gear = () => screen.getByRole('button', { name: /^Owner mode/ })
  const republish = () => screen.getByRole('button', { name: 'Re-publish' })
  const question = () => screen.queryByRole('alertdialog', { name: 'Publish Lisbon now?' })
  const body = () => question()!.querySelector('p')!.textContent
  const cancel = () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
  /** What the owner's requests changed, in order. */
  const sent = () => fetchMock.mock.calls.map(([url, init]) => `${init.method} ${url.replace(API, '')}`)
  const PUBLISH = `POST /v1/trips/${TRIP}/publish`
  const panel = () => document.querySelector('.owner-panel')!
  const home = () => screen.getByRole('link', { name: 'Go to the homepage' })

  /** Opens the gear of a public trip's page, which shows what the gear has to say while the panel is closed. */
  async function openGearOf({ ended = true, open = true } = {}) {
    const onTripDeleted = vi.fn()
    const onToken = vi.fn()
    let page = ''
    const gearWith = (token: string | null) => (
      <OwnerGear
        token={token}
        onToken={onToken}
        tripId={TRIP}
        tripName="Lisbon"
        ended={ended}
        apiBase={API}
        onTripDeleted={onTripDeleted}
        onTripStatus={(status) => (page = status)}
      />
    )
    const { rerender } = render(gearWith('owner-secret'))
    if (open) await press(gear())
    return { onTripDeleted, page: () => page, signOut: () => rerender(gearWith(null)) }
  }
  /** Holds the API's next answer about the trip. */
  function lookupLater() {
    let answer!: (res: Response) => void
    tripLookup.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)))
    return (res: Response) => act(async () => answer(res))
  }
  const gone = () => new Response('{"error":"this trip was deleted"}', { status: 410 })
  const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

  it('asks the API about the trip as the panel opens and before each publish, and publishes a trip that friends see', async () => {
    await openGearOf()
    expect(tripLookup).toHaveBeenCalledTimes(1)
    const [url, init] = tripLookup.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}`)
    expect(init.cache).toBe('no-store')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer owner-secret')

    await press(republish())
    await press(republish())
    expect(tripLookup).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(sent()).toEqual([PUBLISH, PUBLISH])

    await press(gear())
    await press(gear())
    expect(tripLookup).toHaveBeenCalledTimes(4)
  })

  it.each<[string, Partial<OwnerTrip>, string]>([
    ['hidden while it is live', { withheld: 'hidden', status: 'live', endedAt: null }, 'It will show on the site while it is live.'],
    ['hidden after it ended', { withheld: 'hidden' }, 'It will show on the site.'],
    ['held', { withheld: 'held', status: 'live', endedAt: null }, HELD_BODY],
  ])('asks before it publishes a trip that is now %s, though friends saw it when the panel opened', async (_case, now, text) => {
    await openGearOf()
    tripLookup.mockImplementation(async () => lookedUp(now))
    await press(republish())
    expect(body()).toBe(text)
    expect(document.activeElement).toBe(within(question()!).getByRole('button', { name: 'Cancel' }))
    cancel()
    expect(document.activeElement).toBe(republish())
    expect(sent()).toEqual([])

    await press(republish())
    waitToConfirm()
    await press(within(question()!).getByRole('button', { name: 'Publish now' }))
    expect(sent()).toEqual([PUBLISH])
  })

  it.each<[string, () => Promise<Response>]>([
    ['cannot be reached', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['refuses the token', async () => new Response('{"error":"missing or invalid bearer token"}', { status: 401 })],
    ['does not know the trip', async () => new Response(`{"error":"no trip ${TRIP}"}`, { status: 404 })],
    ['fails', async () => new Response('<html>bad gateway</html>', { status: 502 })],
    ['answers without a trip', async () => new Response('{}', { status: 200 })],
    ['withholds the trip for a reason that the site does not know', async () => tripWith({ withheld: 'embargoed' })],
    ['does not say whether friends see the trip', async () => tripWith({ withheld: undefined })],
  ])('asks when the API %s, whatever it said before', async (_case, answer) => {
    await openGearOf()
    tripLookup.mockImplementation(answer)
    await press(republish())
    expect(body()).toBe(UNKNOWN_BODY)
    expect(sent()).toEqual([])
    // The actions stay: the page's own word on whether the trip has ended counts again.
    expect(screen.getByText('Delete trip…')).toBeTruthy()
  })

  it('waits five seconds for a slow API, then asks, and the question takes the answer that comes later', async () => {
    await openGearOf()
    const answer = lookupLater()
    await press(republish())
    await wait(4_999)
    expect(question()).toBeNull()
    await wait(1)
    expect(body()).toBe(UNKNOWN_BODY)
    await answer(lookedUp({ withheld: 'held', status: 'live', endedAt: null }))
    expect(body()).toBe(HELD_BODY)
    expect(sent()).toEqual([])
  })

  it('says that it checks, and takes no other press meanwhile', async () => {
    await openGearOf()
    const answer = lookupLater()
    const button = republish()
    await press(button)
    expect([...panel().querySelectorAll('.owner-trip-admin button')].map((b) => b.textContent)).toEqual([
      'Checking…',
      'Unpublish',
      'Delete trip…',
    ])
    expect(document.activeElement).toBe(button)
    for (const other of [button, unpublishButton(), screen.getByRole('button', { name: 'Delete trip…' })]) {
      expect(other.getAttribute('aria-disabled')).toBe('true')
      await press(other)
    }
    expect(tripLookup).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await answer(lookedUp())
    expect(sent()).toEqual([PUBLISH])
  })

  it('goes on with the publish of a trip that friends see after the panel has closed', async () => {
    const { page } = await openGearOf()
    const answer = lookupLater()
    await press(republish())
    await press(gear())
    expect(page()).toBe('Checking whether friends see the trip…')
    await answer(lookedUp())
    expect(sent()).toEqual([PUBLISH])
    expect(page()).toBe('Publishing… the page refreshes shortly.')
  })

  const UNASKED = 'Not published yet. Friends may not see this trip now, so Re-publish in the gear menu asks first. Press it again.'
  it('opens no question once the panel has closed, and says that nothing was published', async () => {
    const { page } = await openGearOf()
    const answer = lookupLater()
    await press(republish())
    await press(gear())
    act(() => gear().blur())
    await answer(lookedUp({ withheld: 'hidden' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await wait(60_000)
    expect(page()).toBe(UNASKED)

    await press(gear())
    tripLookup.mockImplementation(async () => lookedUp({ withheld: 'hidden' }))
    await press(republish())
    expect(question()).not.toBeNull()
    expect(sent()).toEqual([])
  })

  it('opens no question over the token that the owner is typing', async () => {
    await openGearOf()
    const answer = lookupLater()
    await press(republish())
    const field = screen.getByLabelText('Owner token')
    act(() => field.focus())
    await answer(lookedUp({ withheld: 'hidden' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(field)
    expect(within(panel() as HTMLElement).getByRole('status').textContent).toBe(UNASKED)
    expect(sent()).toEqual([])
  })

  it('opens the question when a tap on the page has taken the focus from the button', async () => {
    await openGearOf()
    const answer = lookupLater()
    await press(republish())
    act(() => (document.activeElement as HTMLElement).blur())
    await answer(lookedUp({ withheld: 'hidden' }))
    expect(question()).not.toBeNull()
  })

  it('publishes nothing once the owner has signed out', async () => {
    const { signOut } = await openGearOf()
    const answer = lookupLater()
    await press(republish())
    signOut()
    await answer(lookedUp())
    expect(sent()).toEqual([])
  })

  it('offers Delete trip… once the API says that the trip has ended, and not before', async () => {
    tripLookup.mockImplementation(async () => lookedUp({ status: 'live', endedAt: null }))
    await openGearOf({ ended: false })
    expect(screen.queryByRole('button', { name: 'Delete trip…' })).toBeNull()
    expect(screen.getByText('To delete this trip, end it on the phone first.')).toBeTruthy()

    tripLookup.mockImplementation(async () => lookedUp())
    await press(gear())
    await press(gear())
    expect(screen.getByRole('button', { name: 'Delete trip…' })).toBeTruthy()
  })

  it('goes by the newest request, in whatever order the answers come', async () => {
    const answerOlder = lookupLater()
    await openGearOf()
    tripLookup.mockImplementation(async () => lookedUp({ withheld: 'held', status: 'live', endedAt: null }))
    await press(republish())
    expect(body()).toBe(HELD_BODY)
    await answerOlder(lookedUp())
    expect(body()).toBe(HELD_BODY)
    expect(sent()).toEqual([])
  })

  it('counts Enter held down on Re-publish as one press', async () => {
    await openGearOf()
    /** The browser clicks the button at each key down that the page lets through. */
    const enter = async (repeat: boolean) => {
      if (fireEvent.keyDown(republish(), { key: 'Enter', repeat })) await press(republish())
    }
    await enter(false)
    await enter(true)
    await enter(true)
    expect(sent()).toEqual([PUBLISH])
  })

  describe('deleted elsewhere', () => {
    const saysGone = () => {
      expect(panel().querySelector('.owner-trip-admin')!.textContent).toBe(`${GONE} Go to the homepage`)
      expect(screen.queryByRole('button', { name: /^(Re-publish|Unpublish|Delete trip…|Checking…)$/ })).toBeNull()
    }

    it('says so as the panel opens, offers nothing, and leaves the focus', async () => {
      tripLookup.mockImplementation(async () => gone())
      const { onTripDeleted } = await openGearOf()
      saysGone()
      expect(onTripDeleted).toHaveBeenCalledTimes(1)
      expect(document.activeElement).toBe(gear())

      // It is final, so the gear asks no more.
      await press(gear())
      await press(gear())
      saysGone()
      expect(tripLookup).toHaveBeenCalledTimes(1)
    })

    it('says so at a press on Re-publish, publishes nothing, and gives the focus to the link', async () => {
      const { onTripDeleted } = await openGearOf()
      tripLookup.mockImplementation(async () => gone())
      await press(republish())
      saysGone()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(document.activeElement).toBe(home())
      expect(onTripDeleted).toHaveBeenCalledTimes(1)
      expect(sent()).toEqual([])
    })

    it('says so once the question is closed whose publish the API refuses for it', async () => {
      const { onTripDeleted } = await openGearOf()
      tripLookup.mockImplementation(async () => lookedUp({ withheld: 'hidden' }))
      await press(republish())
      fetchMock.mockImplementation(async () => gone())
      waitToConfirm()
      await press(within(question()!).getByRole('button', { name: 'Publish now' }))
      expect(within(question()!).getByRole('alert').textContent).toBe('Publish failed: this trip was deleted')
      expect(onTripDeleted).toHaveBeenCalledTimes(1)
      await wait(1_000)
      cancel()
      saysGone()
      expect(document.activeElement).toBe(home())
    })

    it('says so when the API refuses the publish of a trip that it had listed as public', async () => {
      const { onTripDeleted } = await openGearOf()
      fetchMock.mockImplementation(async () => gone())
      await press(republish())
      saysGone()
      expect(document.activeElement).toBe(home())
      expect(onTripDeleted).toHaveBeenCalledTimes(1)
    })

    it('leaves an open question until it is closed', async () => {
      const answer = lookupLater()
      await openGearOf()
      await press(unpublishButton())
      await answer(gone())
      expect(dialog()).toBeTruthy()
      cancel()
      saysGone()
      expect(document.activeElement).toBe(home())
    })

    it('says so on the page while the panel is closed', async () => {
      const answer = lookupLater()
      const { page, onTripDeleted } = await openGearOf()
      await press(gear())
      await answer(gone())
      expect(page()).toBe(GONE)
      expect(onTripDeleted).toHaveBeenCalledTimes(1)
      await press(gear())
      expect(page()).toBe('')
      saysGone()
    })
  })
})

describe('TripAdminActions: a check before Re-publish', () => {
  it.each<[PublishCheck, string[], number]>([
    ['publish', [`${API}/v1/trips/${TRIP}/publish`], 0],
    ['ask', [], 1],
    ['gone', [], 0],
  ])('goes by the answer "%s"', async (answer, urls, questions) => {
    render(
      <TripAdminActions
        tripId={TRIP}
        apiBase={API}
        token="owner-secret"
        confirmPublish={async () => answer}
        publishBody="It will show on the site."
      />,
    )
    await press(screen.getByRole('button', { name: 'Re-publish' }))
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(urls)
    expect(screen.queryAllByRole('alertdialog')).toHaveLength(questions)
    expect(screen.getByText('Re-publish')).toBeTruthy()
  })
})

describe('TripAdminActions: a question closed while its request runs', () => {
  const NAME = 'Lisbon'
  const FAILED = new Response('<html>bad gateway</html>', { status: 502 })
  const buttons = () => within(screen.getByTestId('trip-actions')).getAllByRole('button') as HTMLButtonElement[]
  const labels = () => buttons().map((b) => b.textContent)
  /** The question of each button, its confirm button, and what the buttons read while its request runs. */
  const QUESTIONS = {
    'Re-publish': { title: `Publish ${NAME} now?`, confirm: 'Publish now', running: ['Publishing…', 'Unpublish', 'Delete trip…'] },
    Unpublish: { title: 'Unpublish this trip?', confirm: 'Unpublish', running: ['Re-publish', 'Hiding…', 'Delete trip…'] },
    'Delete trip…': { title: `Delete ${NAME}?`, confirm: 'Delete trip', running: ['Re-publish', 'Unpublish', 'Deleting…'] },
  }
  type Name = keyof typeof QUESTIONS

  function renderActions() {
    const onAsking = vi.fn<(asking: boolean) => void>()
    render(
      <div data-testid="trip-actions">
        <TripAdminActions
          tripId={TRIP}
          tripName={NAME}
          apiBase={API}
          token="owner-secret"
          ended
          confirmPublish
          publishBody=""
          onAsking={onAsking}
        />
      </div>,
    )
    return { onAsking }
  }

  /** Answers a button's question with yes. `answer` is what the API says, now or later. */
  async function confirm(name: Name, answer: Promise<Response>) {
    fetchMock.mockImplementationOnce(() => answer)
    fireEvent.click(screen.getByRole('button', { name }))
    waitToConfirm()
    const { title, confirm: label } = QUESTIONS[name]
    const question = screen.getByRole('alertdialog', { name: title })
    await press(within(question).getByRole('button', { name: label }))
  }

  /** Confirms, and closes the question before the API has answered. */
  async function leave(name: Name) {
    let answer!: (res: Response) => void
    await confirm(name, new Promise<Response>((resolve) => (answer = resolve)))
    await press(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    return (res: Response) => act(async () => answer(res))
  }

  it.each(Object.keys(QUESTIONS) as Name[])('%s goes on: its button says so, and none takes a press', async (name) => {
    const { onAsking } = renderActions()
    const answer = await leave(name)
    expect(labels()).toEqual(QUESTIONS[name].running)
    expect(document.activeElement?.textContent).toBe(QUESTIONS[name].running.find((label) => label.endsWith('ing…')))
    for (const button of buttons()) {
      expect(button.getAttribute('aria-disabled')).toBe('true')
      await press(button)
    }
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // A page that waits for the question to close waits for its request too.
    expect(onAsking.mock.calls).toEqual([[true]])

    await answer(FAILED.clone())
    expect(labels()).toEqual(['Re-publish', 'Unpublish', 'Delete trip…'])
    for (const button of buttons()) expect(button.hasAttribute('aria-disabled')).toBe(false)
    expect(onAsking.mock.calls).toEqual([[true], [false]])
  })

  it.each([
    ['Re-publish', 'Publish failed: HTTP 502'],
    ['Unpublish', 'Unpublish failed: HTTP 502'],
    ['Delete trip…', 'Delete of the trip failed: HTTP 502 from the server. Trying again is safe.'],
  ] as const)('says that %s failed, until the next request', async (name, failure) => {
    renderActions()
    const answer = await leave(name)
    expect(screen.queryByRole('status')).toBeNull()
    await answer(FAILED.clone())
    act(() => void vi.advanceTimersByTime(60_000))
    expect(screen.getByRole('status').textContent).toBe(failure)

    await confirm('Unpublish', new Promise(() => {}))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('says that an Unpublish went through', async () => {
    renderActions()
    const answer = await leave('Unpublish')
    await answer(new Response('{"status":"hidden"}', { status: 202 }))
    expect(screen.getByRole('status').textContent).toBe(UNPUBLISHED)
  })

  it('says that the trip is deleted, and gives the focus of its button to the link', async () => {
    renderActions()
    const answer = await leave('Delete trip…')
    await answer(new Response('{"duplicate":false}', { status: 202 }))
    expect(screen.getByRole('status').textContent).toContain('Deleted.')
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Go to the homepage' }))
  })

  it('leaves the focus where it was when the trip is deleted after the owner has moved on', async () => {
    renderActions()
    const answer = await leave('Delete trip…')
    act(() => (document.activeElement as HTMLElement).blur())
    await answer(new Response('{"duplicate":false}', { status: 202 }))
    expect(screen.getByRole('link', { name: 'Go to the homepage' })).toBeTruthy()
    expect(document.activeElement).toBe(document.body)
  })

  it('sends the same trip_delete again after a lost answer', async () => {
    renderActions()
    let drop!: (reason: unknown) => void
    await confirm('Delete trip…', new Promise<Response>((_resolve, reject) => (drop = reject)))
    await press(screen.getByRole('button', { name: 'Close' }))
    await act(async () => drop(new TypeError('Failed to fetch')))
    expect(screen.getByRole('status').textContent).toBe(
      `Delete of the trip: couldn't reach the API at ${API} — if the request got through, trying again is safe.`,
    )

    await confirm('Delete trip…', Promise.resolve(new Response('{"duplicate":true}', { status: 202 })))
    const ids = fetchMock.mock.calls.map(([, init]) => sentEvent(init).eventId)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(1)
  })
})

describe('OwnerGear: what the page says while the panel is closed', () => {
  const gear = () => screen.getByRole('button', { name: /^Owner mode/ })

  /** The gear on a page that shows what the gear has to say. */
  async function renderGear() {
    let page = ''
    render(
      <OwnerGear
        token="owner-secret"
        onToken={vi.fn()}
        tripId={TRIP}
        tripName="Lisbon"
        ended
        apiBase={API}
        onTripStatus={(status) => (page = status)}
      />,
    )
    await press(gear())
    return { page: () => page }
  }
  function answerLater() {
    let answer!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)))
    return (res: Response) => act(async () => answer(res))
  }
  const confirmUnpublish = async () => {
    fireEvent.click(unpublishButton())
    waitToConfirm()
    await press(within(dialog()).getByRole('button', { name: 'Unpublish' }))
  }
  /** Checks the mark on the gear, and the description beside the name that the button keeps. */
  const expectGear = (mark: string, description: string) => {
    const button = screen.getByRole('button', { name: 'Owner mode (on)', description })
    expect(button.querySelector('.gear-dot')!.className).toBe(mark)
  }

  it('marks the gear while a request runs and after it has failed', async () => {
    await renderGear()
    const answer = answerLater()
    await confirmUnpublish()
    await press(screen.getByRole('button', { name: 'Close' }))
    expectGear('gear-dot', 'Owner mode') // the open panel says it
    await press(gear())
    expectGear('gear-dot is-running', 'Hiding the trip…')

    await answer(new Response('<html>bad gateway</html>', { status: 502 }))
    expectGear('gear-dot is-alert', 'Unpublish failed: HTTP 502')
    act(() => void vi.advanceTimersByTime(60_000))
    expectGear('gear-dot is-alert', 'Unpublish failed: HTTP 502')
    await press(gear())
    expectGear('gear-dot', 'Owner mode')
  })

  it('takes the mark off the gear when the API accepts the request', async () => {
    await renderGear()
    const answer = answerLater()
    await press(screen.getByRole('button', { name: 'Re-publish' }))
    await press(gear())
    expectGear('gear-dot is-running', 'Publishing the trip…')
    await answer(new Response('{"status":"publishing"}', { status: 202 }))
    expectGear('gear-dot', 'Publishing… the page refreshes shortly.')
    act(() => void vi.advanceTimersByTime(8_000))
    expectGear('gear-dot', 'Owner mode')
  })

  it.each<[string, () => Response, string]>([
    [
      'nothing was published, as friends may not see the trip',
      () => lookedUp({ withheld: 'hidden' }),
      'Not published yet. Friends may not see this trip now, so Re-publish in the gear menu asks first. Press it again.',
    ],
    ['the trip was deleted before', () => new Response('{"error":"this trip was deleted"}', { status: 410 }), 'This trip was deleted.'],
  ])('marks the gear when a check finds that %s', async (_case, found, line) => {
    await renderGear()
    let answer!: (res: Response) => void
    tripLookup.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)))
    await press(screen.getByRole('button', { name: 'Re-publish' }))
    await press(gear())
    expectGear('gear-dot is-running', 'Checking whether friends see the trip…')
    await act(async () => answer(found()))
    expectGear('gear-dot is-alert', line)
  })

  it('hands the page the line about a running request, and how it went', async () => {
    const { page } = await renderGear()
    const answer = answerLater()
    await confirmUnpublish()
    await press(screen.getByRole('button', { name: 'Close' }))
    expect(page()).toBe('') // the panel is open, and its button says it
    await press(gear())
    expect(page()).toBe('Hiding the trip…')

    await answer(new Response('<html>bad gateway</html>', { status: 502 }))
    expect(page()).toBe('Unpublish failed: HTTP 502')
    act(() => void vi.advanceTimersByTime(60_000))
    expect(page()).toBe('Unpublish failed: HTTP 502')

    // Open again, the panel says it.
    await press(gear())
    expect(page()).toBe('')
    expect(screen.getByRole('status').textContent).toBe('Unpublish failed: HTTP 502')
  })

  it('hands over the line about a Re-publish that takes one press', async () => {
    const { page } = await renderGear()
    const answer = answerLater()
    await press(screen.getByRole('button', { name: 'Re-publish' }))
    await press(gear())
    expect(page()).toBe('Publishing the trip…')
    await answer(new Response('{"status":"publishing"}', { status: 202 }))
    expect(page()).toBe('Publishing… the page refreshes shortly.')
    act(() => void vi.advanceTimersByTime(8_000))
    expect(page()).toBe('')
  })

  it('says on the page that the trip is deleted, and leaves the focus on the gear', async () => {
    const { page } = await renderGear()
    const answer = answerLater()
    fireEvent.click(screen.getByRole('button', { name: 'Delete trip…' }))
    waitToConfirm()
    await press(screen.getByRole('button', { name: 'Delete trip' }))
    await press(screen.getByRole('button', { name: 'Close' }))
    await press(gear())
    expect(page()).toBe('Deleting the trip…')
    await answer(new Response('{"duplicate":false}', { status: 202 }))
    expect(page()).toBe("Deleted. The trip's page and its homepage entry go within a minute.")
    expect(document.activeElement).toBe(gear())
  })
})

describe('InsertComposer', () => {
  const TRIP_ID = '0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b'
  const card = (id: string, t: string): Ev => ({
    id,
    type: 'photo',
    t,
    text: null,
    coords: [-122.401, 37.784],
    asset: null,
    replyTo: null,
  })
  const BEFORE = card('53fcfa39-1c55-8849-962c-2ccb499c5009', '2026-06-26T16:41:00.000Z')
  const AFTER = card('a3570fa7-5b3c-8c11-9b0e-3f6a2b1c4d5e', '2026-06-26T17:05:00.000Z')
  const MIDPOINT = '2026-06-26T16:53:00.000Z'

  function renderComposer(tzOffsetMin?: number | null) {
    const onAccepted = vi.fn<(change: OwnerChange) => void>()
    const host = { onClose: vi.fn(), onLeave: vi.fn(), onFail: vi.fn<(message: string) => void>() }
    const composerFor = (hidden: boolean) => (
      <InsertComposer
        tripId={TRIP_ID}
        tzOffsetMin={tzOffsetMin}
        before={BEFORE}
        after={AFTER}
        events={[BEFORE, AFTER]}
        apiBase={API}
        token="owner-secret"
        onAccepted={onAccepted}
        hidden={hidden}
        {...host}
      />
    )
    const { rerender } = render(composerFor(false))
    return { ...host, onAccepted, hide: (hidden: boolean) => rerender(composerFor(hidden)) }
  }

  const composer = () => screen.getByRole('dialog', { name: 'Insert a backdated note' })
  const noteField = () => screen.getByRole('textbox', { name: 'Backdated note' }) as HTMLTextAreaElement
  const insertButton = () => within(composer()).getByRole('button', { name: /^Insert/ }) as HTMLButtonElement
  const sentEnvelope = async (call = 0) =>
    sentEvent<{ eventId: string } & Record<string, unknown>>(fetchMock.mock.calls[call]?.[1])

  it('opens on the dialog shell, on the note field', () => {
    renderComposer()
    expect(composer().getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(noteField())
    expect(composer().textContent).toContain('this note will be timestamped')
    expect(insertButton().disabled).toBe(true)
  })

  it('sends the trimmed note at the midpoint and reports it as an insert', async () => {
    const { onAccepted, onClose } = renderComposer()
    fireEvent.change(noteField(), { target: { value: '  The missing quarter hour  ' } })
    await act(async () => fireEvent.click(insertButton()))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${API}/v1/produce`)
    const envelope = await sentEnvelope()
    expect(envelope).toMatchObject({
      type: 'note',
      tripId: TRIP_ID,
      createdAt: MIDPOINT,
      text: 'The missing quarter hour',
    })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledWith({
      kind: 'insert',
      event: {
        id: envelope.eventId,
        type: 'note',
        t: MIDPOINT,
        text: 'The missing quarter hour',
        coords: null,
        asset: null,
        replyTo: null,
      },
      acceptedAt: expect.any(Number),
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("stamps the note with the trip's UTC offset, or none on a page without one", async () => {
    renderComposer(-420)
    fireEvent.change(noteField(), { target: { value: 'The missing quarter hour' } })
    await act(async () => fireEvent.click(insertButton()))
    expect((await sentEnvelope()).tzOffsetMin).toBe(-420)
    cleanup()

    renderComposer()
    fireEvent.change(noteField(), { target: { value: 'The missing quarter hour' } })
    await act(async () => fireEvent.click(insertButton()))
    expect((await sentEnvelope(1)).tzOffsetMin).toBeNull()
  })

  it('shows a failure, keeps the note, and a retry sends the same eventId', async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('fetch failed')
    })
    const { onAccepted } = renderComposer()
    fireEvent.change(noteField(), { target: { value: 'The missing quarter hour' } })
    await act(async () => fireEvent.click(insertButton()))

    expect(screen.getByRole('alert').textContent).toBe(
      `Insert: couldn't reach the API at ${API} — if the request got through, trying again is safe.`,
    )
    expect(noteField().value).toBe('The missing quarter hour')
    expect(onAccepted).not.toHaveBeenCalled()

    await act(async () => fireEvent.click(insertButton()))
    expect((await sentEnvelope(1)).eventId).toBe((await sentEnvelope(0)).eventId)
    expect(onAccepted).toHaveBeenCalledTimes(1)
  })

  it('inserts on Cmd+Enter or Ctrl+Enter, and Enter alone adds a line', async () => {
    renderComposer()
    fireEvent.change(noteField(), { target: { value: 'The missing quarter hour' } })
    fireEvent.keyDown(noteField(), { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => fireEvent.keyDown(noteField(), { key: 'Enter', ctrlKey: true }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('Cancel closes without sending', () => {
    const { onClose } = renderComposer()
    fireEvent.click(within(composer()).getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('leaves the screen at Close while the insert runs, and comes back with the note after a failure', async () => {
    let refuse!: () => void
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve) => (refuse = () => resolve(new Response('{"error":"nope"}', { status: 400 })))),
    )
    const { hide, onClose, onLeave, onFail } = renderComposer()
    fireEvent.change(noteField(), { target: { value: 'The missing quarter hour' } })
    fireEvent.click(insertButton())
    fireEvent.click(within(composer()).getByRole('button', { name: 'Close' }))
    expect(onLeave).toHaveBeenCalledTimes(1)
    hide(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => refuse())
    expect(onFail).toHaveBeenCalledWith('Insert failed: nope')
    expect(onClose).not.toHaveBeenCalled()

    hide(false)
    expect(noteField().value).toBe('The missing quarter hour')
    expect(within(composer()).getByRole('alert').textContent).toBe('Insert failed: nope')
  })
})
