import { useEffect, useRef } from 'react'
import { REFETCH_DELAYS_MS, type OwnerChange } from '../lib/ownerChanges'

/**
 * Fetches the page's file again while owner changes wait for it: once at each
 * of `REFETCH_DELAYS_MS` after the newest accepted change or the newest of
 * `alsoAfter`, the times of what else can change the file: a Re-publish, or a
 * request whose answer was lost. A newer one starts the schedule over. An
 * empty list without such a time stops it. On an archived trip these are the
 * only fetches after the first.
 *
 * `refetch` gets the time the fetch was planned for. Judging expiry by the
 * later of that time and the clock makes the last fetch settle or expire
 * every change, even when the clock lags the timer.
 */
export function useRefetchSchedule(
  changes: readonly OwnerChange[],
  alsoAfter: readonly (number | null)[],
  refetch: (scheduledAt: number) => void,
): void {
  const refetchRef = useRef(refetch)
  refetchRef.current = refetch
  // -Infinity when there is none.
  const newest = Math.max(...changes.map((change) => change.acceptedAt), ...alsoAfter.filter((at) => at !== null))

  useEffect(() => {
    if (newest === Number.NEGATIVE_INFINITY) return
    const now = Date.now()
    const timers = REFETCH_DELAYS_MS.map((delay) => newest + delay)
      .filter((at) => at > now)
      .map((at) => setTimeout(() => refetchRef.current(at), at - now))
    return () => timers.forEach((timer) => clearTimeout(timer))
  }, [newest])
}
