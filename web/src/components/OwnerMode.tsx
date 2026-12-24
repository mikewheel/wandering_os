import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useDialogRequest, type DialogHost } from '../hooks/useDialogRequest'
import { useMounted } from '../hooks/useMounted'
import { homeHref } from '../lib/atlas'
import { focusHolder, nothingHasFocus, type FocusHolder } from '../lib/focusTrap'
import { formatTime } from '../lib/format'
import {
  buildInsertEnvelope,
  buildTripDeleteEnvelope,
  failureOf,
  messageOf,
  midpointIso,
  postEvent,
  postInsert,
  publishBody,
  requestPublish,
  requestTrip,
  requestUnpublish,
  saysTripDeleted,
  tripHasEnded,
  type InsertEnvelope,
  type OwnerTrip,
  type TripDeleteEnvelope,
} from '../lib/owner'
import type { OwnerChange } from '../lib/ownerChanges'
import type { Ev } from '../types'
import { ConfirmDialog, ignoreRepeat } from './ConfirmDialog'
import { Dialog } from './Dialog'

export const OWNER_TOKEN_KEY = 'wos.ownerToken'

export function loadOwnerToken(): string | null {
  try {
    return localStorage.getItem(OWNER_TOKEN_KEY)
  } catch {
    return null
  }
}

export function storeOwnerToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(OWNER_TOKEN_KEY, token)
    else localStorage.removeItem(OWNER_TOKEN_KEY)
  } catch {
    // private mode etc. — owner mode just won't persist
  }
}

/** What the owner can do with a trip here. */
export type TripAction = 'publish' | 'unpublish' | 'delete'

/** The name each action goes by in a failure's message, and what its button and the page say while its request runs. */
export const TRIP_ACTIONS: Record<TripAction, { name: string; running: string; runningOnPage: string }> = {
  publish: { name: 'Publish', running: 'Publishing…', runningOnPage: 'Publishing the trip…' },
  unpublish: { name: 'Unpublish', running: 'Hiding…', runningOnPage: 'Hiding the trip…' },
  delete: { name: 'Delete', running: 'Deleting…', runningOnPage: 'Deleting the trip…' },
}
/** The same for the check before a Re-publish. */
const CHECK = { running: 'Checking…', runningOnPage: 'Checking whether friends see the trip…' }

/**
 * What a press on Re-publish leads to: the publish, for a trip that friends
 * see; the question before it; or neither, as the trip is deleted.
 */
export type PublishCheck = 'publish' | 'ask' | 'gone'

/** What a status is about: a request that runs, something the owner has to know or do, or news that all went well. */
export type StatusKind = 'running' | 'alert' | 'news'

export interface TripAdminActionsProps {
  tripId: string
  /** The trip's name, which the confirmations name. */
  tripName?: string
  /** The trip's dates, which the confirmations give under its name: two trips can share a name. */
  tripDates?: string
  apiBase: string
  token: string
  /** Offer Unpublish beside Re-publish. Defaults to true. */
  offerUnpublish?: boolean
  /**
   * Whether Re-publish asks first: `true` for a trip that friends may not
   * see, or a check that each press waits for.
   */
  confirmPublish: true | (() => Promise<PublishCheck>)
  /** What that question says publishing does. */
  publishBody: string
  /**
   * Whether the trip has ended. A trip that has ended gets Delete; a trip
   * that is live or held until it ends gets a line saying to end it on the
   * phone first. Left out, the row offers neither.
   */
  ended?: boolean
  /** The Delete button's text. Defaults to "Delete trip…". */
  deleteLabel?: string
  /**
   * Gets each request as it is sent. The page shows how the request went,
   * and the actions show no note for it.
   */
  onRequest?: (action: TripAction, request: Promise<unknown>) => void
  /** The API accepted a Re-publish. */
  onPublished?: () => void
  /** The API accepted the trip_delete. */
  onDeleted?: () => void
  /** The API refused a request because the trip was deleted before. */
  onGone?: () => void
  /**
   * One of the questions has opened, or has closed and its request has
   * settled. The page would take the question away with the actions, and the
   * outcome, so a page that redraws itself waits for this.
   */
  onAsking?: (asking: boolean) => void
  /**
   * Gets what the actions have to say, for a page that does not show them
   * now: which request is running, and how the last one went. Empty once
   * there is nothing to say, or the actions say it themselves again.
   */
  onStatus?: (status: string, kind: StatusKind) => void
  /** Id of the element that names the trip, for a page that lists several. */
  describedBy?: string
}

