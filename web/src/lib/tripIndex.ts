/**
 * The footer trip switcher's data source. Two little indexes feed it:
 *
 *   trips/index.json     — maintained by the publishers on every publish
 *                          (services/publisher tripsIndex.ts): {id, name,
 *                          startedAt, endedAt, status, lastEventAt} per trip
 *   fixtures/index.json  — the sample trips committed with the viewer build,
 *                          read on a sample trip's page when no trip is
 *                          published
 *
 * Both are optional; parsing is deliberately defensive (a broken index must
 * never take the footer down) and copies ONLY the fields the switcher needs —
 * nothing else from the wire ever reaches the DOM.
 */

import { tripIdFromPath } from './republish'
import { isEffectivelyLive } from './staleness'

export interface TripLink {
  /** trip base path, e.g. `trips/jp-2026` or `fixtures/sf-live` */
  path: string
  name: string
  status: 'live' | 'archived'
  startedAt?: string
  endedAt?: string | null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

const rows = (json: unknown): unknown[] => {
  const trips = (json as { trips?: unknown } | null)?.trips
  return Array.isArray(trips) ? trips : []
}

/** trips/index.json (published trips) → links under `trips/<id>`. */
export function publishedTripLinks(json: unknown, nowMs: number = Date.now()): TripLink[] {
  return rows(json).flatMap((row) => {
    const { id, name, startedAt, endedAt, status, lastEventAt } = (row ?? {}) as Record<string, unknown>
    const tripId = str(id)
    const tripName = str(name)
    if (!tripId || !tripName) return []
    return [
      {
        path: `trips/${tripId}`,
        name: tripName,
        status: isEffectivelyLive(String(status), str(lastEventAt) ?? str(startedAt), nowMs)
          ? ('live' as const)
          : ('archived' as const),
        ...(str(startedAt) ? { startedAt: startedAt as string } : {}),
        ...(str(endedAt) || endedAt === null ? { endedAt: (endedAt as string) || null } : {}),
      },
    ]
  })
}

/** fixtures/index.json (the sample trips) → links as-is. */
export function fixtureTripLinks(json: unknown): TripLink[] {
  return rows(json).flatMap((row) => {
    const { path, name, status } = (row ?? {}) as Record<string, unknown>
    const tripPath = str(path)
    const tripName = str(name)
    if (!tripPath || !tripName) return []
    return [
      {
        path: tripPath,
        name: tripName,
        status: status === 'live' ? ('live' as const) : ('archived' as const),
      },
    ]
  })
}

async function getJson(url: string, fetchFn: typeof fetch): Promise<unknown> {
  try {
    const response = await fetchFn(url)
    return response.ok ? await response.json() : null
  } catch {
    return null // no connection, or a body that is not JSON
  }
}

/**
 * The trips the footer of the page at `currentTripPath` lists: the published
 * ones. When there is none, as in development, the page of a sample trip
 * lists the sample trips. A published trip's page lists nothing then, as its
 * own trip shows that the index could not be read.
 */
export async function loadTripLinks(
  baseUrl: string,
  currentTripPath: string,
  fetchFn: typeof fetch = fetch,
): Promise<TripLink[]> {
  const published = publishedTripLinks(await getJson(`${baseUrl}trips/index.json`, fetchFn))
  if (published.length > 0 || tripIdFromPath(currentTripPath) !== null) return published
  return fixtureTripLinks(await getJson(`${baseUrl}fixtures/index.json`, fetchFn))
}
