/**
 * The footer trip switcher's data source. Two little indexes feed it:
 *
 *   trips/index.json     — maintained by the publishers on every publish
 *                          (services/publisher tripsIndex.ts): {id, name,
 *                          startedAt, endedAt, status, lastEventAt} per trip
 *   fixtures/index.json  — committed with the viewer build for dev/demo
 *
 * Both are optional; parsing is deliberately defensive (a broken index must
 * never take the footer down) and copies ONLY the fields the switcher needs —
 * nothing else from the wire ever reaches the DOM.
 */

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

/** fixtures/index.json (committed demo trips) → links as-is. */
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

/** Concatenate, first occurrence of a path wins (published before fixtures). */
export function mergeTripLinks(...lists: TripLink[][]): TripLink[] {
  const seen = new Set<string>()
  return lists.flat().filter((link) => {
    if (seen.has(link.path)) return false
    seen.add(link.path)
    return true
  })
}

async function getJson(url: string, fetchFn: typeof fetch): Promise<unknown> {
  try {
    const response = await fetchFn(url)
    return response.ok ? await response.json() : null
  } catch {
    return null // offline/dev without an index — the switcher just stays empty
  }
}

/** Fetch both indexes relative to `baseUrl` and merge, published trips first. */
export async function loadTripLinks(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<TripLink[]> {
  const [published, fixtures] = await Promise.all([
    getJson(`${baseUrl}trips/index.json`, fetchFn),
    getJson(`${baseUrl}fixtures/index.json`, fetchFn),
  ])
  return mergeTripLinks(publishedTripLinks(published), fixtureTripLinks(fixtures))
}