const DELETE_TRIP_NOTE =
  'Its page, its homepage entry and its answers in MCP go. The private archive keeps its events. ' +
  'This cannot be undone.'
const DELETED_NOTE = "Deleted. The trip's page and its homepage entry go within a minute."
export const DELETED_BEFORE_NOTE = 'This trip was deleted.'
const NOT_ASKED_NOTE =
  'Not published yet. Friends may not see this trip now, so Re-publish in the gear menu asks first. Press it again.'
/** How long the note about an accepted request stays. */
const NOTE_MS = 8_000

/**
 * Owner trip admin (PUBLISH_TRIGGER_PLAN step 3 + UNPUBLISH_PLAN step 5):
 * Re-publish fires the final pass from the page (and un-hides a taken-down
 * trip); Unpublish hides the trip from the web + MCP after a confirmation.
 * Surfaces in the in-app Blog tab automatically (§4.7) — zero Swift. The
 * load-error screen of a trip page offers Re-publish and, once the API says
 * the trip has ended, Delete trip…; Unpublish stays on the trip page. That
 * screen and the homepage's list report each request they get through
 * `onRequest`.
 *
 * - Re-publish of a trip that friends do not see asks first: it shows them
 *   the trip, and ends a hold for good. The page decides (`confirmPublish`),
 *   and an Unpublish sent from here asks too, even one that failed, which can
 *   be after it hid the trip. The button can lie under the Cancel of another
 *   question, where the second tap of a double-tap lands.
 * - A page can have each press check first. The question then opens only
 *   while the buttons are on the screen and the focus is on them or nowhere,
 *   as the owner may have gone on to something else. Otherwise a note says
 *   that nothing was published.
 * - Delete, for a trip that has ended, sends a `trip_delete` after a
 *   confirmation. The envelope is built once, so a retry reaches the API as
 *   a duplicate. Once the API accepts it, the row says so and links to the
 *   homepage in place of its buttons.
 * - A question can be closed while its request runs. The button it came from
 *   then says what is running, and no button takes a press until the answer
 *   is in: what the trip ends up as would depend on which of two requests
 *   the API handles last. A note says how it went, and the note about a
 *   failure stays until the next request.
 *
 * The actions remember what they sent for as long as they are mounted, and
 * a parent gives each trip a `key` of its own.
 *
 * The confirmations are in-page `ConfirmDialog`s. The Blog tab's web view
 * answers the browser's own confirm, alert and prompt boxes without showing
 * them, so a native confirm there always means Cancel.
 */
