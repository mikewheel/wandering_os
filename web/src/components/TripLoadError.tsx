import { useEffect, useRef, useState, type ReactNode } from 'react'
import { REPUBLISH_WAIT_MS, retryDelayMs } from '../lib/republish'
import { loadOwnerToken, OwnerGear, storeOwnerToken, TripAdminActions } from './OwnerMode'

const OWNER_TEXT =
  'If you unpublished this trip, Re-publish brings it back. It also publishes a trip that has no page yet.'
const WAITING = 'Re-publish accepted. The trip shows here as soon as its page is ready.'
const GAVE_UP =
  `The trip has not come back after ${Math.round(REPUBLISH_WAIT_MS / 60_000)} minutes. ` +
  'A trip with many photos can take longer to publish.'

export interface TripLoadErrorProps {
  /** The trip the page's path names. */
  tripId: string
  /** API base for owner actions; empty when none is configured. */
  apiBase: string
  /**
   * Loads the trip again and shows it in place of this screen. Rejects while
   * the trip's data is missing.
   */
  reload: () => Promise<void>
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
 *   the trip. Once the API accepts it, the screen looks for the trip on the
 *   schedule in `lib/republish.ts` and calls `reload`, which shows the trip.
 *   When the schedule runs out, the button becomes Try again, which sends
 *   Re-publish again and starts the looks over.
 *
 * The screen reads the same for a hidden trip as for one that does not
 * exist, so it tells a visitor nothing about the trip. Unpublish is left
 * out: a page that failed to load belongs to a trip that is hidden already,
 * or to one the owner cannot see.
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
        <OwnerGear token={token} onToken={onToken} hint="Unlocks Re-publish for this trip." />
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
  reload: () => Promise<void>
}

/** Re-publish, then the wait for the trip, told in a polite status line. */
function OwnerRepublish({ tripId, apiBase, token, reload }: OwnerRepublishProps) {
  const [wait, setWait] = useState<'idle' | 'waiting' | 'gaveUp'>('idle')
  // Counts accepted Re-publishes: each one starts the looks over.
  const [round, setRound] = useState(0)
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  useEffect(() => {
    if (wait !== 'waiting') return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const lookAfterWait = (attempt: number) => {
      const delay = retryDelayMs(attempt)
      if (delay === null) {
        setWait('gaveUp')
        return
      }
      timer = setTimeout(async () => {
        try {
          await reloadRef.current() // shows the trip in place of this screen
        } catch {
          if (!stopped) lookAfterWait(attempt + 1)
        }
      }, delay)
    }
    lookAfterWait(0)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [wait, round])

  return (
    <div className="load-error-owner">
      <p>{OWNER_TEXT}</p>
      <TripAdminActions
        tripId={tripId}
        apiBase={apiBase}
        token={token}
        offerUnpublish={false}
        publishLabel={wait === 'gaveUp' ? 'Try again' : 'Re-publish'}
        onPublished={() => {
          setWait('waiting')
          setRound((r) => r + 1)
        }}
      />
      <p className="load-error-status" role="status" data-testid="republish-status">
        {wait === 'waiting' ? WAITING : wait === 'gaveUp' ? GAVE_UP : ''}
      </p>
    </div>
  )
}
