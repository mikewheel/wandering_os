/**
 * The owner's requests to the API (PRD §9.4). Each carries the owner token as
 * a bearer header.
 *
 * - Gap-fill: "+ insert here" between adjacent cards builds a canonical §3.2
 *   note envelope with `createdAt` = the midpoint of the two neighbours and
 *   `meta.recalledAt` = now. The graph-writer's splice path does the rest.
 * - Edit and delete: an `event_edit` or `event_delete` that names the changed
 *   event in `meta.targetEventId`. An edit carries a new text, a new time
 *   (`meta.newCreatedAt`), a new place (`meta.place`) or any mix of them, and
 *   leaves out what stays as it is. The page, the map and the AI tools show
 *   the change; the archive keeps the original event. An edit of a stray on
 *   the homepage starts from `GET /v1/events/<id>`, the event's whole
 *   current text.
 * - Delete a trip: a `trip_delete` for an ended trip.
 * - Re-publish and Unpublish: `POST /v1/trips/<id>/publish` and
 *   `DELETE /v1/trips/<id>`.
 * - The trip list: `GET /v1/trips`, every trip with whether friends see it,
 *   for the homepage's list of hidden and held trips, and `GET /v1/trips/<id>`
 *   for one of them.
 *
 * Events go to `<apiBase>/v1/produce` as the multipart field `event`.
 */

import type { LonLat } from './place'

export interface Neighbor {
  t: string
}

export function midpointIso(aIso: string, bIso: string): string {
  const a = Date.parse(aIso)
  const b = Date.parse(bIso)
  if (Number.isNaN(a) || Number.isNaN(b)) throw new Error(`unparseable neighbor time: ${aIso} / ${bIso}`)
  return new Date(Math.round((a + b) / 2)).toISOString()
}

/** Whether an event with the time `iso` goes between two neighbors, or shares the time of one. */
export function goesBetween(iso: string, before: Neighbor, after: Neighbor): boolean {
  const t = Date.parse(iso)
  return Date.parse(before.t) <= t && t <= Date.parse(after.t)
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

/**
 * A change to an event already posted. `createdAt` is `now`, the moment of the
 * change. `tripId` is the event's trip, or null for a stray; the API files the
 * change under the trip it has for the event.
 */
export interface RevisionDraft {
  tripId: string | null
  /** The id of the event to change. */
  targetEventId: string
  now: Date
  /** Injectable for deterministic tests. */
  newId?: () => string
}

/** What an edit gives an event. */
export interface EditFields {
  /** The new text, an empty string to clear it, or null to leave it as it is. */
  text: string | null
  /** The new time, an ISO-8601 instant. Absent leaves the time as it is. */
  t?: string
  /** The new place as `[lon, lat]`, or null to remove the event's own place. Absent leaves the place as it is. */
  place?: LonLat | null
}

export interface EditDraft extends RevisionDraft, EditFields {}

export interface EditEnvelope {
  schema: 1
  eventId: string
  type: 'event_edit'
  createdAt: string
  tzOffsetMin: null
  tripId: string | null
  streamSessionId: null
  /** Null leaves the text as it is. */
  text: string | null
  meta: {
    targetEventId: string
    newCreatedAt?: string
    place?: { lat: number; lon: number } | null
  }
}

export interface DeleteEnvelope {
  schema: 1
  eventId: string
  type: 'event_delete'
  createdAt: string
  tzOffsetMin: null
  tripId: string | null
  streamSessionId: null
  text: null
  meta: { targetEventId: string }
}

/**
 * One `event_edit` with every field the draft changes. The server merges text,
 * time and place separately, newest first, so a field left out keeps a newer
 * change made elsewhere. Throws for a draft that changes nothing, which the
 * API refuses.
 */
export function buildEditEnvelope(draft: EditDraft): EditEnvelope {
  if (draft.text === null && draft.t === undefined && draft.place === undefined) {
    throw new Error('An edit needs a new text, time or place.')
  }
  const newId = draft.newId ?? (() => crypto.randomUUID())
  const place = draft.place
  return {
    schema: 1,
    eventId: newId(),
    type: 'event_edit',
    createdAt: draft.now.toISOString(),
    tzOffsetMin: null,
    tripId: draft.tripId,
    streamSessionId: null,
    text: draft.text,
    meta: {
      targetEventId: draft.targetEventId,
      // The API reads a key that is present, so an unchanged field has none.
      ...(draft.t === undefined ? {} : { newCreatedAt: draft.t }),
      ...(place === undefined ? {} : { place: place === null ? null : { lat: place[1], lon: place[0] } }),
    },
  }
}

export function buildDeleteEnvelope(draft: RevisionDraft): DeleteEnvelope {
  const newId = draft.newId ?? (() => crypto.randomUUID())
  return {
    schema: 1,
    eventId: newId(),
    type: 'event_delete',
    createdAt: draft.now.toISOString(),
    tzOffsetMin: null,
    tripId: draft.tripId,
    streamSessionId: null,
    text: null,
    meta: { targetEventId: draft.targetEventId },
  }
}

/** Minutes east of UTC on this device at `at`, the envelope's `tzOffsetMin`. */
export const browserOffsetMin = (at: Date): number => 0 - at.getTimezoneOffset()

export interface TripDeleteDraft {
  tripId: string
  now: Date
  /** Injectable for deterministic tests. */
  newId?: () => string
}

export interface TripDeleteEnvelope {
  schema: 1
  eventId: string
  type: 'trip_delete'
  createdAt: string
  tzOffsetMin: number
  tripId: string
  streamSessionId: null
  text: null
  meta: Record<string, never>
}

/**
 * The event that removes a whole trip from the graph, the published pages, the
 * homepage and the MCP server. The archive keeps the trip's events, and no
 * request undoes it.
 */
export function buildTripDeleteEnvelope(draft: TripDeleteDraft): TripDeleteEnvelope {
  const newId = draft.newId ?? (() => crypto.randomUUID())
  return {
    schema: 1,
    eventId: newId(),
    type: 'trip_delete',
    createdAt: draft.now.toISOString(),
    tzOffsetMin: browserOffsetMin(draft.now),
    tripId: draft.tripId,
    streamSessionId: null,
    text: null,
    meta: {},
  }
}

export type OwnerEnvelope = InsertEnvelope | EditEnvelope | DeleteEnvelope | TripDeleteEnvelope

/**
 * How long an owner request may take, answer included. The API gives up on its
 * side after 30 s, so a request that reached it gets the API's own answer
 * first; this bounds one that the network holds.
 */
export const OWNER_REQUEST_TIMEOUT_MS = 35_000

/**
 * The longest event sent with `keepalive`, in bytes. A browser refuses such a
 * request when the bodies that the page has in flight would add up to more
 * than 64 KiB. Two events of this length fit, with the form around each.
 */
const KEEPALIVE_MAX_BYTES = 32_000

interface OwnerRequestOptions {
  apiBase: string
  token: string
  fetchImpl?: typeof fetch
}

/** An answer to an owner request that is not 2xx. `status` is its HTTP status. */
export class OwnerRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'OwnerRequestError'
    this.status = status
  }
}

