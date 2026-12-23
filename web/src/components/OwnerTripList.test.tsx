import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatDateRange, formatTripDates } from '../lib/format'
import type { OwnerTrip } from '../lib/owner'
import { waitToConfirm } from '../test-confirm'
import { sentEvent } from '../test-produce'
import { OWNER_LIST_POLL_MS, OwnerTripList } from './OwnerTripList'

const API = 'https://api.example.com'
const TOKEN = 'owner-secret'
const ACCEPTED = 'Re-publish accepted. The trip is being published.'

const HELD: OwnerTrip = {
  tripId: 'lisbon-dec-2026',
  name: 'Lisbon',
  startedAt: '2026-12-18T09:00:00.000Z',
  endedAt: null,
  status: 'live',
  withheld: 'held',
  holdReleasedAt: null,
}
const HIDDEN: OwnerTrip = {
  tripId: 'sf-jul-2026',
  name: 'SF · Jul 2026',
  startedAt: '2026-07-01T16:00:00.000Z',
  endedAt: '2026-07-03T02:00:00.000Z',
  status: 'archived',
  withheld: 'hidden',
  holdReleasedAt: null,
}
const PUBLIC: OwnerTrip = {
  tripId: 'oakland-jun-2026',
  name: 'Oakland',
  startedAt: '2026-06-14T17:00:00.000Z',
  endedAt: '2026-06-14T23:00:00.000Z',
  status: 'archived',
  withheld: null,
  holdReleasedAt: null,
}

type FetchArgs = [url: string, init: RequestInit]
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>()
/** What `GET /v1/trips` answers: the trips, or a status and an error. */
let listAnswer: { trips: OwnerTrip[] } | { status: number; error: string } | 'offline'
/** What `POST …/publish` answers. */
let publishAnswer: { status: number; body: object }
/** While set, `GET /v1/trips` answers only once it resolves. */
let listGate: Promise<void> | null
/** While set, what `POST /v1/produce` answers in place of a `202`. */
let deleteAnswer: Promise<Response> | null

