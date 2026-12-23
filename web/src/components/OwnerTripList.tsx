import { useEffect, useId, useRef, useState } from 'react'
import { focusHolder, nothingHasFocus, type FocusHolder } from '../lib/focusTrap'
import { formatTripDates } from '../lib/format'
import {
  failureOf,
  messageOf,
  OwnerRequestError,
  publishBody,
  requestTrips,
  tripHasEnded,
  type OwnerTrip,
} from '../lib/owner'
import { TRIP_ACTIONS, TripAdminActions, type TripAction } from './OwnerMode'

/** How often the list is asked for again while it polls, as the atlas does. */
export const OWNER_LIST_POLL_MS = 30_000

const ACCEPTED = 'Re-publish accepted. The trip is being published.'

export interface OwnerTripListProps {
  apiBase: string
  token: string
  /** Ask for the list every 30 s. The atlas sets it while a trip is live. */
  poll?: boolean
}

type ListState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'refused'; message: string }
  | { kind: 'loaded'; trips: readonly OwnerTrip[] }

/** What the API answered: a refusal of the token, or the trips, asked for at `askedAt`. */
type ListAnswer =
  | { kind: 'refused'; message: string }
  | { kind: 'loaded'; trips: readonly OwnerTrip[]; askedAt: number }

/**
 * What a row says about its last request: when the API accepted a
 * Re-publish, or why a Re-publish or a delete failed. `named` says the
 * failure with the trip's name, for when the row has left.
 */
type RowNote = { accepted: true; at: number } | { accepted: false; message: string; named: string }

function withNote(notes: ReadonlyMap<string, RowNote>, tripId: string, note: RowNote | null) {
  const next = new Map(notes)
  if (note) next.set(tripId, note)
  else next.delete(tripId)
  return next
}

const isWithheld = (trips: readonly OwnerTrip[], tripId: string): boolean =>
  trips.some((trip) => trip.tripId === tripId && trip.withheld !== null)

/** The trips withheld in `before` that `after` lists as seen by friends, in words. */
function noLongerWithheld(before: readonly OwnerTrip[], after: readonly OwnerTrip[]): string {
  const withheldNow = new Map(after.map((trip) => [trip.tripId, trip.withheld]))
  return before
    .filter((trip) => trip.withheld !== null && withheldNow.get(trip.tripId) === null)
    .map((trip) => `${trip.name} is no longer ${trip.withheld}.`)
    .join(' ')
}

/**
 * The owner's hidden and held trips, on the homepage (PRD §9.7). The list
 * comes from `GET /v1/trips` with the owner token, so it exists only in the
 * owner's browser.
 *
 * - It shows nothing while the list loads, when the first request fails, and
 *   until an answer lists a withheld trip. A later request that fails leaves
 *   the list as it was, and only the newest request's answer counts.
 * - A 401 or 403 replaces the list with the API's refusal, and the list stops
 *   asking.
 * - An answer that arrives while a row's question is open, or its request
 *   runs, shows once both are over. The row holds the question, and says how
 *   the request went.
 * - Each row links to the trip's page and offers Re-publish, which the trip's
 *   name describes. An accepted Re-publish says the trip is being published,
 *   and the list asks again 30 s later, when the API no longer withholds the
 *   trip. The note stays until an answer to a request sent after the
 *   acceptance. A Re-publish or a delete that failed shows why in the row
 *   until the next request. When the row leaves, the section's status line
 *   says it until the next answer.
 * - Re-publish asks first, because friends see none of these trips, and the
 *   question says what publishing does to a held, a live and an ended one.
 * - A hidden trip that has ended also offers Delete…. Once the API accepts
 *   the `trip_delete`, the row leaves at once, and later answers that still
 *   list the trip do not bring it back. The row also leaves when the API
 *   refuses a Re-publish because the trip was deleted before.
 * - The section's status line names the trips that the last answer no longer
 *   withholds. Once the section has shown, it stays when its last trip
 *   leaves, and says no trip is hidden or held.
 * - When an answer or a delete removes the row that has focus, focus goes to
 *   the heading, unless the owner has moved it elsewhere. The page scrolls to
 *   the heading only when the question was on the screen: the owner can have
 *   scrolled on while an answer was out.
 */
