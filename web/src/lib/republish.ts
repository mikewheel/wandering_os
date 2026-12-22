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
 * When the page looks for the trip's `data.json` after the API accepts a
 * Re-publish, in milliseconds from the acceptance. The API answers before the
 * publisher runs, and a trip with many photos takes minutes to publish.
 * CloudFront keeps the error for a missing file for 10 s at most, so the
 * looks start a few seconds apart and then spread out. Each look starts on
 * time, whether or not the looks before it have answered.
 */
export const REPUBLISH_LOOK_TIMES_MS: readonly number[] = [
  3_000, 8_000, 15_000, 25_000, 35_000, 50_000, 65_000, 80_000, 100_000, 120_000,
]

/** How long the page looks for the trip: until its last look. */
export const REPUBLISH_WAIT_MS = REPUBLISH_LOOK_TIMES_MS[REPUBLISH_LOOK_TIMES_MS.length - 1]!

/**
 * When the page says the trip has not come back, counted like the looks. The
 * page says so as soon as the last look fails, and at this time when the
 * last look has not answered.
 */
export const REPUBLISH_GIVE_UP_MS = REPUBLISH_WAIT_MS + 10_000
