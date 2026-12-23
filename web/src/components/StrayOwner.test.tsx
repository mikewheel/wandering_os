import { useState } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOwnerDialogs } from '../hooks/useOwnerDialogs'
import type { AtlasStrayEntry } from '../lib/atlas'
import { formatDayTime } from '../lib/format'
import type { OwnerChange } from '../lib/ownerChanges'
import { eventName } from '../lib/ownerRules'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import { StrayDialogs, strayDialogKey, StrayOwnerActions, type StrayAction } from './StrayOwner'

const API = 'https://api.example.com'
const TOKEN = 'owner-secret'
const EVENT_URL = `${API}/v1/events/n1`
const PRODUCE_URL = `${API}/v1/produce`

/** A note longer than the atlas keeps: the atlas shows its first 200 characters. */
const FULL_TEXT = `${'Ferry to Oakland, then the long walk up Broadway. '.repeat(5)}The end of the note.`
const EXCERPT = FULL_TEXT.slice(0, 200)

const NOTE: AtlasStrayEntry = {
  eventId: 'n1',
  type: 'note',
  t: '2026-06-14T18:22:00.000Z',
  coords: [-122.27, 37.8],
  text: EXCERPT,
  asset: null,
  thumb: null,
  replyTo: null,
  media: null,
}
const REPLY: AtlasStrayEntry = { ...NOTE, eventId: 'b1', type: 'bot_reply', text: 'Noted.' }

type FetchArgs = [url: string, init: RequestInit]
/** `GET /v1/events/<id>`. */
const eventLookup = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** `POST /v1/produce`. */
const produce = vi.fn<(...args: FetchArgs) => Promise<Response>>()

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const ANSWER = { eventId: 'n1', tripId: null, type: 'note', text: FULL_TEXT, edited: false, deleted: false }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  eventLookup.mockReset()
  eventLookup.mockImplementation(async () => json(200, ANSWER))
  produce.mockReset()
  produce.mockImplementation(async () => json(202, { duplicate: false }))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url === PRODUCE_URL ? produce(url, init) : eventLookup(url, init),
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface StrayPageProps {
  strays: AtlasStrayEntry[]
  onAccepted: (stray: AtlasStrayEntry, change: OwnerChange, onScreen: boolean) => void
  onDone: (show: boolean) => void
}

/** A page with each stray's buttons, the dialogs they open, and a text field. It says an accepted edit is pending. */
function StrayPage({ strays, onAccepted, onDone }: StrayPageProps) {
  const dialogs = useOwnerDialogs<StrayAction>(strayDialogKey)
  const [edited, setEdited] = useState<string | null>(null)
  const request = { apiBase: API, token: TOKEN }
  return (
    <>
      <input aria-label="Owner token" />
      <ul>
        {strays.map((stray) => (
          <li key={stray.eventId} aria-label={stray.eventId}>
            <span id={`name-${stray.eventId}`}>{stray.text}</span>
            <StrayOwnerActions
              stray={stray}
              dialogs={dialogs}
              {...request}
              editPending={edited === stray.eventId}
              describedBy={`name-${stray.eventId}`}
            />
          </li>
        ))}
      </ul>
      <output>{dialogs.linesOf(() => true)}</output>
      <StrayDialogs
        dialogs={dialogs}
        strays={strays}
        {...request}
        onAccepted={(stray, change, onScreen) => {
          if (change.kind === 'text') setEdited(stray.eventId)
          onAccepted(stray, change, onScreen)
        }}
        onDone={onDone}
      />
    </>
  )
}

function renderStrays(...strays: AtlasStrayEntry[]) {
  const onAccepted = vi.fn<StrayPageProps['onAccepted']>()
  const onDone = vi.fn()
  const pageWith = (listed: AtlasStrayEntry[]) => <StrayPage strays={listed} onAccepted={onAccepted} onDone={onDone} />
  const { rerender } = render(pageWith(strays))
  return { onAccepted, onDone, list: (...listed: AtlasStrayEntry[]) => rerender(pageWith(listed)) }
}

const renderActions = (stray: AtlasStrayEntry = NOTE) => renderStrays(stray)

/** The envelope of the `call`th request to /v1/produce. */
const sent = (call = 0) => sentEvent<Record<string, unknown> & { eventId: string }>(produce.mock.calls[call]![1])

