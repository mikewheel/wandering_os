import { useEffect, useRef, useState, type ReactNode } from 'react'
import { formatTripDates } from '../lib/format'
import { OwnerRequestError, publishNeedsConfirm, requestTrip, tripHasEnded, type OwnerTrip } from '../lib/owner'
import { REPUBLISH_GIVE_UP_MS, REPUBLISH_LOOK_TIMES_MS, REPUBLISH_WAIT_MS } from '../lib/republish'
import { HomeLink, loadOwnerToken, OwnerGear, PUBLISH_LIVE, storeOwnerToken, TripAdminActions } from './OwnerMode'

const OWNER_TEXT =
  'If you unpublished this trip, Re-publish brings it back. It also publishes a trip that has no page yet.'
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  `The trip has not come back after ${Math.round(REPUBLISH_WAIT_MS / 60_000)} minutes. ` +
  'A trip with many photos can take longer to publish.'

/**
 * What the question before Re-publish says publishing does, by the API's
 * answer about the trip: undefined while it is out, null when it failed.
 */
function publishBody(trip: OwnerTrip | null | undefined): string {
  if (!trip) return 'If it has not ended, it will show on the site while it is live.'
  return tripHasEnded(trip) ? 'It will show on the site.' : PUBLISH_LIVE
}

export interface TripLoadErrorProps {
  /** The trip the page's path names. */
  tripId: string
  /** API base for owner actions; empty when none is configured. */
  apiBase: string
  /**
   * Loads the trip again. Resolves to a function that shows the trip in place
   * of this screen, and rejects while the trip's data is missing.
   */
  reload: () => Promise<() => void>
  /** What went wrong, as the page words it for any trip that fails to load. */
  children: ReactNode
}

/**
 * The screen of a trip page whose data failed to load. After Unpublish the
 * trip's files leave the site, so this is what the trip's own page shows.
 *
 * - A visitor sees the failure and the owner gear, where an owner can paste
 *   a token.
 * - With a token stored and an API base, the owner also gets Re-publish for
 *   the trip. Once the API accepts it, the screen looks for the trip with
 *   `reload` at each time in `REPUBLISH_LOOK_TIMES_MS`, and shows the trip a
 *   look finds as soon as no question is open. When the last look fails, or
 *   has not answered by `REPUBLISH_GIVE_UP_MS`, the screen offers Try again,
 *   which starts the looks over without another publish: a trip with many
 *   photos can still be publishing, and Lambda retries a failed publisher
 *   run twice. Re-publish stays, to send the publish again. A refused
 *   Re-publish shows the API's error in the status line until the next
 *   press, or until the wait from an earlier accepted Re-publish ends.
 * - The owner's screen asks `GET /v1/trips/<id>` about the trip. Re-publish
 *   asks first unless the answer says the trip is hidden and has ended:
 *   publishing puts a trip that has not ended on the site while it is live,
 *   and while the answer is out or has failed the trip may be one. The
 *   question's text follows the answer (`publishBody`).
 * - A trip that has ended also gets Delete trip…; one still live gets a line
 *   saying to end it on the phone first. After a delete the screen says so
 *   in place of Re-publish, stops looking for the trip, and ignores a look
 *   that still finds it. A 410 says the trip was deleted before, and the
 *   screen says that in place of everything the owner could do.
 *
 * The screen reads the same for a hidden trip as for one that does not
 * exist, so it tells a visitor nothing about the trip. Unpublish stays on
 * the trip page, where the owner sees the trip before hiding it: this
 * screen also shows for a trip that is still public when its data fails to
 * load, on a network error for example. web/README.md says how to finish a
 * takedown that stopped halfway.
 */
export function TripLoadError({ tripId, apiBase, reload, children }: TripLoadErrorProps) {
  const [token, setToken] = useState<string | null>(() => loadOwnerToken())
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
        </div>
        {token &&
          (apiBase ? (
            <OwnerRepublish tripId={tripId} apiBase={apiBase} token={token} reload={reload} />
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
  reload: () => Promise<() => void>
}

/** Re-publish, then the wait for the trip, told in a polite status line; and Delete for a trip that has ended. */
function OwnerRepublish({ tripId, apiBase, token, reload }: OwnerRepublishProps) {
  // The trip as the API has it: undefined until it answers, null when the request fails.
  const [trip, setTrip] = useState<OwnerTrip | null | undefined>(undefined)
  // The API answered that the trip was deleted.
  const [gone, setGone] = useState(false)
  // The owner deleted the trip on this screen.
  const [deleted, setDeleted] = useState(false)
  const [wait, setWait] = useState<'idle' | 'waiting' | 'gaveUp'>('idle')
  // Counts accepted Re-publishes: each one starts the looks over.
  const [round, setRound] = useState(0)
  // Why the last Re-publish failed, shown until the next press or the end of the looks.
  const [failure, setFailure] = useState<string | null>(null)
  // Shows the trip a look has found.
  const [show, setShow] = useState<(() => void) | null>(null)
  const [asking, setAsking] = useState(false)
  const ownerRef = useRef<HTMLDivElement>(null)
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
        setTrip(null)
        setGone(err instanceof OwnerRequestError && err.status === 410)
      },
    )
    return () => {
      stopped = true
    }
  }, [apiBase, token, tripId])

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

  // The trip takes the place of this screen, which holds an open question. A
  // look sent before a delete can still find the trip's files after it.
  useEffect(() => {
    if (show && !asking && !deleted) show()
  }, [show, asking, deleted])

  const lookAgain = () => {
    setFailure(null)
    setWait('waiting')
    setRound((r) => r + 1)
  }

  // A refusal leaves the looks of an earlier accepted Re-publish running.
  const onPublish = (request: Promise<unknown>) => {
    setFailure(null)
    request.then(lookAgain, (err: unknown) =>
      setFailure(err instanceof Error ? err.message : String(err)),
    )
  }

  // The looks stop with the wait.
  const onDeleted = () => {
    setDeleted(true)
    setFailure(null)
    setWait('idle')
  }

  if (gone && !asking) {
    return (
      <div className="load-error-owner">
        <p role="status">
          This trip was deleted. <HomeLink />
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
        confirmPublish={publishNeedsConfirm(trip)}
        publishBody={publishBody(trip)}
        onPublish={onPublish}
        onDeleted={onDeleted}
        onAsking={setAsking}
      />
      {!deleted && (
        <p className="load-error-status" role="status" data-testid="republish-status">
          {failure ?? (wait === 'waiting' ? WAITING : wait === 'gaveUp' ? GAVE_UP : '')}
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
