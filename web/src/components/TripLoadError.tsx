import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { nothingHasFocus } from '../lib/focusTrap'
import { formatTripDates } from '../lib/format'
import {
  failureOf,
  messageOf,
  OwnerRequestError,
  publishBody,
  requestTrip,
  tripHasEnded,
  type OwnerTrip,
} from '../lib/owner'
import { REPUBLISH_GIVE_UP_MS, REPUBLISH_LOOK_TIMES_MS, REPUBLISH_WAIT_MS } from '../lib/republish'
import {
  HomeLink,
  loadOwnerToken,
  OwnerGear,
  storeOwnerToken,
  TRIP_ACTIONS,
  TripAdminActions,
  type TripAction,
} from './OwnerMode'

const OWNER_TEXT =
  'If you unpublished this trip, Re-publish brings it back. It also publishes a trip that has no page yet.'
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  `The trip has not come back after ${Math.round(REPUBLISH_WAIT_MS / 60_000)} minutes. ` +
  'A trip with many photos can take longer to publish.'

/**
 * Shows the trip in place of the error screen. `failure` says why the last
 * delete sent from the screen failed, which the trip's page then shows.
 */
export type ShowTrip = (failure: string | null) => void

export interface TripLoadErrorProps {
  /** The trip the page's path names. */
  tripId: string
  /** API base for owner actions; empty when none is configured. */
  apiBase: string
  /**
   * Loads the trip again. Resolves to a function that shows the trip in place
   * of this screen, and rejects while the trip's data is missing.
   */
  reload: () => Promise<ShowTrip>
  /** What went wrong, as the page words it for any trip that fails to load. */
  children: ReactNode
  /** What the reader can try next, such as a reload. It goes once the owner's part says that the trip was deleted. */
  hint?: ReactNode
}

/**
 * The screen of a trip page whose data failed to load. After Unpublish the
 * trip's files leave the site, so this is what the trip's own page shows.
 *
 * - A visitor sees the failure and the owner gear, where an owner can paste
 *   a token.
 * - With a token stored and an API base, the owner also gets Re-publish for
 *   the trip, which asks first, because friends may not see the trip now.
 *   Once the API accepts it, the screen looks for the trip with `reload` at
 *   each time in `REPUBLISH_LOOK_TIMES_MS`, and shows the trip a look finds
 *   as soon as no question is open and no request runs. When the last look
 *   fails, or has not answered by `REPUBLISH_GIVE_UP_MS`, the screen offers
 *   Try again, which starts the looks over without another publish: a trip
 *   with many photos can still be publishing, and Lambda retries a failed
 *   publisher run twice. Re-publish stays, to send the publish again.
 * - A Re-publish or a delete that failed shows why in the status line until
 *   the next request, or until the wait from an earlier accepted Re-publish
 *   ends.
 * - The owner's screen asks `GET /v1/trips/<id>` about the trip. The question
 *   before Re-publish says what publishing does to a trip that is held, live
 *   or ended, and has a text of its own while the answer is out or after it
 *   failed (`publishBody` in lib/owner.ts).
 * - A trip that has ended also gets Delete trip…; one still live gets a line
 *   saying to end it on the phone first. After a delete the screen says so
 *   in place of Re-publish, stops looking for the trip, and ignores a look
 *   that still finds it. A 410 says the trip was deleted before, and the
 *   screen says that in place of everything the owner could do. Both leave
 *   out `hint`, as a reload finds no trip, and link to the homepage. The link
 *   takes the focus that the buttons had.
 *
 * The screen reads the same for a hidden trip as for one that does not
 * exist, so it tells a visitor nothing about the trip. Unpublish stays on
 * the trip page, where the owner sees the trip before hiding it: this
 * screen also shows for a trip that is still public when its data fails to
 * load, on a network error for example. web/README.md says how to finish a
 * takedown that stopped halfway.
 */
export function TripLoadError({ tripId, apiBase, reload, children, hint }: TripLoadErrorProps) {
  const [token, setToken] = useState<string | null>(() => loadOwnerToken())
  // The owner's part of the screen says that the trip was deleted.
  const [tripDeleted, setTripDeleted] = useState(false)
  const onToken = (t: string | null) => {
    storeOwnerToken(t)
    setToken(t)
  }

  return (
    <>
      <div className="load-error-bar">
        <OwnerGear
          token={token}
          onToken={onToken}
          hint="Unlocks Re-publish for this trip, and Delete trip… once it has ended."
        />
      </div>
      <div className="load-state">
        <div className="load-error-text" role="alert">
          {children}
          {!tripDeleted && hint}
        </div>
        {token &&
          (apiBase ? (
            <OwnerRepublish
              tripId={tripId}
              apiBase={apiBase}
              token={token}
              reload={reload}
              onTripDeleted={setTripDeleted}
            />
          ) : (
            <p className="load-error-owner">
              If you unpublished this trip, Re-publish brings it back. This page has no API address
              to send it to: open the page with ?api=&lt;API base URL&gt;.
            </p>
          ))}
      </div>
    </>
  )
}

interface OwnerRepublishProps {
  tripId: string
  apiBase: string
  token: string
  reload: () => Promise<ShowTrip>
  /** Hears true once the trip is known to be deleted, and false when that no longer holds or this part leaves. */
  onTripDeleted: (deleted: boolean) => void
}