export function TripAdminActions({
  tripId,
  tripName,
  tripDates,
  apiBase,
  token,
  offerUnpublish = true,
  ended,
  deleteLabel = 'Delete trip…',
  confirmPublish,
  publishBody,
  onRequest,
  onPublished,
  onDeleted,
  onGone,
  onAsking,
  onStatus,
  describedBy,
}: TripAdminActionsProps) {
  // The action whose question is open, or was closed while its request runs (`left`).
  const [asked, setAsked] = useState<TripAction | null>(null)
  const [left, setLeft] = useState(false)
  // What runs without a question: the check before a Re-publish, or the Re-publish after it.
  const [direct, setDirect] = useState<'check' | 'publish' | null>(null)
  // The API accepted a delete, when `held` had the focus.
  const [deleted, setDeleted] = useState<{ held: FocusHolder } | null>(null)
  // An Unpublish was sent, and the trip may be hidden, until the API accepts a Re-publish.
  const [unpublished, setUnpublished] = useState(false)
  // `stays` until the next request, for what the owner has to know.
  const [note, setNote] = useState<{ text: string; stays: boolean } | null>(null)
  // The `trip_delete`, built on the first confirmed delete and sent again by
  // each retry, so the API reads a retry as a duplicate.
  const deleteEnvelopeRef = useRef<TripDeleteEnvelope | null>(null)
  // A second press can come before the render that shows the first.
  const directRef = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const mountedRef = useMounted()

  const running = direct ? 'publish' : left ? asked : null
  const progress = direct === 'check' ? CHECK : running && TRIP_ACTIONS[running]

  // Transient status: linger long enough to read, then get out of the way.
  useEffect(() => {
    if (!note || note.stays) return
    const id = setTimeout(() => setNote(null), NOTE_MS)
    return () => clearTimeout(id)
  }, [note])

  const asking = asked !== null
  const onAskingRef = useRef(onAsking)
  onAskingRef.current = onAsking
  useEffect(() => {
    if (!asking) return
    onAskingRef.current?.(true)
    return () => onAskingRef.current?.(false)
  }, [asking])

  const status: [string, StatusKind] = deleted
    ? [DELETED_NOTE, 'news']
    : progress
      ? [progress.runningOnPage, 'running']
      : [note?.text ?? '', note?.stays ? 'alert' : 'news']
  usePageStatus(onStatus, ...status)

  /** Sends a request, which the page hears of, and waits for the answer. The caller shows a rejection. */
  const send = async (action: TripAction, request: Promise<unknown>) => {
    setNote(null)
    onRequest?.(action, request)
    try {
      await request
    } catch (err) {
      if (saysTripDeleted(err)) onGone?.()
      throw err
    }
  }
  /** The note about a request. A page that hears of the requests shows its own. */
  const say = (text: string, stays = false) => {
    if (!onRequest) setNote({ text, stays })
  }
  // The page can say it beside what became of the owner's changes to the events, where "Delete failed" is unclear.
  const sayFailed = (action: TripAction, message: string) =>
    say(action === 'delete' ? failureOf(message, TRIP_ACTIONS.delete.name, 'the trip') : message, true)

  const sendPublish = async () => {
    await send('publish', requestPublish({ apiBase, token, tripId }))
    setUnpublished(false)
    say('Publishing… the page refreshes shortly.')
    onPublished?.()
  }

  /** The owner has closed the panel that holds the actions, or has gone on to another control. */
  const movedOn = () => {
    const row = rowRef.current
    return !row || row.closest('[hidden]') !== null || !(nothingHasFocus() || focusHolder(row) === 'part')
  }

  const republish = async () => {
    // An Unpublish sent from here can still take effect after a check.
    if (confirmPublish === true || unpublished) {
      setAsked('publish')
      return
    }
    if (directRef.current) return
    directRef.current = true
    setNote(null)
    setDirect('check')
    const answer = await confirmPublish()
    // A sign-out takes the actions away.
    if (!mountedRef.current) return
    if (answer === 'publish') {
      setDirect('publish')
      await sendPublish().catch((err: unknown) => sayFailed('publish', messageOf(err)))
    } else if (answer === 'ask') {
      if (movedOn()) say(NOT_ASKED_NOTE, true)
      else setAsked('publish')
    }
    directRef.current = false
    setDirect(null)
  }

  const unpublish = async () => {
    setUnpublished(true)
    await send('unpublish', requestUnpublish({ apiBase, token, tripId }))
    say('Unpublished — hidden from the web and MCP. Re-publish brings it back.')
  }

  const deleteTrip = async () => {
    deleteEnvelopeRef.current ??= buildTripDeleteEnvelope({ tripId, now: new Date() })
    await send('delete', postEvent({ apiBase, token, envelope: deleteEnvelopeRef.current }))
    setDeleted({ held: focusHolder(rowRef.current) })
    onDeleted?.()
  }

  const close = () => {
    setAsked(null)
    setLeft(false)
  }
  const question = {
    hidden: left,
    onClose: close,
    onLeave: () => setLeft(true),
    onFail: (message: string) => {
      close()
      if (asked) sayFailed(asked, message)
    },
  }

  /** `aria-disabled` while a request runs, as `disabled` would drop the focus that a closed question gives back. */
  const button = (action: TripAction, label: string, press: () => void, className?: string) => (
    <button
      type="button"
      className={className}
      aria-disabled={running !== null || undefined}
      aria-describedby={describedBy}
      onClick={(e) => {
        // Safari does not focus a clicked button; a question returns focus to it.
        e.currentTarget.focus()
        if (running === null) press()
      }}
    >
      {progress && running === action ? progress.running : label}
    </button>
  )
  const ask = (action: TripAction) => () => setAsked(action)
  const name = tripName ?? 'this trip'

  return (
    <div ref={rowRef} className="owner-trip-admin">
      {deleted && !asking ? (
        <p className="owner-hint" role="status">
          <DeletedTripNote text={DELETED_NOTE} held={deleted.held} />
        </p>
      ) : (
        <>
          <div className="owner-panel-row" onKeyDown={ignoreRepeat}>
            {button('publish', 'Re-publish', () => void republish())}
            {offerUnpublish && button('unpublish', 'Unpublish', ask('unpublish'))}
            {ended === true && button('delete', deleteLabel, ask('delete'), 'owner-btn-danger')}
          </div>
          {ended === false && <p className="owner-hint">To delete this trip, end it on the phone first.</p>}
          {note && (
            <p className="owner-hint" role="status">
              {note.text}
            </p>
          )}
        </>
      )}
      {asked === 'publish' && (
        <ConfirmDialog
          title={`Publish ${name} now?`}
          subject={tripDates}
          body={publishBody}
          confirmLabel="Publish now"
          busyLabel={TRIP_ACTIONS.publish.running}
          onConfirm={sendPublish}
          {...question}
        />
      )}
      {asked === 'unpublish' && (
        <ConfirmDialog
          title="Unpublish this trip?"
          body="Hides the trip from the website and MCP. Re-publish brings it back."
          confirmLabel="Unpublish"
          busyLabel={TRIP_ACTIONS.unpublish.running}
          onConfirm={unpublish}
          {...question}
        />
      )}
      {asked === 'delete' && (
        <ConfirmDialog
          title={`Delete ${name}?`}
          subject={tripDates}
          body={DELETE_TRIP_NOTE}
          confirmLabel="Delete trip"
          busyLabel={TRIP_ACTIONS.delete.running}
          onConfirm={deleteTrip}
          {...question}
        />
      )}
    </div>
  )
}

