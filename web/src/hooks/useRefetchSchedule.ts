import { useEffect, useRef } from 'react'
import { REFETCH_DELAYS_MS, type OwnerChange } from '../lib/ownerChanges'

/**
 * Fetches data.json again while owner changes wait for the public page: once
 * at each of `REFETCH_DELAYS_MS` after the newest accepted change, and after a
 * Re-publish that the API accepted at `publishedAt`. A newer change or
 * Re-publish starts the schedule over. An empty list without a Re-publish
 * stops it. On an archived trip these are the only fetches after the first.
 *
 * `refetch` gets the time the fetch was planned for. Judging expiry by the
 * later of that time and the clock makes the last fetch settle or expire
 * every change, even when the clock lags the timer.
 */
export function useRefetchSchedule(
  changes: readonly OwnerChange[],
  publishedAt: number | null,
  refetch: (scheduledAt: number) => void,
): void {
  const refetchRef = useRef(refetch)
  refetchRef.current = refetch
  const newest = Math.max(publishedAt ?? Number.NEGATIVE_INFINITY, ...changes.map((change) => change.acceptedAt))

  useEffect(() => {
    if (newest === Number.NEGATIVE_INFINITY) return
    const now = Date.now()
    const timers = REFETCH_DELAYS_MS.map((delay) => newest + delay)
      .filter((at) => at > now)
      .map((at) => setTimeout(() => refetchRef.current(at), at - now))
    return () => timers.forEach((timer) => clearTimeout(timer))
  }, [newest])
}