/** What a page shows of a failure. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * Whether the API can have carried out a request that failed: its answer was
 * lost, or the server failed on the way. A request that was never sent, as on a
 * page without an API address, counts too.
 */
export const canHaveGoneThrough = (err: unknown): boolean => !(err instanceof OwnerRequestError) || err.status >= 500

/** Whether the API refused a request because its trip was deleted. */
export const saysTripDeleted = (err: unknown): boolean => err instanceof OwnerRequestError && err.status === 410

/**
 * A failure's message with what the action was about after its name, for a
 * page that shows it apart from the question: "Delete of the trip failed: …".
 */
export const failureOf = (message: string, action: string, target: string): string =>
  message.startsWith(action)
    ? `${action} of ${target}${message.slice(action.length)}`
    : `${action} of ${target}: ${message}`

/** The origin of a full URL, or null for a path. */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

/**
 * The full address of an owner request, or null when it leaves the origin
 * that `apiBase` names: the base's own for a full URL, the page's for a path.
 * A base without a scheme, such as `//host` or `/\host`, can name another
 * host, and the request carries the owner token.
 */
function requestUrl(apiBase: string, path: string): string | null {
  try {
    const url = new URL(`${apiBase.replace(/\/+$/, '')}${path}`, location.href)
    return url.origin === (originOf(apiBase) ?? location.origin) ? url.href : null
  } catch {
    return null
  }
}

/** What the page says after "failed:" about an answer that is not 2xx. `reason` is the API's own, else the status. */
type Advice = (status: number, reason: string) => string

/** Says where to fix a token the API refuses. */
const tokenAdvice: Advice = (status, reason) =>
  status === 401 || status === 403 ? `${reason}. Check the owner token in the gear menu.` : reason

/**
 * Sends one request with the owner token, to the origin `apiBase` names, and
 * returns the JSON body of the answer. A failure throws an Error with a
 * message for the page. Once the request has gone out the message starts with
 * `action`, as the page can show it apart from the button that was pressed.
 * An answer that is not 2xx throws an `OwnerRequestError`, worded by
 * `advice`. No message carries the token.
 *
 * With `keepalive` the browser goes on with the request when the page is left
 * or reloaded. The requests that change something have it: the owner can close
 * their dialog and follow a link while they run.
 */