/** Hands the page a status to show, for as long as it takes one and the status stands. */
function usePageStatus(onStatus: TripAdminActionsProps['onStatus'], status: string, kind: StatusKind): void {
  useEffect(() => {
    if (!onStatus || status === '') return
    onStatus(status, kind)
    return () => onStatus('', 'news')
  }, [onStatus, status, kind])
}

/**
 * Stands in for the buttons of a trip that is deleted: `text`, and a link to
 * the homepage. The link takes the focus that a button or a question over the
 * buttons had (`held`), unless the owner has moved it since. The page scrolls
 * to the link only from a question, as the owner can have scrolled on after
 * they closed one.
 */
export function DeletedTripNote({ text, held }: { text: string; held: FocusHolder }) {
  const linkRef = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (held && nothingHasFocus()) linkRef.current?.focus({ preventScroll: held === 'part' })
    // Once: the note mounts when the buttons leave.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <>
      {text}{' '}
      <a ref={linkRef} className="home-link" href={homeHref(location.search, import.meta.env.BASE_URL)}>
        Go to the homepage
      </a>
    </>
  )
}

/** How long a press on Re-publish waits to hear about the trip. A cold API takes up to 3 s. */
const CHECK_WAIT_MS = 5_000

interface GearTripActionsProps {
  tripId: string
  tripName?: string
  /** Whether the trip has ended, as the page has it. The API's answer goes before it. */
  ended?: boolean
  apiBase: string
  token: string
  /** The panel is open. */
  open: boolean
  /** The API accepted a Re-publish. */
  onPublished?: () => void
  /** The trip is deleted: the API accepted the delete, or says that it was deleted before. */
  onDeleted?: () => void
  /** Gets what the actions have to say while the panel is closed (`onStatus` of `TripAdminActions`). */
  onStatus?: TripAdminActionsProps['onStatus']
}