beforeEach(() => {
  vi.useFakeTimers()
  listAnswer = { trips: [HELD, PUBLIC, HIDDEN] }
  publishAnswer = { status: 202, body: { status: 'publishing' } }
  listGate = null
  deleteAnswer = null
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (url, init) => {
    if (url === `${API}/v1/produce`) {
      if (deleteAnswer) return deleteAnswer
      return new Response(JSON.stringify({ eventId: 'e-1', duplicate: false, seq: '01KDZ7X6M3QW8E5R2T9Y4V1P0N' }), {
        status: 202,
      })
    }
    if (init.method === 'POST') {
      return new Response(JSON.stringify(publishAnswer.body), { status: publishAnswer.status })
    }
    const answer = listAnswer
    if (listGate) await listGate
    if (answer === 'offline') throw new TypeError('fetch failed')
    if ('trips' in answer) return new Response(JSON.stringify(answer), { status: 200 })
    return new Response(JSON.stringify({ error: answer.error }), { status: answer.status })
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Moves the clock on and lets the requests it sets off settle. */
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

async function renderList(poll = false) {
  const view = render(<OwnerTripList apiBase={API} token={TOKEN} poll={poll} />)
  await advance(0)
  return view
}

const listCalls = () => fetchMock.mock.calls.filter(([, init]) => init.method === 'GET')
const publishCalls = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/publish'))
const produceCalls = () => fetchMock.mock.calls.filter(([url]) => url === `${API}/v1/produce`)
const section = () => screen.getByRole('region', { name: 'Hidden and held trips' })
const rows = () => within(section()).getAllByRole('listitem')
const rowOf = (name: string) => screen.getByRole('link', { name }).closest('li')!
const names = () => rows().map((row) => within(row).getByRole('link').textContent)
const republishButton = (name: string) => within(rowOf(name)).getByRole('button', { name: 'Re-publish' })
/** The section's own status line, outside the rows. */
const sectionStatus = () => within(section()).getAllByRole('status').find((line) => line.closest('li') === null)!

const question = (name: string) => screen.getByRole('alertdialog', { name: `Publish ${name} now?` })

/** Presses a row's Re-publish and answers its question with Publish now. A refused publish leaves the question open. */
async function republish(name: string) {
  if (!screen.queryByRole('alertdialog')) {
    fireEvent.click(republishButton(name))
    waitToConfirm()
  }
  await act(async () => fireEvent.click(within(question(name)).getByRole('button', { name: 'Publish now' })))
}

describe('OwnerTripList', () => {
  it('asks the API for the trips with the owner token', async () => {
    await renderList()

    expect(listCalls()).toHaveLength(1)
    const [url, init] = listCalls()[0]!
    expect(url).toBe(`${API}/v1/trips`)
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('lists the hidden and held trips in the order the API sends them, each with its dates and state', async () => {
    await renderList()

    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])
    expect(rowOf('Lisbon').textContent).toContain(`${formatDateRange(HELD.startedAt, null)} · Held until it ends`)
    expect(rowOf('SF · Jul 2026').textContent).toContain(
      `${formatDateRange(HIDDEN.startedAt, HIDDEN.endedAt)} · Hidden`,
    )
    expect(screen.queryByText('Oakland')).toBeNull()
  })

  it('links each trip to its page, where owner mode offers Re-publish too', async () => {
    await renderList()

    expect(screen.getByRole('link', { name: 'Lisbon' }).getAttribute('href')).toBe('?trip=trips/lisbon-dec-2026')
    expect(screen.getByRole('link', { name: 'SF · Jul 2026' }).getAttribute('href')).toBe('?trip=trips/sf-jul-2026')
  })

  it('offers Re-publish on each row and Delete… on a hidden trip that has ended, and no Unpublish', async () => {
    await renderList()

    const buttons = (name: string) => within(rowOf(name)).getAllByRole('button').map((b) => b.textContent)
    expect(buttons('Lisbon')).toEqual(['Re-publish'])
    expect(buttons('SF · Jul 2026')).toEqual(['Re-publish', 'Delete…'])
    for (const row of rows()) expect(within(row).getByRole('status').textContent).toBe('')
    expect(section().textContent).not.toContain('end it on the phone')
  })

  it('describes each Re-publish and Delete… with the name of its trip', async () => {
    await renderList()

    const buttons = [
      ...['Lisbon', 'SF · Jul 2026'].map((name) => [name, republishButton(name)] as const),
      ['SF · Jul 2026', within(rowOf('SF · Jul 2026')).getByRole('button', { name: 'Delete…' })] as const,
    ]
    for (const [name, button] of buttons) {
      const describedBy = button.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      expect(document.getElementById(describedBy!)?.textContent).toBe(name)
    }
  })

  it('shows nothing while the list loads', () => {
    const { container } = render(<OwnerTripList apiBase={API} token={TOKEN} />)
    expect(container.innerHTML).toBe('')
  })

  it.each([
    ['no trip is withheld', { trips: [PUBLIC] }],
    ['the API fails', { status: 500, error: 'internal error' }],
    ['the API is out of reach', 'offline' as const],
  ])('shows nothing when %s', async (_case, answer) => {
    listAnswer = answer
    const { container } = await renderList()

    expect(listCalls()).toHaveLength(1)
    expect(container.innerHTML).toBe('')
  })

  it.each([
    [401, 'missing or invalid bearer token'],
    [403, 'trips are owner-only'],
  ])('says the API refused the token on %i', async (status, error) => {
    listAnswer = { status, error }
    await renderList()

    expect(within(section()).getByRole('status').textContent).toBe(
      `Trip list failed: ${error}. Check the owner token in the gear menu.`,
    )
    expect(within(section()).queryAllByRole('listitem')).toEqual([])
  })

  it('sends Re-publish for its own row with the token, and says the trip is being published', async () => {
    await renderList()
    await republish('SF · Jul 2026')

    expect(publishCalls()).toHaveLength(1)
    const [url, init] = publishCalls()[0]!
    expect(url).toBe(`${API}/v1/trips/sf-jul-2026/publish`)
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    expect(within(rowOf('SF · Jul 2026')).getByRole('status').textContent).toBe(ACCEPTED)
    expect(within(rowOf('Lisbon')).getByRole('status').textContent).toBe('')
  })

  it('asks for the list again 30 s after an accepted Re-publish, once, and drops the trip it no longer withholds', async () => {
    await renderList()
    await republish('SF · Jul 2026')
    listAnswer = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] }

    await advance(OWNER_LIST_POLL_MS - 1)
    expect(listCalls()).toHaveLength(1)
    await advance(1)
    expect(listCalls()).toHaveLength(2)
    expect(names()).toEqual(['Lisbon'])

    await advance(10 * OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)
  })

  it('says which trips an answer no longer withholds', async () => {
    await renderList(true)
    expect(sectionStatus().textContent).toBe('')

    listAnswer = { trips: [{ ...HELD, withheld: null }, PUBLIC, { ...HIDDEN, withheld: null }] }
    await advance(OWNER_LIST_POLL_MS)
    expect(sectionStatus().textContent).toBe('Lisbon is no longer held. SF · Jul 2026 is no longer hidden.')

    // The next answer says what it changed, here nothing.
    await advance(OWNER_LIST_POLL_MS)
    expect(sectionStatus().textContent).toBe('')
  })

  it('says nothing of a trip that leaves the list still withheld, as a deleted one does', async () => {
    await renderList(true)

    listAnswer = { trips: [HELD, PUBLIC] }
    await advance(OWNER_LIST_POLL_MS)
    expect(names()).toEqual(['Lisbon'])
    expect(sectionStatus().textContent).toBe('')
  })

  it('stays when its last trip leaves, and says no trip is hidden or held', async () => {
    listAnswer = { trips: [HIDDEN] }
    await renderList()
    await republish('SF · Jul 2026')

    listAnswer = { trips: [{ ...HIDDEN, withheld: null }] }
    await advance(OWNER_LIST_POLL_MS)
    expect(within(section()).queryAllByRole('listitem')).toEqual([])
    expect(within(section()).getByText('No trip is hidden or held.')).toBeTruthy()
    expect(sectionStatus().textContent).toBe('SF · Jul 2026 is no longer hidden.')
  })

  it('moves focus to its heading when the row that holds it leaves', async () => {
    listAnswer = { trips: [HIDDEN] }
    await renderList()
    republishButton('SF · Jul 2026').focus()
    await republish('SF · Jul 2026')
    expect(document.activeElement).toBe(republishButton('SF · Jul 2026'))

    listAnswer = { trips: [{ ...HIDDEN, withheld: null }] }
    await advance(OWNER_LIST_POLL_MS)
    expect(document.activeElement).toBe(within(section()).getByRole('heading', { name: 'Hidden and held trips' }))
  })

  it('leaves focus alone when the owner has moved on before a row leaves', async () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        <OwnerTripList apiBase={API} token={TOKEN} />
      </>,
    )
    await advance(0)
    await republish('SF · Jul 2026')
    screen.getByRole('button', { name: 'Elsewhere' }).focus()

    listAnswer = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] }
    await advance(OWNER_LIST_POLL_MS)
    expect(names()).toEqual(['Lisbon'])
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Elsewhere' }))
  })

  it('shows a refused Re-publish in its row, keeps the trip, and does not ask for the list again', async () => {
    publishAnswer = { status: 404, body: { error: 'no trip sf-jul-2026' } }
    await renderList()
    await republish('SF · Jul 2026')

    expect(within(rowOf('SF · Jul 2026')).getByRole('status').textContent).toBe(
      'Publish failed: no trip sf-jul-2026',
    )
    await advance(3 * OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(1)
    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])
  })

  it('clears the note of a row when its Re-publish is pressed again', async () => {
    publishAnswer = { status: 500, body: { error: 'internal error' } }
    await renderList()
    await republish('SF · Jul 2026')
    expect(within(rowOf('SF · Jul 2026')).getByRole('status').textContent).toBe('Publish failed: internal error')

    publishAnswer = { status: 202, body: { status: 'publishing' } }
    await republish('SF · Jul 2026')
    expect(within(rowOf('SF · Jul 2026')).getByRole('status').textContent).toBe(ACCEPTED)
  })

  it('asks for the list every 30 s while `poll` is set, and keeps the list it has when a request fails', async () => {
    await renderList(true)

    listAnswer = { status: 500, error: 'internal error' }
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)
    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])

    listAnswer = 'offline'
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(3)
    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])

    listAnswer = { trips: [HELD] }
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(4)
    expect(names()).toEqual(['Lisbon'])
  })

  it('keeps the note of a Re-publish accepted while the list was out, and asks again', async () => {
    await renderList(true)
    let answerList!: () => void
    listGate = new Promise<void>((resolve) => (answerList = resolve))
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)

    // The API accepts the Re-publish before it answers the list asked for earlier.
    await republish('SF · Jul 2026')
    await act(async () => answerList())
    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])
    expect(within(rowOf('SF · Jul 2026')).getByRole('status').textContent).toBe(ACCEPTED)

    listGate = null
    listAnswer = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] }
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(3)
    expect(names()).toEqual(['Lisbon'])
  })

  it('keeps the newer list when an older request answers last', async () => {
    await renderList(true)
    let answerOld!: () => void
    listGate = new Promise<void>((resolve) => (answerOld = resolve))
    await advance(OWNER_LIST_POLL_MS)

    listGate = null
    listAnswer = { trips: [HELD] }
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(3)
    expect(names()).toEqual(['Lisbon'])

    await act(async () => answerOld())
    expect(names()).toEqual(['Lisbon'])
  })

  it('says the token was refused when a later request is refused, and stops asking', async () => {
    await renderList(true)

    listAnswer = { status: 403, error: 'trips are owner-only' }
    await advance(OWNER_LIST_POLL_MS)
    expect(within(section()).getByRole('status').textContent).toBe(
      'Trip list failed: trips are owner-only. Check the owner token in the gear menu.',
    )
    expect(within(section()).queryAllByRole('listitem')).toEqual([])

    await advance(5 * OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)
  })

  it('stops asking once it leaves the page', async () => {
    const { unmount } = await renderList(true)
    unmount()

    await advance(5 * OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(1)
  })
})

