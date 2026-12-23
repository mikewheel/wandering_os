import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useDialogRequest, type DialogHost } from '../hooks/useDialogRequest'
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
  requestUnpublish,
  type InsertEnvelope,
  type TripDeleteEnvelope,
} from '../lib/owner'
import type { OwnerChange } from '../lib/ownerChanges'
import type { Ev } from '../types'
import { ConfirmDialog } from './ConfirmDialog'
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
   * Re-publish asks first, for a trip that friends may not see now. Without
   * this it asks after an Unpublish only.
   */
  confirmPublish?: boolean
  /** What that question says publishing does. Defaults to what it does to a live trip. */
  publishBody?: string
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
  /** The API accepted the trip_delete. */
  onDeleted?: () => void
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
  onStatus?: (status: string) => void
  /** Id of the element that names the trip, for a page that lists several. */
  describedBy?: string
}

const DELETE_TRIP_NOTE =
  'Its page, its homepage entry and its answers in MCP go. The private archive keeps its events. ' +
  'This cannot be undone.'
const DELETED_NOTE = "Deleted. The trip's page and its homepage entry go within a minute."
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
 *   the trip, and ends a hold for good. The page says so (`confirmPublish`),
 *   or an Unpublish was sent from here, even one that failed, which can be
 *   after it hid the trip. The button can lie under the Cancel of another
 *   question, where the second tap of a double-tap lands.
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
  confirmPublish = false,
  publishBody = 'It will show on the site while it is live.',
  onRequest,
  onDeleted,
  onAsking,
  onStatus,
  describedBy,
}: TripAdminActionsProps) {
  // The action whose question is open, or was closed while its request runs (`left`).
  const [asked, setAsked] = useState<TripAction | null>(null)
  const [left, setLeft] = useState(false)
  // A Re-publish that asked nothing is out.
  const [publishing, setPublishing] = useState(false)
  // The API accepted a delete, when `held` had the focus.
  const [deleted, setDeleted] = useState<{ held: FocusHolder } | null>(null)
  // An Unpublish was sent, and the trip may be hidden, until the API accepts a Re-publish.
  const [unpublished, setUnpublished] = useState(false)
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null)
  // The `trip_delete`, built on the first confirmed delete and sent again by
  // each retry, so the API reads a retry as a duplicate.
  const deleteEnvelopeRef = useRef<TripDeleteEnvelope | null>(null)
  // A second press can come before the render that shows the first.
  const publishingRef = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)

  const running = publishing ? 'publish' : left ? asked : null

  // Transient status: linger long enough to read, then get out of the way.
  useEffect(() => {
    if (!note || note.failed) return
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

  const status = deleted ? DELETED_NOTE : running ? TRIP_ACTIONS[running].runningOnPage : (note?.text ?? '')
  useEffect(() => {
    if (!onStatus || status === '') return
    onStatus(status)
    return () => onStatus('')
  }, [onStatus, status])

  /** Sends a request, which the page hears of, and waits for the answer. The caller shows a rejection. */
  const send = async (action: TripAction, request: Promise<unknown>) => {
    setNote(null)
    onRequest?.(action, request)
    await request
  }
  /** The note about a request. A page that hears of the requests shows its own. */
  const say = (text: string, failed = false) => {
    if (!onRequest) setNote({ text, failed })
  }
  // The page can say it beside what became of the owner's changes to the events, where "Delete failed" is unclear.
  const sayFailed = (action: TripAction, message: string) =>
    say(action === 'delete' ? failureOf(message, TRIP_ACTIONS.delete.name, 'the trip') : message, true)

  const sendPublish = async () => {
    await send('publish', requestPublish({ apiBase, token, tripId }))
    setUnpublished(false)
    say('Publishing… the page refreshes shortly.')
  }

  const publish = async () => {
    if (publishingRef.current) return
    publishingRef.current = true
    setPublishing(true)
    try {
      await sendPublish()
    } catch (err) {
      sayFailed('publish', messageOf(err))
    }
    publishingRef.current = false
    setPublishing(false)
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
      {running === action ? TRIP_ACTIONS[action].running : label}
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
          <div className="owner-panel-row">
            {button('publish', 'Re-publish', confirmPublish || unpublished ? ask('publish') : publish)}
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

/** Gear icon → paste the owner token (kept in browser storage, PRD §9.4). */
export function OwnerGear({
  token,
  onToken,
  tripId,
  tripName,
  ended,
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
  /** Whether the current trip has ended, which offers Delete (see `TripAdminActions`). */
  ended?: boolean
  /** The API accepted a delete of the current trip. */
  onTripDeleted?: () => void
  /** Gets what the trip's actions have to say while the panel is closed (`onStatus` of `TripAdminActions`). */
  onTripStatus?: (status: string) => void
  apiBase?: string
  /** What the token unlocks on the page, under the token field. */
  hint?: string
}) {
  const [open, setOpen] = useState(false)
  // The trip's actions stay mounted once the panel has opened, as they remember what they sent.
  const [opened, setOpened] = useState(false)
  const [draft, setDraft] = useState('')
  const gearRef = useRef<HTMLButtonElement>(null)
  // The control that had focus leaves with the panel; focus goes back to the gear.
  const close = () => {
    setOpen(false)
    gearRef.current?.focus()
  }
  const tripActions = opened && token && tripId && apiBase !== undefined && (
    <TripAdminActions
      key={tripId}
      tripId={tripId}
      tripName={tripName}
      ended={ended}
      publishBody={publishBody({ withheld: 'hidden', status: ended ? 'archived' : 'live' })}
      onDeleted={onTripDeleted}
      onStatus={open ? undefined : onTripStatus}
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
        title="Owner mode"
        onClick={(e) => {
          // Safari does not focus a clicked button, and a closed panel would keep the focus of its controls.
          e.currentTarget.focus()
          setOpen((o) => !o)
          setOpened(true)
        }}
      >
        ⚙{token && <span className="gear-dot" aria-hidden="true" />}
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
  apiBase,
  token,
  onAccepted,
  ...host
}: InsertComposerProps) {
  const [text, setText] = useState('')
  const { busy, error, send, close } = useDialogRequest(host)
  // The envelope of the last attempt. The same note sends it again, so a
  // retry after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<InsertEnvelope | null>(null)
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