/**
 * The trip's actions in the gear panel. The page got the trip's public files,
 * and the owner can have hidden or deleted the trip since, on another device
 * or in another tab. So the gear asks the API about the trip:
 *
 * - As the panel opens, for whether the trip has ended.
 * - At each press on Re-publish, which publishes at once only if friends see
 *   the trip now. It asks first for any other trip, and when no answer comes
 *   within `CHECK_WAIT_MS`. The question says what publishing does to the
 *   trip as the newest answer has it.
 *
 * A 410 says that the trip was deleted. A note takes the place of the actions
 * once no question is open.
 */
function GearTripActions({
  tripId,
  tripName,
  ended,
  apiBase,
  token,
  open,
  onPublished,
  onDeleted,
  onStatus,
}: GearTripActionsProps) {
  // The trip as the newest answer has it. Null until one comes, and when the newest request got none.
  const [trip, setTrip] = useState<OwnerTrip | null>(null)
  // The API says that the trip was deleted before, when `held` had the focus.
  const [gone, setGone] = useState<{ held: FocusHolder } | null>(null)
  const [asking, setAsking] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const requests = useRef({ sent: 0, applied: 0 })
  // A delete is final: the gear says it once and asks no more.
  const deletedRef = useRef(false)
  const mountedRef = useMounted()
  const pageStatus = open ? undefined : onStatus
  const showsGone = gone !== null && !asking
  usePageStatus(pageStatus, showsGone ? DELETED_BEFORE_NOTE : '', 'alert')

  const onDeletedHere = () => {
    deletedRef.current = true
    onDeleted?.()
  }
  const onGone = () => {
    if (deletedRef.current || !mountedRef.current) return
    setGone({ held: focusHolder(rowRef.current) })
    onDeletedHere()
  }

  /** The trip as the API has it now, `gone` for a deleted one, or null without an answer. */
  const lookUp = async (): Promise<OwnerTrip | 'gone' | null> => {
    const request = ++requests.current.sent
    let answer: OwnerTrip | null = null
    try {
      answer = await requestTrip({ apiBase, token, tripId })
    } catch (err) {
      if (saysTripDeleted(err)) {
        onGone()
        return 'gone'
      }
    }
    // An older request that answers late must not undo a newer one.
    if (mountedRef.current && request > requests.current.applied) {
      requests.current.applied = request
      setTrip(answer)
    }
    return answer
  }

  useEffect(() => {
    if (open && !deletedRef.current) void lookUp()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const check = async (): Promise<PublishCheck> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), CHECK_WAIT_MS)
    })
    const answer = await Promise.race([lookUp(), late])
    clearTimeout(timer)
    if (answer === 'gone') return 'gone'
    // The question says what it can of a trip that has not been heard of.
    if (answer === null && mountedRef.current) setTrip(null)
    return answer?.withheld === null ? 'publish' : 'ask'
  }

  return (
    <div ref={rowRef}>
      {showsGone ? (
        <div className="owner-trip-admin">
          <p className="owner-hint" role="status">
            <DeletedTripNote text={DELETED_BEFORE_NOTE} held={gone.held} />
          </p>
        </div>
      ) : (
        <TripAdminActions
          tripId={tripId}
          tripName={tripName}
          ended={trip ? tripHasEnded(trip) : ended}
          confirmPublish={check}
          publishBody={publishBody(trip)}
          onPublished={onPublished}
          onDeleted={onDeletedHere}
          onGone={onGone}
          onAsking={setAsking}
          onStatus={pageStatus}
          apiBase={apiBase}
          token={token}
        />
      )}
    </div>
  )
}

