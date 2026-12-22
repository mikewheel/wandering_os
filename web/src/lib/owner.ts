/**
 * Owner mode gap-fill (PRD §9.4): "+ insert here" between adjacent cards
 * builds a canonical §3.2 note envelope with `createdAt` = the midpoint of the
 * two neighbours and `meta.recalledAt` = now, and POSTs it as the multipart
 * `event` part to `<apiBase>/v1/produce`. The graph-writer's splice path does
 * the rest.
 */

export interface Neighbor {
  t: string
}

export function midpointIso(aIso: string, bIso: string): string {
  const a = Date.parse(aIso)
  const b = Date.parse(bIso)
  if (Number.isNaN(a) || Number.isNaN(b)) throw new Error(`unparseable neighbor time: ${aIso} / ${bIso}`)
  return new Date(Math.round((a + b) / 2)).toISOString()
}

export interface InsertDraft {
  tripId: string
  text: string
  /** Earlier neighbour card. */
  before: Neighbor
  /** Later neighbour card. */
  after: Neighbor
  now: Date
  tzOffsetMin?: number | null
  /** Injectable for deterministic tests. */
  newId?: () => string
}

export interface InsertEnvelope {
  schema: 1
  eventId: string
  type: 'note'
  createdAt: string
  tzOffsetMin: number | null
  tripId: string
  streamSessionId: null
  text: string
  meta: { recalledAt: string }
}

export function buildInsertEnvelope(draft: InsertDraft): InsertEnvelope {
  const newId = draft.newId ?? (() => crypto.randomUUID())
  return {
    schema: 1,
    eventId: newId(),
    type: 'note',
    createdAt: midpointIso(draft.before.t, draft.after.t),
    tzOffsetMin: draft.tzOffsetMin ?? null,
    tripId: draft.tripId,
    streamSessionId: null,
    text: draft.text,
    meta: { recalledAt: draft.now.toISOString() },
  }
}

export interface PostInsertOptions {
  apiBase: string
  token: string
  envelope: InsertEnvelope
  fetchImpl?: typeof fetch
}

// ---------------------------------------------------------------------------
// Trip admin (owner-only trips surface, PUBLISH_TRIGGER_PLAN + UNPUBLISH_PLAN)
// ---------------------------------------------------------------------------

export interface TripAdminOptions {
  apiBase: string
  token: string
  tripId: string
  fetchImpl?: typeof fetch
}

/** The 202 body: `{tripId, status: 'publishing' | 'hidden', …}`. */
export type TripAdminResult = Record<string, unknown>

/**
 * How long a trip request may take, answer included. The API gives up on its
 * side after 30 s, so a request that reached it gets the API's own answer
 * first; this bounds one that the network holds.
 */
export const TRIP_ADMIN_TIMEOUT_MS = 35_000

async function tripAdmin(
  opts: TripAdminOptions,
  method: 'POST' | 'DELETE',
  path: string,
  verb: string,
): Promise<TripAdminResult> {
  const fetchImpl = opts.fetchImpl ?? fetch
  if (!opts.apiBase) {
    throw new Error('No API endpoint configured — set VITE_API_BASE (or ?api=) to enable this.')
  }
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), TRIP_ADMIN_TIMEOUT_MS)
  try {
    let res: Response
    try {
      res = await fetchImpl(`${opts.apiBase.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { Authorization: `Bearer ${opts.token}` },
        signal: deadline.signal,
      })
    } catch {
      throw new Error(
        deadline.signal.aborted
          ? `No answer from the API at ${opts.apiBase} in ${TRIP_ADMIN_TIMEOUT_MS / 1000} s — ` +
              'the request may still have gone through, and trying again is safe.'
          : `Couldn't reach the API at ${opts.apiBase} — nothing changed.`,
      )
    }
    if (!res.ok) {
      let reason = `HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: string }
        if (body && typeof body.error === 'string') reason = body.error
      } catch {
        // non-JSON error body — keep the status line
      }
      throw new Error(`${verb} failed: ${reason}`)
    }
    try {
      return (await res.json()) as TripAdminResult
    } catch {
      return {} // a 202 with no/odd body still succeeded
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fire the final-pass publish from the page (202-only feedback by design —
 * the publisher λ runs minutes of sharp; the page refreshes on the next
 * poll). Also the un-hide verb: publishing a hidden trip brings it back.
 */
export async function requestPublish(opts: TripAdminOptions): Promise<TripAdminResult> {
  return tripAdmin(opts, 'POST', `/v1/trips/${encodeURIComponent(opts.tripId)}/publish`, 'Publish')
}

/**
 * Takedown: hide the trip from the web + MCP (visibility overlay; the page
 * 404s after the CloudFront invalidation). Hide, don't delete — the archive
 * keeps everything and Re-publish undoes it. Capture continues if live.
 */
export async function requestUnpublish(opts: TripAdminOptions): Promise<TripAdminResult> {
  return tripAdmin(opts, 'DELETE', `/v1/trips/${encodeURIComponent(opts.tripId)}`, 'Unpublish')
}

/**
 * POST the envelope. Throws an Error with a human-readable message on any
 * failure — in fixtures/dev mode there is no API behind `apiBase`, and the
 * composer renders that error visibly instead of pretending.
 */
export async function postInsert(opts: PostInsertOptions): Promise<void> {
  const { apiBase, token, envelope } = opts
  const fetchImpl = opts.fetchImpl ?? fetch
  if (!apiBase) {
    throw new Error('No API endpoint configured — set VITE_API_BASE (or ?api=) to enable inserts.')
  }
  const form = new FormData()
  form.append('event', new Blob([JSON.stringify(envelope)], { type: 'application/json' }), 'event.json')

  let res: Response
  try {
    res = await fetchImpl(`${apiBase.replace(/\/+$/, '')}/v1/produce`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    })
  } catch {
    throw new Error(`Couldn't reach the API at ${apiBase} — the note was not saved.`)
  }
  if (!res.ok) {
    let reason = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: string }
      if (body && typeof body.error === 'string') reason = body.error
    } catch {
      // non-JSON error body — keep the status line
    }
    throw new Error(`Insert failed: ${reason}`)
  }
}