export function OwnerTripList({ apiBase, token, poll = false }: OwnerTripListProps) {
  const [list, setList] = useState<ListState>({ kind: 'loading' })
  const [notes, setNotes] = useState<ReadonlyMap<string, RowNote>>(() => new Map())
  /** The trips the last answer no longer withholds, in words. */
  const [left, setLeft] = useState('')
  /** A withheld trip has been listed, so the section stays. */
  const [listed, setListed] = useState(false)
  /** The trips that this list knows to be deleted. */
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set())
  /** The newest answer, until the list shows it. */
  const [answer, setAnswer] = useState<ListAnswer | null>(null)
  /** How many rows have a question open or a request out. */
  const [asking, setAsking] = useState(0)
  const loadRef = useRef<() => void>(() => {})
  const tripsRef = useRef<readonly OwnerTrip[]>([])
  const sectionRef = useRef<HTMLElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  // What had focus when an answer or a delete redrew the section.
  const hadFocusRef = useRef<FocusHolder>(null)
  const headingId = useId()

  useEffect(() => {
    let stopped = false
    let sent = 0
    const load = async () => {
      const request = ++sent
      const askedAt = Date.now()
      try {
        const trips = await requestTrips({ apiBase, token })
        // An older request that answers late must not undo a newer one.
        if (stopped || request !== sent) return
        setAnswer({ kind: 'loaded', trips, askedAt })
      } catch (err) {
        if (stopped || request !== sent) return
        if (err instanceof OwnerRequestError && (err.status === 401 || err.status === 403)) {
          setAnswer({ kind: 'refused', message: err.message })
        } else {
          setList((prev) => (prev.kind === 'loaded' ? prev : { kind: 'failed' }))
        }
      }
    }
    loadRef.current = () => void load()
    loadRef.current()
    return () => {
      stopped = true
    }
  }, [apiBase, token])

  // Shows the newest answer once no row holds a question.
  useEffect(() => {
    if (!answer || asking > 0) return
    setAnswer(null)
    hadFocusRef.current = focusHolder(sectionRef.current)
    setList(answer)
    if (answer.kind === 'refused') return
    const { trips, askedAt } = answer
    const before = tripsRef.current
    setLeft(noLongerWithheld(before, trips))
    tripsRef.current = trips
    if (trips.some((trip) => trip.withheld !== null)) setListed(true)
    // The answer shows the trips of the Re-publishes accepted before it was
    // asked for. One accepted since keeps its note until the next answer, and
    // so does a failure whose row leaves with this one.
    setNotes(
      (prev) =>
        new Map([...prev].filter(([id, note]) => (note.accepted ? note.at >= askedAt : isWithheld(before, id)))),
    )
  }, [answer, asking])

  // A row that leaves takes focus with it, and browsers leave focus on
  // <body>. Put it on the heading, which stays, unless the owner has moved on.
  useEffect(() => {
    const had = hadFocusRef.current
    hadFocusRef.current = null
    if (had && nothingHasFocus()) headingRef.current?.focus({ preventScroll: had === 'part' })
  }, [list, deleted])

  const awaitingRepublish = [...notes.values()].some((note) => note.accepted)
  const polling = list.kind !== 'refused' && (poll || awaitingRepublish)
  useEffect(() => {
    if (!polling) return
    const id = setInterval(() => loadRef.current(), OWNER_LIST_POLL_MS)
    return () => clearInterval(id)
  }, [polling])

  const onAsking = (starts: boolean) => setAsking((count) => count + (starts ? 1 : -1))

  const onRequest = (trip: OwnerTrip) => (action: TripAction, request: Promise<unknown>) => {
    const note = (next: RowNote | null) => setNotes((prev) => withNote(prev, trip.tripId, next))
    note(null)
    request.then(
      () => {
        if (action === 'publish') note({ accepted: true, at: Date.now() })
      },
      (err: unknown) => {
        const message = messageOf(err)
        note({ accepted: false, message, named: failureOf(message, TRIP_ACTIONS[action].name, trip.name) })
      },
    )
  }

  // The focus of the confirmation or of its button leaves with the row. An
  // answer that waited for the confirmation is dropped, so the line about the
  // delete stays until the next one, which finds nothing to say about the trip.
  const dropDeleted = (trip: OwnerTrip, news: string) => {
    hadFocusRef.current = focusHolder(sectionRef.current)
    tripsRef.current = tripsRef.current.filter((t) => t.tripId !== trip.tripId)
    setAnswer(null)
    setDeleted((prev) => new Set(prev).add(trip.tripId))
    setNotes((prev) => withNote(prev, trip.tripId, null))
    const dates = formatTripDates(trip.startedAt, trip.endedAt)
    setLeft(`${trip.name} (${dates}) ${news}`)
  }

  if (list.kind === 'loading' || list.kind === 'failed') return null
  const withheld =
    list.kind === 'loaded' ? list.trips.filter((trip) => trip.withheld !== null && !deleted.has(trip.tripId)) : []
  // The failures whose rows have left with an answer.
  const failures = [...notes].flatMap(([id, note]) => (note.accepted || isWithheld(withheld, id) ? [] : note.named))
  const heading = (
    <h2 id={headingId} ref={headingRef} tabIndex={-1} className="atlas-panel-heading">
      Hidden and held trips
    </h2>
  )
  if (list.kind === 'refused') {
    return (
      <section ref={sectionRef} className="atlas-owner" aria-labelledby={headingId}>
        {heading}
        <p className="atlas-owner-refused" role="status">
          {[list.message, ...failures].join(' ')}
        </p>
      </section>
    )
  }
  if (withheld.length === 0 && !listed) return null
  return (
    <section ref={sectionRef} className="atlas-owner" aria-labelledby={headingId}>
      {heading}
      <p className="atlas-owner-left" role="status">
        {[left, ...failures].join(' ')}
      </p>
      {withheld.length === 0 ? (
        <p className="atlas-panel-empty">No trip is hidden or held.</p>
      ) : (
        <>
          <p className="atlas-panel-hint">Friends see none of these trips. Re-publish puts one on the site.</p>
          <ul className="atlas-list">
            {withheld.map((trip, index) => {
              const dates = formatTripDates(trip.startedAt, trip.endedAt)
              const note = notes.get(trip.tripId)
              const nameId = `${headingId}-${index}`
              return (
                <li key={trip.tripId} className="atlas-owner-row">
                  <span className="atlas-row-main">
                    <span className="atlas-owner-name">
                      <a id={nameId} href={`?trip=trips/${encodeURIComponent(trip.tripId)}`}>
                        {trip.name}
                      </a>
                    </span>
                    <span className="atlas-row-facts">
                      {dates} · {trip.withheld === 'hidden' ? 'Hidden' : 'Held until it ends'}
                    </span>
                  </span>
                  <TripAdminActions
                    tripId={trip.tripId}
                    tripName={trip.name}
                    tripDates={dates}
                    apiBase={apiBase}
                    token={token}
                    offerUnpublish={false}
                    // Held trips have not ended; a list row says nothing about ending one.
                    ended={trip.withheld === 'hidden' && tripHasEnded(trip) ? true : undefined}
                    deleteLabel="Delete…"
                    confirmPublish
                    publishBody={publishBody(trip)}
                    onRequest={onRequest(trip)}
                    onDeleted={() => dropDeleted(trip, 'is deleted. Its page goes within a minute.')}
                    onGone={() => dropDeleted(trip, 'was already deleted.')}
                    onAsking={onAsking}
                    describedBy={nameId}
                  />
                  <p className="atlas-owner-status" role="status">
                    {note === undefined ? '' : note.accepted ? ACCEPTED : note.message}
                  </p>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </section>
  )
}