/** Re-publish, then the wait for the trip, told in a polite status line; and Delete for a trip that has ended. */
function OwnerRepublish({ tripId, apiBase, token, reload, onTripDeleted }: OwnerRepublishProps) {
  // The trip as the API has it: undefined until it answers, null when the request fails.
  const [trip, setTrip] = useState<OwnerTrip | null | undefined>(undefined)
  // The API answered that the trip was deleted.
  const [gone, setGone] = useState(false)
  // The owner deleted the trip on this screen.
  const [deleted, setDeleted] = useState(false)
  const [wait, setWait] = useState<'idle' | 'waiting' | 'gaveUp'>('idle')
  // Counts accepted Re-publishes: each one starts the looks over.
  const [round, setRound] = useState(0)
  // Why the last request failed, shown until the next one or the end of the looks.
  const [failure, setFailure] = useState<{ action: TripAction; message: string } | null>(null)
  // Shows the trip a look has found.
  const [show, setShow] = useState<ShowTrip | null>(null)
  // A question is open, or its request is out.
  const [asking, setAsking] = useState(false)
  const ownerRef = useRef<HTMLDivElement>(null)
  const homeRef = useRef<HTMLAnchorElement>(null)
  const askingRef = useRef(asking)
  askingRef.current = asking
  // Focus was on the buttons, or in a question over them, when the API said that the trip was deleted.
  const hadFocusRef = useRef(false)
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  useEffect(() => {
    let stopped = false
    setTrip(undefined)
    setGone(false)
    requestTrip({ apiBase, token, tripId }).then(
      (answer) => {
        if (!stopped) setTrip(answer)
      },
      (err: unknown) => {
        if (stopped) return
        hadFocusRef.current = askingRef.current || (ownerRef.current?.contains(document.activeElement) ?? false)
        setTrip(null)
        setGone(err instanceof OwnerRequestError && err.status === 410)
      },
    )
    return () => {
      stopped = true
    }
  }, [apiBase, token, tripId])

  // A layout effect, so that the hint to reload and the line about the delete change in one paint.
  const tripDeleted = gone || deleted
  useLayoutEffect(() => {
    if (!tripDeleted) return
    onTripDeleted(true)
    return () => onTripDeleted(false)
  }, [tripDeleted, onTripDeleted])

  useEffect(() => {
    if (wait !== 'waiting') return
    let stopped = false
    const timers: ReturnType<typeof setTimeout>[] = []
    const stop = () => {
      stopped = true
      timers.forEach(clearTimeout)
    }
    const giveUp = () => {
      if (stopped) return
      stop()
      setFailure(null)
      setWait('gaveUp')
    }
    const last = REPUBLISH_LOOK_TIMES_MS.length - 1
    REPUBLISH_LOOK_TIMES_MS.forEach((at, look) => {
      timers.push(
        setTimeout(() => {
          reloadRef.current().then(
            (found) => {
              stop()
              setShow(() => found)
            },
            () => {
              if (look === last) giveUp()
            },
          )
        }, at),
      )
    })
    timers.push(setTimeout(giveUp, REPUBLISH_GIVE_UP_MS))
    return stop
  }, [wait, round])

  // The trip takes the place of this screen, which holds an open question and
  // says how its request went. A look sent before a delete can still find the
  // trip's files after it. A trip that is back needs no word of a refused publish.
  useEffect(() => {
    if (!show || asking || deleted) return
    show(failure?.action === 'delete' ? failureOf(failure.message, TRIP_ACTIONS.delete.name, 'the trip') : null)
  }, [show, asking, deleted, failure])

  // The buttons leave with the line that says so, and browsers leave their
  // focus on <body>. A question gives its focus back to its button first.
  const showsGone = gone && !asking
  useEffect(() => {
    if (!showsGone || !hadFocusRef.current) return
    hadFocusRef.current = false
    if (nothingHasFocus()) homeRef.current?.focus()
  }, [showsGone])

  const lookAgain = () => {
    setFailure(null)
    setWait('waiting')
    setRound((r) => r + 1)
  }

  // A failure leaves the looks of an earlier accepted Re-publish running.
  const onRequest = (action: TripAction, request: Promise<unknown>) => {
    setFailure(null)
    request.then(
      () => {
        if (action === 'publish') lookAgain()
      },
      (err: unknown) => setFailure({ action, message: messageOf(err) }),
    )
  }

  // The looks stop with the wait.
  const onDeleted = () => {
    setDeleted(true)
    setFailure(null)
    setWait('idle')
  }

  if (showsGone) {
    return (
      <div className="load-error-owner">
        <p role="status">
          This trip was deleted. <HomeLink ref={homeRef} />
        </p>
      </div>
    )
  }
  return (
    <div className="load-error-owner" ref={ownerRef}>
      {!deleted && <p>{OWNER_TEXT}</p>}
      <TripAdminActions
        tripId={tripId}
        tripName={trip?.name}
        tripDates={trip ? formatTripDates(trip.startedAt, trip.endedAt) : undefined}
        apiBase={apiBase}
        token={token}
        offerUnpublish={false}
        ended={trip ? tripHasEnded(trip) : undefined}
        confirmPublish
        publishBody={publishBody(trip ?? null)}
        onRequest={onRequest}
        onDeleted={onDeleted}
        onAsking={setAsking}
      />
      {!deleted && (
        <p className="load-error-status" role="status" data-testid="republish-status">
          {failure?.message ?? (wait === 'waiting' ? WAITING : wait === 'gaveUp' ? GAVE_UP : '')}
        </p>
      )}
      {wait === 'gaveUp' && (
        <button
          type="button"
          onClick={() => {
            // The button leaves the page; focus goes to Re-publish, which stays.
            ownerRef.current?.querySelector<HTMLButtonElement>('.owner-trip-admin button')?.focus()
            lookAgain()
          }}
        >
          Try again
        </button>
      )}
    </div>
  )
}
