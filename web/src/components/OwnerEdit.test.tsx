import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerChange } from '../lib/ownerChanges'
import type { Ev, TripMeta } from '../types'
import { DeleteEventDialog, EditEventDialog } from './OwnerEdit'

const API = 'https://api.example.com'
const TOKEN = 'owner-secret'

const TRIP: TripMeta = {
  id: '0cd83122-38c8-8e2b-9c87-2b5f7a6cde3b',
  name: 'SF · Jun 2026',
  startedAt: '2026-06-26T16:30:00.000Z',
  endedAt: '2026-06-26T19:09:14.931Z',
  summary: 'One long day on foot.',
  status: 'archived',
  stats: { km: 5.4, days: 1, events: 215 },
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

type FetchArgs = [url: string, init: RequestInit]
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('{"duplicate":false}', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The envelope of the `call`th request. */
async function sent(call = 0): Promise<Record<string, unknown> & { eventId: string; meta: Record<string, unknown> }> {
  const init = fetchMock.mock.calls[call]?.[1]
  const part = (init?.body as FormData).get('event') as Blob
  return JSON.parse(await part.text())
}

/** A response the test sends by hand, standing in for a request in flight. */
function respondLater() {
  let respond!: (res: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (respond = resolve)))
  return (res: Response) => act(async () => respond(res))
}

function renderEdit(event: Ev | undefined = PHOTO) {
  const onAccepted = vi.fn<(change: OwnerChange) => void>()
  const onClose = vi.fn()
  const utils = render(
    <EditEventDialog event={event} trip={TRIP} apiBase={API} token={TOKEN} onAccepted={onAccepted} onClose={onClose} />,
  )
  const rerender = (next: Ev | undefined) =>
    utils.rerender(
      <EditEventDialog event={next} trip={TRIP} apiBase={API} token={TOKEN} onAccepted={onAccepted} onClose={onClose} />,
    )
  return { onAccepted, onClose, rerender }
}

const editDialog = (name = 'Edit caption') => screen.getByRole('dialog', { name })
const field = (name = 'Caption') => screen.getByRole('textbox', { name }) as HTMLTextAreaElement | HTMLInputElement
const save = () => screen.getByRole('button', { name: /^Sav/ }) as HTMLButtonElement
const type = (text: string, name?: string) => fireEvent.change(field(name), { target: { value: text } })

describe('EditEventDialog', () => {
  it('opens on a field holding the text, titled by what the text is', () => {
    renderEdit()
    expect(editDialog().getAttribute('aria-modal')).toBe('true')
    expect(field().tagName).toBe('TEXTAREA')
    expect(field().value).toBe('Badge pickup at Moscone')
    expect(document.activeElement).toBe(field())
    const description = document.getElementById(editDialog().getAttribute('aria-describedby')!)
    expect(description?.textContent).toBe(
      'The page and the AI tools show the new text. The private archive keeps the original.',
    )
  })

  it('keeps Save off until the text changes', () => {
    renderEdit()
    expect(save().disabled).toBe(true)
    type('  Badge pickup at Moscone \n')
    expect(save().disabled).toBe(true)
    type('Corrected caption')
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
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)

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
    expect(onAccepted.mock.calls[0]?.[0]).toEqual({
      kind: 'text',
      eventId: PHOTO.id,
      text: 'Corrected caption',
      acceptedAt: expect.any(Number),
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renames with the trip_start event as the target', async () => {
    const { onAccepted } = renderEdit(START)
    type('San Francisco, one day', 'Trip name')
    await act(async () => fireEvent.click(save()))
    expect(await sent()).toMatchObject({ text: 'San Francisco, one day', meta: { targetEventId: START.id } })
    expect(onAccepted.mock.calls[0]?.[0]).toMatchObject({ kind: 'text', eventId: START.id })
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
    rerender(undefined)
    expect(editDialog().textContent).toContain('This event is no longer on the page.')
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('offers Delete for a type that can be deleted, and none for the trip start', () => {
    renderEdit()
    expect(screen.getByRole('button', { name: 'Delete photo…' })).toBeTruthy()
    render(
      <EditEventDialog event={START} trip={TRIP} apiBase={API} token={TOKEN} onAccepted={vi.fn()} onClose={vi.fn()} />,
    )
    expect(within(screen.getByRole('dialog', { name: 'Rename trip' })).queryByRole('button', { name: /Delete/ })).toBeNull()
  })

  it('opens the delete confirmation over the form, and Escape closes only the confirmation', () => {
    renderEdit()
    fireEvent.click(screen.getByRole('button', { name: 'Delete photo…' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Delete this photo?' })
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }))

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(editDialog()).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete photo…' }))
  })

  it('reports a delete confirmed from the form', async () => {
    const { onAccepted } = renderEdit()
    fireEvent.click(screen.getByRole('button', { name: 'Delete photo…' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Delete this photo?' })
    await act(async () => fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' })))
    expect(await sent()).toMatchObject({ type: 'event_delete', text: null, meta: { targetEventId: PHOTO.id } })
    expect(onAccepted).toHaveBeenCalledWith({ kind: 'delete', eventId: PHOTO.id, acceptedAt: expect.any(Number) })
  })
})

function renderDelete() {
  const onAccepted = vi.fn<(change: OwnerChange) => void>()
  const onClose = vi.fn()
  const dialogFor = (event: Ev | undefined) => (
    <DeleteEventDialog
      event={event}
      tripId={TRIP.id}
      apiBase={API}
      token={TOKEN}
      onAccepted={onAccepted}
      onClose={onClose}
    />
  )
  const utils = render(dialogFor(PHOTO))
  return { onAccepted, onClose, rerender: (event: Ev | undefined) => utils.rerender(dialogFor(event)) }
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

  it('sends one event_delete and reports the change', async () => {
    const respond = respondLater()
    const { onAccepted, onClose } = renderDelete()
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
    rerender(undefined)
    const gone = screen.getByRole('dialog', { name: 'Delete this photo?' })
    expect(gone.textContent).toContain('This event is no longer on the page.')
    expect(within(gone).queryByRole('button', { name: 'Delete' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