async function ownerRequest(
  opts: OwnerRequestOptions,
  path: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; body?: FormData; cache?: RequestCache; keepalive?: boolean },
  action: string,
  advice: Advice = (_status, reason) => reason,
): Promise<Record<string, unknown>> {
  const fetchImpl = opts.fetchImpl ?? fetch
  if (!opts.apiBase) {
    throw new Error('No API endpoint configured — set VITE_API_BASE (or ?api=) to enable this.')
  }
  const url = requestUrl(opts.apiBase, path)
  if (url === null) {
    throw new Error('The API address must be a full URL or a path on this site — set VITE_API_BASE (or ?api=) to one.')
  }
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), OWNER_REQUEST_TIMEOUT_MS)
  try {
    let res: Response
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: { Authorization: `Bearer ${opts.token}` },
        signal: deadline.signal,
      })
    } catch {
      // fetch also rejects when the connection drops after the request went
      // out, so the API may have stored it.
      throw new Error(
        deadline.signal.aborted
          ? `${action}: no answer from the API at ${opts.apiBase} in ${OWNER_REQUEST_TIMEOUT_MS / 1000} s — ` +
              'the request may still have gone through, and trying again is safe.'
          : `${action}: couldn't reach the API at ${opts.apiBase} — if the request got through, trying again is safe.`,
      )
    }
    if (!res.ok) {
      let reason = `HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: unknown } | null
        if (body && typeof body.error === 'string') reason = body.error
      } catch {
        // non-JSON error body — keep the status line
      }
      throw new OwnerRequestError(`${action} failed: ${advice(res.status, reason)}`, res.status)
    }
    try {
      const body: unknown = await res.json()
      return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    } catch {
      return {} // a 2xx with no/odd body still succeeded
    }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Events: POST /v1/produce
// ---------------------------------------------------------------------------

export interface PostEventOptions {
  apiBase: string
  token: string
  envelope: OwnerEnvelope
  fetchImpl?: typeof fetch
}

/** The `202` answer to one event. `duplicate` is true when the API already had this `eventId`. */
export interface ProduceResult {
  eventId?: string
  duplicate?: boolean
  seq?: string
}

const VERBS: Record<OwnerEnvelope['type'], string> = {
  note: 'Insert',
  event_edit: 'Edit',
  event_delete: 'Delete',
  trip_delete: 'Delete',
}

/**
 * POST the envelope as the multipart field `event`. It has to be a string: the
 * browser gives a Blob a file name, and the API takes a part with a file name
 * for an attachment and refuses the request. The API answers a repeated
 * `eventId` as a duplicate, so sending the same envelope again after a
 * failure is safe. Throws an Error with a human-readable message on any
 * failure — in fixtures/dev mode there is no API behind `apiBase`, and the
 * dialogs render that error visibly instead of pretending.
 */
export async function postEvent(opts: PostEventOptions): Promise<ProduceResult> {
  const event = JSON.stringify(opts.envelope)
  const form = new FormData()
  form.append('event', event)
  return ownerRequest(
    opts,
    '/v1/produce',
    { method: 'POST', body: form, keepalive: new Blob([event]).size <= KEEPALIVE_MAX_BYTES },
    VERBS[opts.envelope.type],
    // The produce function's own 500 text mentions an outbox, which the page does not have.
    (status, reason) =>
      status >= 500 ? `HTTP ${status} from the server. Trying again is safe.` : tokenAdvice(status, reason),
  )
}

export interface PostInsertOptions extends PostEventOptions {
  envelope: InsertEnvelope
}

/** POST a gap-fill note; see `postEvent`. */
export async function postInsert(opts: PostInsertOptions): Promise<ProduceResult> {
  return postEvent(opts)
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

async function tripAdmin(
  opts: TripAdminOptions,
  method: 'POST' | 'DELETE',
  path: string,
  verb: string,
): Promise<TripAdminResult> {
  return ownerRequest(opts, path, { method, keepalive: true }, verb)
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

// ---------------------------------------------------------------------------
// The trip list: GET /v1/trips
// ---------------------------------------------------------------------------

/** One trip of `GET /v1/trips`, as services/api sends it. */
export interface OwnerTrip {
  tripId: string
  name: string
  startedAt: string
  endedAt: string | null
  status: 'live' | 'archived'
  /** Why friends do not see the trip, or null when they do. */
  withheld: 'hidden' | 'held' | null
  /** When a Re-publish released the trip's hold. */
  holdReleasedAt: string | null
}

export interface RequestTripsOptions {
  apiBase: string
  token: string
  fetchImpl?: typeof fetch
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** A row of the list, or null for one without an id or a start, or that leaves open whether friends see the trip. */
function ownerTripOf(row: unknown): OwnerTrip | null {
  if (row === null || typeof row !== 'object') return null
  const { tripId, name, startedAt, endedAt, status, withheld, holdReleasedAt } = row as Record<string, unknown>
  if (typeof tripId !== 'string' || typeof startedAt !== 'string') return null
  // The API can withhold a trip for a reason that it has gained since this build.
  if (withheld !== null && withheld !== 'hidden' && withheld !== 'held') return null
  return {
    tripId,
    name: typeof name === 'string' ? name : tripId,
    startedAt,
    endedAt: textOrNull(endedAt),
    status: status === 'live' ? 'live' : 'archived',
    withheld,
    holdReleasedAt: textOrNull(holdReleasedAt),
  }
}

/**
 * Every trip the ledger holds, newest first, with whether friends see it. A
 * trip for which the answer does not say so is left out. The browser cache is
 * skipped, so a list asked for again shows the API's answer of the moment. A
 * refused token rejects with an `OwnerRequestError` whose status is 401 or 403.
 */
export async function requestTrips(opts: RequestTripsOptions): Promise<OwnerTrip[]> {
  const body = await ownerRequest(opts, '/v1/trips', { method: 'GET', cache: 'no-store' }, 'Trip list', tokenAdvice)
  if (!Array.isArray(body.trips)) throw new Error('Trip list failed: the API sent no list of trips')
  return body.trips.flatMap((row: unknown) => ownerTripOf(row) ?? [])
}

/**
 * Whether the trip has ended, which is when the website offers to delete it.
 * The phone goes on capturing into a live trip, including one held until it
 * ends, so such a trip is ended on the phone before it is deleted.
 */
export const tripHasEnded = (trip: OwnerTrip): boolean => trip.status === 'archived' && trip.withheld !== 'held'

/** What the question before Re-publish says publishing does. Null is a trip that the page knows nothing about. */
export function publishBody(trip: Pick<OwnerTrip, 'status' | 'withheld'> | null): string {
  if (trip === null) return 'It will show on the site at once, even if it is still live.'
  if (trip.withheld === 'held') {
    return 'It is held until it ends. Publishing shows it on the site now, while it is live, and the hold cannot be put back.'
  }
  return trip.status === 'live' ? 'It will show on the site while it is live.' : 'It will show on the site.'
}

/**
 * One trip as `GET /v1/trips/<id>` gives it, past the browser cache. A refusal
 * rejects with an `OwnerRequestError` that carries its status: 404 for a trip
 * the ledger does not have, 410 for a deleted one. An answer that does not
 * say whether friends see the trip rejects too, so that no trip counts as
 * public without the API's word.
 */
export async function requestTrip(opts: TripAdminOptions): Promise<OwnerTrip> {
  const body = await ownerRequest(
    opts,
    `/v1/trips/${encodeURIComponent(opts.tripId)}`,
    { method: 'GET', cache: 'no-store' },
    'Reading the trip',
  )
  const trip = ownerTripOf(body)
  if (!trip) throw new Error('Reading the trip failed: the API sent no trip')
  return trip
}

// ---------------------------------------------------------------------------
// One event: GET /v1/events/<id>
// ---------------------------------------------------------------------------

/** What the editor of a stray reads of the event that services/api sends, which also has its time and place. */
export interface OwnerEvent {
  eventId: string
  tripId: string | null
  type: string
  /** The newest edit's text, else the captured one; null for a deleted event or one without text. */
  text: string | null
  /** True when `text` comes from an edit. */
  edited: boolean
  deleted: boolean
}

export interface RequestEventOptions {
  apiBase: string
  token: string
  eventId: string
  fetchImpl?: typeof fetch
}

/** The answer's fields named above, or null when one is missing or of another type. */
function ownerEventOf(body: Record<string, unknown>): OwnerEvent | null {
  const { eventId, tripId, type, text, edited, deleted } = body
  if (typeof eventId !== 'string' || typeof type !== 'string') return null
  if (tripId !== null && typeof tripId !== 'string') return null
  if (text !== null && typeof text !== 'string') return null
  if (typeof edited !== 'boolean' || typeof deleted !== 'boolean') return null
  return { eventId, tripId, type, text, edited, deleted }
}

/**
 * The event's whole current text, which the editor starts from: the homepage
 * atlas keeps only an excerpt of a stray's text. The browser cache is
 * skipped, so an edit saved a moment ago shows.
 */
export async function requestEvent(opts: RequestEventOptions): Promise<OwnerEvent> {
  const body = await ownerRequest(
    opts,
    `/v1/events/${encodeURIComponent(opts.eventId)}`,
    { method: 'GET', cache: 'no-store' },
    'Loading the text',
    // the archiver stores an event seconds after the API accepts it
    (status, reason) => (status === 409 ? `${reason}. Try again in a minute.` : tokenAdvice(status, reason)),
  )
  const event = ownerEventOf(body)
  if (!event) throw new Error('Loading the text failed: the API sent no event')
  return event
}
