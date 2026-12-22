import { useEffect, useId, useRef, useState } from 'react'
import { formatDateRange } from '../lib/format'
import { OwnerRequestError, requestTrips, type OwnerTrip } from '../lib/owner'
import { TripAdminActions } from './OwnerMode'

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

/** What a row says about its last Re-publish, and when the API accepted it. */
type RowNote = { accepted: true; at: number } | { accepted: false; message: string }

function withNote(notes: ReadonlyMap<string, RowNote>, tripId: string, note: RowNote | null) {
  const next = new Map(notes)
  if (note) next.set(tripId, note)
  else next.delete(tripId)
  return next
}

/**
 * The owner's hidden and held trips, on the homepage (PRD §9.7). The list
 * comes from `GET /v1/trips` with the owner token, so it exists only in the
 * owner's browser.
 *
 * - It shows nothing while the list loads, when no trip is withheld, and when
 *   the first request fails. A later request that fails leaves the list as it
 *   was, and only the newest request's answer counts.
 * - A 401 or 403 replaces the list with the API's refusal, and the list stops
 *   asking.
 * - Each row links to the trip's page and offers Re-publish. An accepted
 *   Re-publish says the trip is being published, and the list asks again 30 s
 *   later, when the API no longer withholds the trip. The note stays until an
 *   answer to a request sent after the acceptance. A refused Re-publish shows
 *   the API's error in the row until the next press.
 */
export function OwnerTripList({ apiBase, token, poll = false }: OwnerTripListProps) {
  const [list, setList] = useState<ListState>({ kind: 'loading' })
  const [notes, setNotes] = useState<ReadonlyMap<string, RowNote>>(() => new Map())
  const loadRef = useRef<() => void>(() => {})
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
        setList({ kind: 'loaded', trips })
        // The answer shows the trips of the Re-publishes accepted before it was
        // asked for. One accepted since keeps its note until the next answer.
        setNotes((prev) => new Map([...prev].filter(([, note]) => !note.accepted || note.at >= askedAt)))
      } catch (err) {
        if (stopped || request !== sent) return
        if (err instanceof OwnerRequestError && (err.status === 401 || err.status === 403)) {
          setList({ kind: 'refused', message: err.message })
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

  const awaitingRepublish = [...notes.values()].some((note) => note.accepted)
  const polling = list.kind !== 'refused' && (poll || awaitingRepublish)
  useEffect(() => {
    if (!polling) return
    const id = setInterval(() => loadRef.current(), OWNER_LIST_POLL_MS)
    return () => clearInterval(id)
  }, [polling])

  const onPublish = (tripId: string) => (request: Promise<unknown>) => {
    setNotes((prev) => withNote(prev, tripId, null))
    request.then(
      () => setNotes((prev) => withNote(prev, tripId, { accepted: true, at: Date.now() })),
      (err: unknown) =>
        setNotes((prev) =>
          withNote(prev, tripId, { accepted: false, message: err instanceof Error ? err.message : String(err) }),
        ),
    )
  }

  if (list.kind === 'loading' || list.kind === 'failed') return null
  const heading = (
    <h2 id={headingId} className="atlas-panel-heading">
      Hidden and held trips
    </h2>
  )
  if (list.kind === 'refused') {
    return (
      <section className="atlas-owner" aria-labelledby={headingId}>
        {heading}
        <p className="atlas-owner-refused" role="status">
          {list.message}
        </p>
      </section>
    )
  }
  const withheld = list.trips.filter((trip) => trip.withheld !== null)
  if (withheld.length === 0) return null
  return (
    <section className="atlas-owner" aria-labelledby={headingId}>
      {heading}
      <p className="atlas-panel-hint">Friends see none of these trips. Re-publish puts one on the site.</p>
      <ul className="atlas-list">
        {withheld.map((trip) => {
          const note = notes.get(trip.tripId)
          return (
            <li key={trip.tripId} className="atlas-owner-row">
              <span className="atlas-row-main">
                <span className="atlas-owner-name">
                  <a href={`?trip=trips/${encodeURIComponent(trip.tripId)}`}>{trip.name}</a>
                </span>
                <span className="atlas-row-facts">
                  {formatDateRange(trip.startedAt, trip.endedAt)} ·{' '}
                  {trip.withheld === 'hidden' ? 'Hidden' : 'Held until it ends'}
                </span>
              </span>
              <TripAdminActions
                tripId={trip.tripId}
                apiBase={apiBase}
                token={token}
                offerUnpublish={false}
                onPublish={onPublish(trip.tripId)}
              />
              <p className="atlas-owner-status" role="status">
                {note === undefined ? '' : note.accepted ? ACCEPTED : note.message}
              </p>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
