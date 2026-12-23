import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerChange } from '../lib/ownerChanges'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import type { Ev } from '../types'
import { InsertComposer, OwnerGear, TripAdminActions, type TripAction } from './OwnerMode'

const API = 'https://api.example.com'
const TRIP = 'sf-jul-2026'
const UNPUBLISHED = 'Unpublished — hidden from the web and MCP. Re-publish brings it back.'

type FetchArgs = [url: string, init: RequestInit]
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** The browser's own confirm box, which the Blog tab's web view answers with Cancel. */
let nativeConfirm: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('{"status":"hidden"}', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Renders the gear signed in on a trip page and opens its panel. */
function openGear(token: string | null = 'owner-secret') {
  const onToken = vi.fn()
  render(<OwnerGear token={token} onToken={onToken} tripId={TRIP} apiBase={API} />)
  fireEvent.click(screen.getByRole('button', { name: /^Owner mode/ }))
  return { onToken }
}

const unpublishButton = () => screen.getByRole('button', { name: 'Unpublish' })
const dialog = () => screen.getByRole('alertdialog', { name: 'Unpublish this trip?' })

describe('OwnerGear: Unpublish', () => {
  it('asks in an in-page dialog and sends nothing until it is confirmed', () => {
    openGear()
    fireEvent.click(unpublishButton())

    expect(dialog().textContent).toContain(
      'Hides the trip from the website and MCP. Re-publish brings it back.',
    )
    expect(within(dialog()).getByRole('button', { name: 'Unpublish' })).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('Cancel sends nothing and returns focus to the Unpublish button', () => {
    openGear()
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
    openGear()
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
    openGear()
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
    openGear()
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

  it('keeps the dialog out of the token form, so nothing in it can submit the form', () => {
    const { onToken } = openGear()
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
    openGear()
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
    openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    fireEvent.click(republish)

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
    openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    await act(async () => fireEvent.click(republish))
    act(() => void vi.advanceTimersByTime(60_000))
    expect(screen.getByRole('status').textContent).toBe('Publish failed: HTTP 502')

    await act(async () => fireEvent.click(republish))
    expect(screen.getByRole('status').textContent).toBe('Publishing… the page refreshes shortly.')
  })

  it('takes away the note about an accepted request after a few seconds', async () => {
    openGear()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Re-publish' })))
    expect(screen.getByRole('status')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(8_000))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('Save stores the trimmed token and closes the panel', () => {
    const { onToken } = openGear(null)
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: '  tok-1  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onToken).toHaveBeenCalledTimes(1)
    expect(onToken).toHaveBeenCalledWith('tok-1')
    expect(screen.queryByLabelText('Owner token')).toBeNull()
  })

  it('Sign out clears the token', () => {
    const { onToken } = openGear()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(onToken).toHaveBeenCalledWith(null)
  })

  it('offers the trip actions only when signed in', () => {
    openGear(null)
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Re-publish' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
})

describe('OwnerGear: keyboard', () => {
  const gear = () => screen.getByRole('button', { name: /^Owner mode/ })

  it('closes the panel on Escape and gives focus back to the gear', () => {
    openGear()
    const field = screen.getByLabelText('Owner token')
    field.focus()
    fireEvent.keyDown(field, { key: 'Escape' })

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })

  it('leaves Escape in the Unpublish dialog to the dialog', () => {
    openGear()
    fireEvent.click(unpublishButton())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByLabelText('Owner token')).toBeTruthy()
    expect(document.activeElement).toBe(unpublishButton())
  })

  it('gives focus back to the gear after Save', () => {
    openGear(null)
    fireEvent.change(screen.getByLabelText('Owner token'), { target: { value: 'tok-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })

  it('gives focus back to the gear after Sign out', () => {
    openGear()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(screen.queryByLabelText('Owner token')).toBeNull()
    expect(document.activeElement).toBe(gear())
  })
})

describe('OwnerGear: hint', () => {
  it('says what the token unlocks on a trip page', () => {
    openGear(null)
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
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))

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
      <TripAdminActions tripId={TRIP} tripName={NAME} apiBase={API} token="owner-secret" ended onDeleted={onDeleted} {...props} />,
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

  it('reaches the delete from the gear on a trip page', () => {
    render(<OwnerGear token="owner-secret" onToken={vi.fn()} tripId={TRIP} tripName={NAME} ended apiBase={API} />)
    fireEvent.click(screen.getByRole('button', { name: /^Owner mode/ }))
    fireEvent.click(deleteButton())
    expect(deleteDialog()).toBeTruthy()
  })

  describe('from the gear, once its panel has closed and opened again', () => {
    const gear = () => screen.getByRole('button', { name: /^Owner mode/ })
    const renderGear = (tripId = TRIP) => (
      <OwnerGear token="owner-secret" onToken={vi.fn()} tripId={tripId} tripName={NAME} ended apiBase={API} />
    )
    const reopen = () => {
      fireEvent.click(gear())
      fireEvent.click(gear())
    }
    const confirmDelete = () => {
      waitToConfirm()
      return act(async () => fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Delete trip' })))
    }

    it('sends the same eventId from a retry after the panel closed', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(accepted(true))
      render(renderGear())
      fireEvent.click(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()
      fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))

      reopen()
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
      fireEvent.click(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()

      reopen()
      expect(screen.getByRole('status').textContent).toBe(`${DELETED} Go to the homepage`)
      expect(screen.queryByRole('button', { name: /^(Re-publish|Unpublish|Delete trip…)$/ })).toBeNull()
      // the link took focus when the delete was accepted, and does not take it again
      expect(document.activeElement).not.toBe(screen.getByRole('link', { name: 'Go to the homepage' }))
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("builds a new trip_delete for another trip, and keeps no other trip's", async () => {
      fetchMock.mockResolvedValue(accepted())
      const { rerender } = render(renderGear())
      fireEvent.click(gear())
      fireEvent.click(deleteButton())
      await confirmDelete()

      rerender(renderGear('test-porto'))
      reopen()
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
    render(
      <TripAdminActions
        tripId={TRIP}
        tripName={NAME}
        apiBase={API}
        token="owner-secret"
        offerUnpublish={false}
        confirmPublish
        onRequest={onRequest}
        {...props}
      />,
    )
    return { onRequest }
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
    const { onRequest } = renderHeld()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' }))
    expect(within(publishDialog()).getByRole('button', { name: 'Publishing…' })).toBeTruthy()

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(onRequest).toHaveBeenCalledTimes(1)
    await expect(onRequest.mock.calls[0]![1]).resolves.toEqual({ status: 'publishing' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows a refused publish in the dialog, which stays open', async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":"this trip was deleted"}', { status: 410 }))
    renderHeld()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    await act(async () => fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' })))
    expect(within(publishDialog()).getByRole('alert').textContent).toBe('Publish failed: this trip was deleted')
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
  const press = (button: HTMLElement) => act(async () => fireEvent.click(button))
  const methods = () => fetchMock.mock.calls.map(([, init]) => init.method)

  /** Opens the gear on the trip's page and hides the trip; the API answers the Unpublish with `answer`. */
  async function unpublishFromGear({ ended, answer }: { ended: boolean; answer?: Response }) {
    render(<OwnerGear token="owner-secret" onToken={vi.fn()} tripId={TRIP} tripName={NAME} ended={ended} apiBase={API} />)
    fireEvent.click(gear())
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

    fireEvent.click(gear())
    fireEvent.click(gear())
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

describe('TripAdminActions: a question closed while its request runs', () => {
  const NAME = 'Lisbon'
  const FAILED = new Response('<html>bad gateway</html>', { status: 502 })
  const buttons = () => within(screen.getByTestId('trip-actions')).getAllByRole('button') as HTMLButtonElement[]
  const labels = () => buttons().map((b) => b.textContent)
  const press = (button: HTMLElement) => act(async () => fireEvent.click(button))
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
  const press = (button: HTMLElement) => act(async () => fireEvent.click(button))

  /** The gear on a page that shows what the gear has to say. */
  function renderGear() {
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
    fireEvent.click(gear())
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

  it('hands the page the line about a running request, and how it went', async () => {
    const { page } = renderGear()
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
    const { page } = renderGear()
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
    const { page } = renderGear()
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