/** Gear icon → paste the owner token (kept in browser storage, PRD §9.4). */
export function OwnerGear({
  token,
  onToken,
  tripId,
  tripName,
  ended,
  onTripPublished,
  onTripDeleted,
  onTripStatus,
  apiBase,
  hint = 'Unlocks Edit, Delete and “+ insert here” on the cards.',
}: {
  token: string | null
  onToken: (t: string | null) => void
  /** current trip — enables the Re-publish/Unpublish admin row when set */
  tripId?: string
  /** The current trip's name, for the confirmations. */
  tripName?: string
  /** Whether the current trip has ended, which offers Delete, until the API says (see `GearTripActions`). */
  ended?: boolean
  /** The API accepted a Re-publish of the current trip. */
  onTripPublished?: () => void
  /** The current trip is deleted: from the gear, or before, as the API says. */
  onTripDeleted?: () => void
  /**
   * Gets what the trip's actions have to say while the panel is closed. The
   * gear has a mark meanwhile, as the page can show the status off the screen.
   */
  onTripStatus?: (status: string) => void
  apiBase?: string
  /** What the token unlocks on the page, under the token field. */
  hint?: string
}) {
  const [open, setOpen] = useState(false)
  // The trip's actions stay mounted once the panel has opened, as they remember what they sent.
  const [opened, setOpened] = useState(false)
  const [draft, setDraft] = useState('')
  // What the trip's actions have to say while the panel is closed.
  const [status, setStatus] = useState<{ text: string; kind: StatusKind }>({ text: '', kind: 'news' })
  const onStatus = useCallback(
    (text: string, kind: StatusKind) => {
      setStatus({ text, kind })
      onTripStatus?.(text)
    },
    [onTripStatus],
  )
  const gearRef = useRef<HTMLButtonElement>(null)
  // The control that had focus leaves with the panel; focus goes back to the gear.
  const close = () => {
    setOpen(false)
    gearRef.current?.focus()
  }
  const tripActions = opened && token && tripId && apiBase !== undefined && (
    <GearTripActions
      key={tripId}
      tripId={tripId}
      tripName={tripName}
      ended={ended}
      open={open}
      onPublished={onTripPublished}
      onDeleted={onTripDeleted}
      onStatus={onStatus}
      apiBase={apiBase}
      token={token}
    />
  )

  return (
    <div className="owner-gear">
      <button
        ref={gearRef}
        type="button"
        className="gear-btn"
        aria-label={token ? 'Owner mode (on)' : 'Owner mode'}
        aria-expanded={open}
        title={status.text || 'Owner mode'}
        onClick={(e) => {
          // Safari does not focus a clicked button, and a closed panel would keep the focus of its controls.
          e.currentTarget.focus()
          setOpen((o) => !o)
          setOpened(true)
        }}
      >
        ⚙{token && <span className={status.kind === 'news' ? 'gear-dot' : `gear-dot is-${status.kind}`} aria-hidden="true" />}
      </button>
      {(open || tripActions) && (
        <div
          className="owner-panel"
          hidden={!open}
          onKeyDown={(e) => {
            // React also delivers the keys of a dialog opened from the panel
            // here; Escape in the dialog closes only the dialog.
            if (e.key === 'Escape' && e.currentTarget.contains(e.target as Node)) close()
          }}
        >
          {open && (
            <form
              className="owner-token-form"
              onSubmit={(e: FormEvent) => {
                e.preventDefault()
                const t = draft.trim()
                onToken(t === '' ? null : t)
                setDraft('')
                close()
              }}
            >
              <label htmlFor="owner-token">Owner token</label>
              <input
                id="owner-token"
                type="password"
                value={draft}
                autoComplete="off"
                placeholder={token ? '•••••• (saved)' : 'paste token'}
                onChange={(e) => setDraft(e.target.value)}
              />
              <div className="owner-panel-row">
                <button type="submit">Save</button>
                {token && (
                  <button
                    type="button"
                    onClick={() => {
                      onToken(null)
                      close()
                    }}
                  >
                    Sign out
                  </button>
                )}
              </div>
              <p className="owner-hint">{hint}</p>
            </form>
          )}
          {/* A sibling of the token form: a dialog opened from here sends the form no events. */}
          {tripActions}
        </div>
      )}
    </div>
  )
}

