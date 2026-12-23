import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerChange } from '../lib/ownerChanges'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import type { Ev } from '../types'
import { InsertComposer, OwnerGear, TripAdminActions } from './OwnerMode'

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

  it('disables both trip actions while a Re-publish is in flight', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    openGear()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))

    const publishing = screen.getByRole('button', { name: 'Publishing…' }) as HTMLButtonElement
    expect(publishing.disabled).toBe(true)
    expect((unpublishButton() as HTMLButtonElement).disabled).toBe(true)

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    expect((screen.getByRole('button', { name: 'Re-publish' }) as HTMLButtonElement).disabled).toBe(false)
    expect((unpublishButton() as HTMLButtonElement).disabled).toBe(false)
  })

  it('gives focus back to Re-publish when disabling it dropped focus', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    republish.focus()
    fireEvent.click(republish)
    // Browsers drop focus to <body> from a control that becomes disabled;
    // jsdom does that only for a focused element that leaves the page.
    const stand = document.body.appendChild(document.createElement('button'))
    stand.focus()
    stand.remove()
    expect(document.activeElement).toBe(document.body)

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Re-publish' }))
  })

  it('leaves focus where the owner moved it during the request', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    openGear()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    republish.focus()
    fireEvent.click(republish)
    screen.getByLabelText('Owner token').focus()

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    expect(document.activeElement).toBe(screen.getByLabelText('Owner token'))
  })

  it('shows a failed Re-publish in the status note', async () => {
    fetchMock.mockImplementation(async () => new Response('<html>bad</html>', { status: 502 }))
    openGear()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    })
    expect(screen.getByRole('status').textContent).toBe('Publish failed: HTTP 502')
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

describe('TripAdminActions for a page that reports the publish itself', () => {
  function renderActions(props: Partial<Parameters<typeof TripAdminActions>[0]> = {}) {
    const onPublish = vi.fn<(request: Promise<unknown>) => void>()
    render(
      <TripAdminActions
        tripId={TRIP}
        apiBase={API}
        token="owner-secret"
        offerUnpublish={false}
        onPublish={onPublish}
        {...props}
      />,
    )
    return { onPublish }
  }

  it('offers Re-publish alone', () => {
    renderActions()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-publish'])
  })

  it('hands the page each Re-publish request as it is sent, and shows no note of its own', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    const { onPublish } = renderActions()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))

    expect(screen.getByRole('button', { name: 'Publishing…' })).toBeTruthy()
    expect(onPublish).toHaveBeenCalledTimes(1)
    const request = onPublish.mock.calls[0]![0]

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))
    await expect(request).resolves.toEqual({ status: 'publishing' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: 'Re-publish' })).toBeTruthy()
  })

  it('hands the page a refused request, and shows no note of its own', async () => {
    fetchMock.mockImplementation(async () => new Response(`{"error":"no trip ${TRIP}"}`, { status: 404 }))
    const { onPublish } = renderActions()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    })

    expect(onPublish).toHaveBeenCalledTimes(1)
    await expect(onPublish.mock.calls[0]![0]).rejects.toThrow(`Publish failed: no trip ${TRIP}`)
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
      `Couldn't reach the API at ${API} — if the request got through, trying again is safe.`,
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

  describe('from the gear, whose panel unmounts the actions when it closes', () => {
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
    const onPublish = vi.fn<(request: Promise<unknown>) => void>()
    render(
      <TripAdminActions
        tripId={TRIP}
        tripName={NAME}
        apiBase={API}
        token="owner-secret"
        offerUnpublish={false}
        confirmPublish
        onPublish={onPublish}
        {...props}
      />,
    )
    return { onPublish }
  }
  const publishDialog = () => screen.getByRole('alertdialog', { name: `Publish ${NAME} now?` })

  it('asks first, naming the trip, and Cancel sends nothing', () => {
    const { onPublish } = renderHeld()
    const republish = screen.getByRole('button', { name: 'Re-publish' })
    fireEvent.click(republish)

    expect(publishDialog().textContent).toContain('It will show on the site while it is live.')
    expect(document.activeElement).toBe(within(publishDialog()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onPublish).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(republish)
  })

  it('Publish now sends the publish once and hands the page the request', async () => {
    let respond!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (respond = resolve)))
    const { onPublish } = renderHeld()
    fireEvent.click(screen.getByRole('button', { name: 'Re-publish' }))
    waitToConfirm()
    fireEvent.click(within(publishDialog()).getByRole('button', { name: 'Publish now' }))
    expect(within(publishDialog()).getByRole('button', { name: 'Publishing…' })).toBeTruthy()

    await act(async () => respond(new Response('{"status":"publishing"}', { status: 202 })))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${API}/v1/trips/${TRIP}/publish`)
    expect(init.method).toBe('POST')
    expect(onPublish).toHaveBeenCalledTimes(1)
    await expect(onPublish.mock.calls[0]![0]).resolves.toEqual({ status: 'publishing' })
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
    renderHeld({ onPublish: undefined })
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

  it('asks before it puts a live trip back on the site, also after the panel closed', async () => {
    await unpublishFromGear({ ended: false })
    await press(republish())
    expect(question()!.textContent).toContain('It will show on the site while it is live.')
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

  it('brings back a trip that has ended with one press', async () => {
    await unpublishFromGear({ ended: true })
    await press(republish())
    expect(question()).toBeNull()
    expect(methods()).toEqual(['DELETE', 'POST'])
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
    const onClose = vi.fn()
    render(
      <InsertComposer
        tripId={TRIP_ID}
        tzOffsetMin={tzOffsetMin}
        before={BEFORE}
        after={AFTER}
        apiBase={API}
        token="owner-secret"
        onAccepted={onAccepted}
        onClose={onClose}
      />,
    )
    return { onAccepted, onClose }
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
      `Couldn't reach the API at ${API} — if the request got through, trying again is safe.`,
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
})