/** An answer the test sends by hand, standing in for a request in flight. */
function answerLater(mock: typeof eventLookup) {
  let respond!: (res: Response) => void
  mock.mockImplementationOnce(() => new Promise<Response>((resolve) => (respond = resolve)))
  return (res: Response) => act(async () => respond(res))
}

const editButton = () => screen.getByRole('button', { name: /^(Edit note|Loading…)$/ })
/** What the stray's own line says. */
const status = () => within(screen.getByRole('list')).getByRole('status')
/** What the page says of the requests whose dialogs are off the screen. */
const pageLine = () => document.querySelector('output')!.textContent
const editDialog = () => screen.getByRole('dialog', { name: 'Edit note' })
const noteField = () => within(editDialog()).getByRole('textbox', { name: 'Note' }) as HTMLTextAreaElement

async function openEditor() {
  await act(async () => fireEvent.click(editButton()))
  return editDialog()
}

describe('StrayOwnerActions', () => {
  it('offers Edit and Delete for a stray whose text can be edited, described by the stray', () => {
    renderActions()

    const group = screen.getByRole('group', { name: 'Owner actions' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['Edit note', 'Delete note'])
    for (const button of buttons) expect(button.getAttribute('aria-describedby')).toBe('name-n1')
    expect(status().textContent).toBe('')
  })

  it('offers only Delete for a stray whose text cannot be edited', () => {
    renderActions(REPLY)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Delete reply'])
  })

  it('asks the API for the full text past the browser cache, and says so while it loads', async () => {
    const answer = answerLater(eventLookup)
    renderActions()
    await act(async () => fireEvent.click(editButton()))

    expect(eventLookup).toHaveBeenCalledTimes(1)
    const [url, init] = eventLookup.mock.calls[0]!
    expect(url).toBe(EVENT_URL)
    expect(init.cache).toBe('no-store')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    expect(editButton().textContent).toBe('Loading…')
    expect(editButton().getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(editButton())
    expect(screen.queryByRole('dialog')).toBeNull()

    // a second press while it loads sends nothing more
    await act(async () => fireEvent.click(editButton()))
    expect(eventLookup).toHaveBeenCalledTimes(1)

    await answer(json(200, ANSWER))
    expect(noteField().value).toBe(FULL_TEXT)
    expect(editButton().textContent).toBe('Edit note')
    expect(editButton().hasAttribute('aria-disabled')).toBe(false)
  })

  it.each([
    [json(409, { error: 'not archived yet' }), 'Loading the text failed: not archived yet. Try again in a minute.'],
    [
      json(401, { error: 'missing or invalid bearer token' }),
      'Loading the text failed: missing or invalid bearer token. Check the owner token in the gear menu.',
    ],
    [json(404, { error: 'no event n1' }), 'Loading the text failed: no event n1'],
  ])('opens no editor when the text cannot be loaded, and the row says why', async (res, message) => {
    eventLookup.mockImplementationOnce(async () => res)
    renderActions()
    await act(async () => fireEvent.click(editButton()))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status().textContent).toBe(message)
    expect(editButton().textContent).toBe('Edit note')
    expect(document.activeElement).toBe(editButton())
  })

  it('opens no editor for a stray the API says is deleted', async () => {
    eventLookup.mockImplementationOnce(async () => json(200, { ...ANSWER, text: null, deleted: true }))
    renderActions()
    await act(async () => fireEvent.click(editButton()))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status().textContent).toBe('This capture is already deleted. It leaves the homepage within two minutes.')
  })

  it('clears what the row said when Edit is pressed again', async () => {
    eventLookup.mockImplementationOnce(async () => json(409, { error: 'not archived yet' }))
    renderActions()
    await act(async () => fireEvent.click(editButton()))
    expect(status().textContent).not.toBe('')

    const answer = answerLater(eventLookup)
    await act(async () => fireEvent.click(editButton()))
    expect(status().textContent).toBe('')
    await answer(json(200, ANSWER))
    expect(editDialog()).toBeTruthy()
  })

  describe('when the text arrives after the owner has moved on', () => {
    const OTHER: AtlasStrayEntry = { ...NOTE, eventId: 'n2', text: 'Second note.' }
    const buttonsOf = (stray: AtlasStrayEntry) => within(screen.getByRole('listitem', { name: stray.eventId }))
    const press = (stray: AtlasStrayEntry, name: string) =>
      act(async () => fireEvent.click(buttonsOf(stray).getByRole('button', { name })))

    const renderTwo = () => renderStrays(NOTE, OTHER)

    it('leaves the question before a delete alone', async () => {
      const answer = answerLater(eventLookup)
      renderTwo()
      await press(NOTE, 'Edit note')
      await press(NOTE, 'Delete note')
      await answer(json(200, ANSWER))

      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('alertdialog').contains(document.activeElement)).toBe(true)
      expect(buttonsOf(NOTE).getByRole('button', { name: 'Edit note' }).hasAttribute('aria-disabled')).toBe(false)
    })

    it("leaves another stray's editor alone, with the words being typed in it", async () => {
      const answer = answerLater(eventLookup)
      renderTwo()
      await press(NOTE, 'Edit note')
      eventLookup.mockImplementationOnce(async () => json(200, { ...ANSWER, eventId: 'n2', text: 'Second note.' }))
      await press(OTHER, 'Edit note')
      fireEvent.change(noteField(), { target: { value: 'Second note, and what I am typing' } })
      await answer(json(200, ANSWER))

      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      expect(noteField().value).toBe('Second note, and what I am typing')
      expect(document.activeElement).toBe(noteField())
    })

    it('opens only the stray whose Edit was pressed last', async () => {
      const first = answerLater(eventLookup)
      renderTwo()
      await press(NOTE, 'Edit note')
      const second = answerLater(eventLookup)
      await press(OTHER, 'Edit note')
      await first(json(200, ANSWER))
      expect(screen.queryByRole('dialog')).toBeNull()

      await second(json(200, { ...ANSWER, eventId: 'n2', text: 'Second note.' }))
      expect(noteField().value).toBe('Second note.')
    })

    it('leaves focus in a field the owner is typing in', async () => {
      const answer = answerLater(eventLookup)
      renderTwo()
      await press(NOTE, 'Edit note')
      const field = screen.getByRole('textbox', { name: 'Owner token' })
      field.focus()
      await answer(json(200, ANSWER))

      expect(screen.queryByRole('dialog')).toBeNull()
      expect(document.activeElement).toBe(field)
    })

    it.each([
      ['Delete has focus, a Tab away', () => buttonsOf(NOTE).getByRole('button', { name: 'Delete note' }).focus()],
      ['a tap on the page has taken focus from the button', () => (document.activeElement as HTMLElement).blur()],
    ])('still opens while %s', async (_case, move) => {
      const answer = answerLater(eventLookup)
      renderTwo()
      await press(NOTE, 'Edit note')
      act(move)
      await answer(json(200, ANSWER))
      expect(noteField().value).toBe(FULL_TEXT)
    })
  })

  it('saves the new text as an event_edit of the stray, and the row says so', async () => {
    const { onAccepted } = renderActions()
    await openEditor()
    const save = within(editDialog()).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(noteField(), { target: { value: '  Ferry to Oakland, then home.  ' } })
    await act(async () => fireEvent.click(save))

    expect(produce).toHaveBeenCalledTimes(1)
    expect(sent()).toMatchObject({
      type: 'event_edit',
      tripId: null,
      text: 'Ferry to Oakland, then home.',
      meta: { targetEventId: 'n1' },
    })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledWith(
      NOTE,
      {
        kind: 'text',
        eventId: 'n1',
        text: 'Ferry to Oakland, then home.',
        from: EXCERPT,
        acceptedAt: expect.any(Number),
      },
      true,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status().textContent).toBe('Saved. The public homepage shows it within two minutes.')
    expect(document.activeElement).toBe(editButton())
  })

  it('sends the edit with no trip, as the delete, whatever trip the answer names', async () => {
    // The API files a revision under the trip its ledger has for the event.
    eventLookup.mockImplementationOnce(async () => json(200, { ...ANSWER, tripId: 'test-trip' }))
    renderActions()
    await openEditor()
    fireEvent.change(noteField(), { target: { value: 'Ferry to Oakland.' } })
    await act(async () => fireEvent.click(within(editDialog()).getByRole('button', { name: 'Save' })))

    expect(sent()).toMatchObject({ type: 'event_edit', tripId: null })
  })

  it('keeps the editor open on a failure, and a retry of the same text sends the same eventId', async () => {
    produce.mockImplementationOnce(async () => json(503, { error: 'try later' }))
    const { onAccepted } = renderActions()
    await openEditor()
    fireEvent.change(noteField(), { target: { value: 'Ferry to Oakland.' } })
    await act(async () => fireEvent.click(within(editDialog()).getByRole('button', { name: 'Save' })))

    expect(within(editDialog()).getByRole('alert').textContent).toBe(
      'Edit failed: HTTP 503 from the server. Trying again is safe.',
    )
    expect(onAccepted).not.toHaveBeenCalled()
    await act(async () => fireEvent.click(within(editDialog()).getByRole('button', { name: 'Save' })))
    expect(produce).toHaveBeenCalledTimes(2)
    expect(sent(1).eventId).toBe(sent(0).eventId)
    expect(onAccepted).toHaveBeenCalledTimes(1)
  })

  it('sends nothing when the editor is cancelled', async () => {
    const { onAccepted } = renderActions()
    await openEditor()
    fireEvent.change(noteField(), { target: { value: 'Ferry to Oakland.' } })
    fireEvent.click(within(editDialog()).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(produce).not.toHaveBeenCalled()
    expect(onAccepted).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(editButton())
  })

  it('asks before Delete, and Cancel sends nothing', () => {
    const { onAccepted } = renderActions()
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))

    const dialog = screen.getByRole('alertdialog', { name: 'Delete this note?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(produce).not.toHaveBeenCalled()
    expect(onAccepted).not.toHaveBeenCalled()
  })

  it('names the stray in the question before Delete, as the list holds others of its type', () => {
    renderActions()
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(screen.getByRole('alertdialog', { name: 'Delete this note?' }).textContent).toContain(
      `“Ferry to Oakland, then the long walk up Broadway. Ferry to…” · ${formatDayTime(NOTE.t)}`,
    )
  })

  it('names a stray without text by its type', () => {
    renderActions({ ...NOTE, type: 'photo', text: null })
    fireEvent.click(screen.getByRole('button', { name: 'Delete photo' }))
    expect(screen.getByRole('alertdialog', { name: 'Delete this photo?' }).textContent).toContain(
      `Photo · ${formatDayTime(NOTE.t)}`,
    )
  })

  it('sends an event_delete of the stray once the owner confirms', async () => {
    const { onAccepted } = renderActions()
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this note?' })
    waitToConfirm()
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' })))

    expect(sent()).toMatchObject({ type: 'event_delete', tripId: null, text: null, meta: { targetEventId: 'n1' } })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledWith(NOTE, expect.objectContaining({ kind: 'delete', eventId: 'n1' }), true)
    expect(eventLookup).not.toHaveBeenCalled()
  })

  it("says that the bot's reply goes too, for a question whose reply is listed", () => {
    renderStrays(NOTE, { ...REPLY, replyTo: NOTE.eventId })
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(screen.getByRole('alertdialog').textContent).toContain("The bot's reply to it is deleted too.")
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete reply' }))
    expect(screen.getByRole('alertdialog').textContent).not.toContain('deleted too')
  })

  describe('closed while the request runs', () => {
    const SHORT = 'Ferry to Oakland.'
    /** What the stray's buttons have next to them. */
    const note = () => screen.getByRole('listitem', { name: NOTE.eventId }).querySelector('.atlas-stray-owner')!.lastChild!.textContent
    /** Saves a new text for the note, and closes the editor before the answer, which the function returned gives. */
    async function saveAndLeave(text = SHORT) {
      await openEditor()
      fireEvent.change(noteField(), { target: { value: text } })
      const answer = answerLater(produce)
      await act(async () => fireEvent.click(within(editDialog()).getByRole('button', { name: 'Save' })))
      fireEvent.click(within(editDialog()).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      return answer
    }

    it('saves the text, which the page hears of', async () => {
      const { onAccepted } = renderActions()
      const answer = await saveAndLeave()
      expect(pageLine()).toBe(`Saving ${eventName(NOTE)}…`)
      expect(note()).toBe('Saving…')
      expect(document.activeElement).toBe(editButton())
      await answer(json(202, { duplicate: false }))
      expect(pageLine()).toBe('')
      expect(note()).toBe('Saved. The public homepage shows it within two minutes.')
      expect(onAccepted).toHaveBeenCalledWith(NOTE, expect.objectContaining({ kind: 'text', text: SHORT }), false)
    })

    it('shows the same editor at the next press of Edit, which asks the API for nothing', async () => {
      const { onAccepted } = renderActions()
      const answer = await saveAndLeave()
      await act(async () => fireEvent.click(editButton()))
      expect(noteField().value).toBe(SHORT)
      expect(within(editDialog()).getByRole('button', { name: 'Saving…' })).toBeTruthy()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await answer(json(503, {}))
      expect(pageLine()).toBe(`Edit of ${eventName(NOTE)} failed: HTTP 503 from the server. Trying again is safe.`)
      expect(note()).toBe('Edit failed: HTTP 503 from the server. Trying again is safe.')

      await act(async () => fireEvent.click(editButton()))
      expect(eventLookup).toHaveBeenCalledTimes(1)
      expect(noteField().value).toBe(SHORT)
      expect(within(editDialog()).getByRole('alert').textContent).toBe(
        'Edit failed: HTTP 503 from the server. Trying again is safe.',
      )
      await act(async () => fireEvent.click(within(editDialog()).getByRole('button', { name: 'Save' })))
      expect(sent(1)).toEqual(sent(0))
      expect(onAccepted).toHaveBeenCalledWith(NOTE, expect.objectContaining({ kind: 'text', text: SHORT }), true)
    })

    const REWRITTEN = `Walked home instead. ${FULL_TEXT}`
    it.each([
      ['the text it sent', SHORT, SHORT],
      ['the start of the long text it sent', REWRITTEN, REWRITTEN.slice(0, 200)],
      ['no text after it sent none', '', null],
    ])('drops the failure of an edit once the homepage shows %s', async (_case, text, shown) => {
      const { list, onDone } = renderActions()
      const answer = await saveAndLeave(text)
      onDone.mockClear()
      await answer(json(503, {}))
      list({ ...NOTE, text: 'Changed on the phone.' })
      expect(pageLine()).toMatch(/^Edit of .+ failed: HTTP 503/)
      list({ ...NOTE, text: shown })
      expect(pageLine()).toBe('')
      expect(note()).toBe('')
      expect(onDone).not.toHaveBeenCalled()
    })

    it.each([
      ['a line past the 200 characters that the homepage has', NOTE, FULL_TEXT, `${FULL_TEXT} And the last boat back.`],
      ['back the text that the homepage has from before an edit on the phone', { ...NOTE, text: SHORT }, 'Changed on the phone.', SHORT],
    ])('keeps the failure of an edit, and its text, when it gives the note %s', async (_case, stray, whole, text) => {
      eventLookup.mockImplementationOnce(async () => json(200, { ...ANSWER, text: whole }))
      renderActions(stray)
      const answer = await saveAndLeave(text)
      await answer(json(503, {}))
      expect(pageLine()).toBe(`Edit of ${eventName(stray)} failed: HTTP 503 from the server. Trying again is safe.`)
      expect(note()).toBe('Edit failed: HTTP 503 from the server. Trying again is safe.')
      await act(async () => fireEvent.click(editButton()))
      expect(noteField().value).toBe(text)
      expect(within(editDialog()).getByRole('alert').textContent).toMatch(/^Edit failed: HTTP 503/)
    })

    it('deletes the stray, or says why not, and the next press sends the same event', async () => {
      const { onAccepted } = renderActions()
      const press = () => fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
      const confirm = async () => {
        waitToConfirm()
        const answer = answerLater(produce)
        await act(async () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' })))
        fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close' }))
        expect(screen.queryByRole('alertdialog')).toBeNull()
        expect(pageLine()).toBe(`Deleting ${eventName(NOTE)}…`)
        expect(note()).toBe('Deleting…')
        return answer
      }
      press()
      let answer = await confirm()
      await answer(json(503, {}))
      expect(pageLine()).toMatch(`Delete of ${eventName(NOTE)} failed: HTTP 503`)
      expect(note()).toMatch(/^Delete failed: HTTP 503/)
      press()
      expect(note()).toBe('')
      expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toMatch(/^Delete failed: HTTP 503/)
      answer = await confirm()
      await answer(json(202, { duplicate: false }))
      expect(sent(1)).toEqual(sent(0))
      expect(onAccepted).toHaveBeenCalledWith(NOTE, expect.objectContaining({ kind: 'delete' }), false)
    })
  })

  it.each([
    ['editor', () => openEditor()],
    ['question', async () => void fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))],
  ])('says in an open %s that the stray has left the page', async (_name, open) => {
    const { list, onDone } = renderActions()
    await open()
    list()
    expect(screen.getByRole('dialog').textContent).toContain('This event is no longer on the page.')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onDone.mock.calls).toEqual([[true]])
    expect(produce).not.toHaveBeenCalled()
  })
})
