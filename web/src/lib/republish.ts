/**
 * Bringing back a trip from its own page. After Unpublish the trip's files
 * leave the site, so the page shows its load error; for a path that names a
 * trip, that screen offers the owner Re-publish (components/TripLoadError.tsx).
 */

/**
 * The trip a trip path names: `trips/<id>` gives `<id>`. Any other path gives
 * null, such as a fixture (`fixtures/sf-archived`) or a folder inside a trip.
 * `tripPath` is the path as `readConfig` gives it, with no slash at either end.
 */
export function tripIdFromPath(tripPath: string): string | null {
  const match = /^trips\/([^/]+)$/.exec(tripPath)
  return match ? match[1]! : null
}

/**
 * The waits, in milliseconds, between looks for the trip's `data.json` once
 * the API has accepted a Re-publish. The API answers before the publisher
 * runs, and a trip with many photos takes minutes to publish. CloudFront
 * keeps `data.json` for 30 s and a missing file's error for 10 s, so the
 * looks start a few seconds apart and spread out. They add up to two minutes.
 */
export const REPUBLISH_RETRY_DELAYS_MS: readonly number[] = [
  3_000, 5_000, 7_000, 10_000, 10_000, 15_000, 15_000, 15_000, 20_000, 20_000,
]

/** How long the page waits for the trip in all before it says the trip has not come back. */
export const REPUBLISH_WAIT_MS = REPUBLISH_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)

/**
 * The wait before look number `attempt`, counted from 0 and from the end of
 * the look before it. Null once every look is used up.
 */
export function retryDelayMs(attempt: number): number | null {
  return REPUBLISH_RETRY_DELAYS_MS[attempt] ?? null
}
