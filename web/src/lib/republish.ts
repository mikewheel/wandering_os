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