export interface InsertComposerProps extends DialogHost {
  tripId: string
  /** The trip's UTC offset in minutes, which the note carries; null or absent when the page has none. */
  tzOffsetMin?: number | null
  before: Ev
  after: Ev
  /** The events on the page. */
  events: readonly Ev[]
  apiBase: string
  token: string
  /** The API accepted the note. */
  onAccepted: (change: OwnerChange) => void
}

/**
 * The gap-fill composer: a backdated note POSTed as a canonical envelope with
 * createdAt = midpoint of the neighbours and meta.recalledAt = now (PRD §9.4).
 * In fixtures/dev mode the POST has nowhere to go — the failure is shown, not
 * swallowed. On a `202` it reports the note, which the page shows at once.
 */
export function InsertComposer({
  tripId,
  tzOffsetMin = null,
  before,
  after,
  events,
  apiBase,
  token,
  onAccepted,
  ...host
}: InsertComposerProps) {
  const [text, setText] = useState('')
  // The envelope of the last attempt. The same note sends it again, so a
  // retry after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<InsertEnvelope | null>(null)
  const arrived = events.some((event) => event.id === sentRef.current?.eventId)
  const { busy, error, send, close } = useDialogRequest(host, arrived)
  const formRef = useRef<HTMLFormElement>(null)
  const contextId = useId()

  const midpoint = midpointIso(before.t, after.t)
  const note = text.trim()

  const insert = async () => {
    if (sentRef.current?.text !== note) {
      sentRef.current = buildInsertEnvelope({ tripId, tzOffsetMin, text: note, before, after, now: new Date() })
    }
    const envelope = sentRef.current
    await postInsert({ apiBase, token, envelope })
    onAccepted({
      kind: 'insert',
      event: {
        id: envelope.eventId,
        type: 'note',
        t: envelope.createdAt,
        text: envelope.text,
        coords: null,
        asset: null,
        replyTo: null,
      },
      acceptedAt: Date.now(),
    })
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (note !== '') void send(insert)
  }

  // Enter adds a line; Cmd+Enter or Ctrl+Enter inserts.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <Dialog
      role="dialog"
      title="Insert a backdated note"
      describedBy={contextId}
      busy={busy}
      hidden={host.hidden}
      onClose={close}
    >
      <form ref={formRef} className="dialog-form" onSubmit={submit}>
        <p id={contextId} className="composer-context">
          Between {formatTime(before.t)} and {formatTime(after.t)} — this note will be timestamped{' '}
          <strong>{formatTime(midpoint)}</strong>.
        </p>
        <textarea
          aria-label="Backdated note"
          value={text}
          rows={4}
          placeholder="What happened in this gap?"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy}
        />
        {error && (
          <p className="composer-error" role="alert">
            {error}
          </p>
        )}
        <div className="composer-row">
          <button type="submit" disabled={busy || note === ''}>
            {busy ? 'Inserting…' : 'Insert'}
          </button>
          <button type="button" onClick={close}>
            {busy ? 'Close' : 'Cancel'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