describe('OwnerTripList: the question before Re-publish', () => {
  it.each([
    [
      'held until it ends',
      HELD,
      'It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back.',
    ],
    [
      'hidden and still live',
      { ...HIDDEN, status: 'live', endedAt: null } as const,
      'It will show on the site while it is live.',
    ],
    ['hidden and ended', HIDDEN, 'It will show on the site.'],
  ])('names a trip that is %s and says what publishing does, and Cancel sends nothing', async (_what, trip, body) => {
    listAnswer = { trips: [trip] }
    await renderList()
    fireEvent.click(republishButton(trip.name))

    const lines = [...question(trip.name).querySelectorAll('p')].map((p) => p.textContent)
    expect(lines).toEqual([formatTripDates(trip.startedAt, trip.endedAt), body])
    fireEvent.click(within(question(trip.name)).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(publishCalls()).toEqual([])
    expect(within(rowOf(trip.name)).getByRole('status').textContent).toBe('')
    expect(document.activeElement).toBe(republishButton(trip.name))
  })

  it('publishes once the owner confirms, and says the trip is being published', async () => {
    await renderList()
    await republish('Lisbon')

    expect(publishCalls().map(([url]) => url)).toEqual([`${API}/v1/trips/lisbon-dec-2026/publish`])
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(within(rowOf('Lisbon')).getByRole('status').textContent).toBe(ACCEPTED)
  })
})

describe('OwnerTripList: Delete…', () => {
  const deleteDialog = () => screen.getByRole('alertdialog', { name: 'Delete SF · Jul 2026?' })
  const heading = () => within(section()).getByRole('heading', { name: 'Hidden and held trips' })

  async function deleteHidden() {
    fireEvent.click(within(rowOf('SF · Jul 2026')).getByRole('button', { name: 'Delete…' }))
    waitToConfirm()
    await act(async () => fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Delete trip' })))
  }

  it('is not offered for a hidden trip that is still live', async () => {
    listAnswer = { trips: [{ ...HIDDEN, status: 'live', endedAt: null }] }
    await renderList()
    const buttons = within(rowOf('SF · Jul 2026')).getAllByRole('button').map((b) => b.textContent)
    expect(buttons).toEqual(['Re-publish'])
  })

  it('sends nothing when the owner cancels', async () => {
    await renderList()
    fireEvent.click(within(rowOf('SF · Jul 2026')).getByRole('button', { name: 'Delete…' }))
    fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' }))

    expect(produceCalls()).toEqual([])
    expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])
  })

  it('tells two trips of one name apart by their dates: in the rows, the question and the line after', async () => {
    const NAME = 'Oakland · Jul 2026'
    const morning = { ...HIDDEN, name: NAME, tripId: 'test-a', startedAt: '2026-07-02T16:00:00.000Z', endedAt: '2026-07-02T17:00:00.000Z' }
    const afternoon = { ...morning, tripId: 'test-b', startedAt: '2026-07-02T20:00:00.000Z', endedAt: '2026-07-02T21:30:00.000Z' }
    listAnswer = { trips: [morning, afternoon] }
    await renderList()
    const dates = [morning, afternoon].map((trip) => formatTripDates(trip.startedAt, trip.endedAt))
    expect(dates[0]).not.toBe(dates[1])

    for (const [index, date] of dates.entries()) {
      expect(rows()[index]!.textContent).toContain(`${date} · Hidden`)
      fireEvent.click(within(rows()[index]!).getByRole('button', { name: 'Delete…' }))
      const question = screen.getByRole('alertdialog', { name: `Delete ${NAME}?` })
      expect(question.textContent).toContain(date)
      fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }))
    }

    for (const date of dates) {
      fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Delete…' }))
      waitToConfirm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete trip' })))
      expect(sectionStatus().textContent).toBe(`${NAME} (${date}) is deleted. Its page goes within a minute.`)
    }
  })

  it('sends a trip_delete, drops the row at once, says so and moves focus to the heading', async () => {
    await renderList()
    await deleteHidden()

    expect(produceCalls()).toHaveLength(1)
    expect(sentEvent(produceCalls()[0]![1])).toMatchObject({ type: 'trip_delete', tripId: 'sf-jul-2026', text: null, meta: {} })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(names()).toEqual(['Lisbon'])
    expect(sectionStatus().textContent).toBe(
      `SF · Jul 2026 (${formatTripDates(HIDDEN.startedAt, HIDDEN.endedAt)}) is deleted. Its page goes within a minute.`,
    )
    expect(document.activeElement).toBe(heading())
  })

  it('keeps a deleted trip out of an answer that still lists it', async () => {
    await renderList(true)
    await deleteHidden()

    // an answer to a request the API took before the delete
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)
    expect(names()).toEqual(['Lisbon'])
  })

  it('says nothing of a deleted trip that an answer sent before the delete lists as public', async () => {
    await renderList(true)
    // re-published in another tab, and the list asked for before the delete here
    listAnswer = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] }
    let answerList!: () => void
    listGate = new Promise<void>((resolve) => (answerList = resolve))
    await advance(OWNER_LIST_POLL_MS)
    await deleteHidden()
    const line = sectionStatus().textContent
    expect(line).toContain('is deleted')

    await act(async () => answerList())
    expect(names()).toEqual(['Lisbon'])
    expect(sectionStatus().textContent).not.toContain('no longer hidden')
  })

  it('stays when the deleted trip was the last one, and says no trip is hidden or held', async () => {
    listAnswer = { trips: [HIDDEN] }
    await renderList()
    await deleteHidden()

    expect(within(section()).queryAllByRole('listitem')).toEqual([])
    expect(within(section()).getByText('No trip is hidden or held.')).toBeTruthy()
    expect(document.activeElement).toBe(heading())
  })

  it('drops the row of a trip that was deleted elsewhere, once the API refuses its Re-publish', async () => {
    await renderList(true)
    publishAnswer = { status: 410, body: { error: 'this trip was deleted' } }
    await republish('SF · Jul 2026')

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(names()).toEqual(['Lisbon'])
    expect(sectionStatus().textContent).toBe(
      `SF · Jul 2026 (${formatTripDates(HIDDEN.startedAt, HIDDEN.endedAt)}) was already deleted.`,
    )
    expect(document.activeElement).toBe(heading())

    // an answer to a request the API took before the delete
    await advance(OWNER_LIST_POLL_MS)
    expect(listCalls()).toHaveLength(2)
    expect(names()).toEqual(['Lisbon'])
  })

  describe('while the delete runs and its question is closed', () => {
    const FAILED = 'HTTP 500 from the server. Trying again is safe.'
    const hiddenRow = () => rowOf('SF · Jul 2026')
    const pressIn = (container: HTMLElement, name: string) =>
      act(async () => fireEvent.click(within(container).getByRole('button', { name })))

    /** Confirms the delete and closes the question before the API answers. */
    async function leaveDelete() {
      await renderList(true)
      let settle!: (res: Response) => void
      deleteAnswer = new Promise<Response>((resolve) => (settle = resolve))
      await deleteHidden()
      await pressIn(deleteDialog(), 'Close')
      expect(screen.queryByRole('alertdialog')).toBeNull()
      return {
        accept: () => act(async () => settle(new Response('{"duplicate":false}', { status: 202 }))),
        refuse: () => act(async () => settle(new Response('{"error":"internal error"}', { status: 500 }))),
      }
    }

    it('says in the row that the delete runs, and then why it failed', async () => {
      const { refuse } = await leaveDelete()
      expect(within(hiddenRow()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-publish', 'Deleting…'])
      await pressIn(hiddenRow(), 'Deleting…')
      expect(produceCalls()).toHaveLength(1)

      await refuse()
      expect(within(hiddenRow()).getByRole('status').textContent).toBe(`Delete failed: ${FAILED}`)
      await advance(5 * OWNER_LIST_POLL_MS)
      expect(within(hiddenRow()).getByRole('status').textContent).toBe(`Delete failed: ${FAILED}`)
    })

    it('drops the row once the API accepts the delete, and moves the focus of its button to the heading', async () => {
      const { accept } = await leaveDelete()
      await accept()
      expect(names()).toEqual(['Lisbon'])
      expect(sectionStatus().textContent).toContain('is deleted')
      expect(document.activeElement).toBe(heading())
    })

    it('leaves the focus alone when the owner has moved on', async () => {
      const { accept } = await leaveDelete()
      act(() => (document.activeElement as HTMLElement).blur())
      await accept()
      expect(names()).toEqual(['Lisbon'])
      expect(document.activeElement).toBe(document.body)
    })

    it('keeps the row for the outcome, and says a failure in the section when the row has to go', async () => {
      const { refuse } = await leaveDelete()
      listAnswer = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] } // re-published in another tab
      await advance(OWNER_LIST_POLL_MS)
      // The question of another row opens and closes meanwhile.
      fireEvent.click(republishButton('Lisbon'))
      fireEvent.click(within(question('Lisbon')).getByRole('button', { name: 'Cancel' }))
      expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])

      await refuse()
      expect(names()).toEqual(['Lisbon'])
      expect(sectionStatus().textContent).toBe(
        `SF · Jul 2026 is no longer hidden. Delete of SF · Jul 2026 failed: ${FAILED}`,
      )
      await advance(OWNER_LIST_POLL_MS)
      expect(sectionStatus().textContent).toBe('')
    })

    it('says a failure under the refusal of a token that takes the whole list away', async () => {
      const { refuse } = await leaveDelete()
      listAnswer = { status: 401, error: 'missing or invalid bearer token' }
      await advance(OWNER_LIST_POLL_MS)
      await refuse()
      expect(within(section()).getByRole('status').textContent).toBe(
        'Trip list failed: missing or invalid bearer token. Check the owner token in the gear menu. ' +
          `Delete of SF · Jul 2026 failed: ${FAILED}`,
      )
    })
  })

  describe('while the question is open and an answer no longer lists the trip', () => {
    /** The question is open, the delete is out if `confirm` is set, and the list has answered since. */
    async function askThenAnswer(answer: typeof listAnswer, { confirm }: { confirm: boolean }) {
      await renderList(true)
      let settle!: (res: Response) => void
      deleteAnswer = new Promise<Response>((resolve) => (settle = resolve))
      fireEvent.click(within(rowOf('SF · Jul 2026')).getByRole('button', { name: 'Delete…' }))
      waitToConfirm()
      if (confirm) await act(async () => fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Delete trip' })))
      listAnswer = answer
      await advance(OWNER_LIST_POLL_MS)
      expect(listCalls()).toHaveLength(2)
      return (res: Response) => act(async () => settle(res))
    }
    const cancel = () => act(async () => fireEvent.click(within(deleteDialog()).getByRole('button', { name: 'Cancel' })))
    // re-published in another tab
    const REPUBLISHED = { trips: [HELD, PUBLIC, { ...HIDDEN, withheld: null }] }

    it('keeps the row and its question, and drops the row once the owner cancels', async () => {
      await askThenAnswer(REPUBLISHED, { confirm: false })
      expect(deleteDialog()).toBeTruthy()
      expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])

      await cancel()
      expect(names()).toEqual(['Lisbon'])
      expect(sectionStatus().textContent).toBe('SF · Jul 2026 is no longer hidden.')
      expect(document.activeElement).toBe(heading())
      expect(produceCalls()).toEqual([])
    })

    it('says in the question that the API refused the delete', async () => {
      const answerDelete = await askThenAnswer(REPUBLISHED, { confirm: true })
      await answerDelete(new Response('{"error":"internal error"}', { status: 500 }))

      expect(within(deleteDialog()).getByRole('alert').textContent).toContain('failed')
      await cancel()
      expect(names()).toEqual(['Lisbon'])
    })

    it('says that the trip is deleted once the API accepts the delete, and lists what it answers next', async () => {
      const answerDelete = await askThenAnswer({ trips: [] }, { confirm: true })
      expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])
      await answerDelete(new Response('{"duplicate":false}', { status: 202 }))

      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(sectionStatus().textContent).toContain('SF · Jul 2026')
      expect(sectionStatus().textContent).toContain('is deleted')
      expect(names()).toEqual(['Lisbon'])
      expect(document.activeElement).toBe(heading())

      await advance(OWNER_LIST_POLL_MS)
      expect(within(section()).queryAllByRole('listitem')).toEqual([])
    })

    it('keeps the question when an answer refuses the token, and says so after it', async () => {
      await askThenAnswer({ status: 401, error: 'missing or invalid bearer token' }, { confirm: false })
      expect(names()).toEqual(['Lisbon', 'SF · Jul 2026'])

      await cancel()
      expect(within(section()).getByRole('status').textContent).toBe(
        'Trip list failed: missing or invalid bearer token. Check the owner token in the gear menu.',
      )
      expect(document.activeElement).toBe(heading())
    })

    it('shows the newest of several answers, and keeps it when a later request fails', async () => {
      await askThenAnswer({ trips: [HELD] }, { confirm: false })
      listAnswer = REPUBLISHED
      await advance(OWNER_LIST_POLL_MS)
      listAnswer = 'offline'
      await advance(OWNER_LIST_POLL_MS)
      expect(listCalls()).toHaveLength(4)

      await cancel()
      expect(names()).toEqual(['Lisbon'])
      expect(sectionStatus().textContent).toBe('SF · Jul 2026 is no longer hidden.')
    })
  })
})
