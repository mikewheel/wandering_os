import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { homeHref } from '../lib/atlas'
import { formatTime } from '../lib/format'
import {
  buildInsertEnvelope,
  buildTripDeleteEnvelope,
  midpointIso,
  postEvent,
  postInsert,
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
   * Whether the trip has ended. A trip that has ended gets Delete; a trip
   * that is live or held until it ends gets a line saying to end it on the
   * phone first. Left out, the row offers neither.
   */
  ended?: boolean
  /** The Delete button's text. Defaults to "Delete trip…". */
  deleteLabel?: string
  /** Re-publish asks first, because it may put the trip on the site while it is live. */
  confirmPublish?: boolean
  /** What the question before Re-publish says publishing does. Defaults to `PUBLISH_LIVE`. */
  publishBody?: string
  /**
   * Gets each Re-publish request as it is sent. The page shows how the
   * request went, and the actions show no note for it.
   */
  onPublish?: (request: Promise<unknown>) => void
  /** The API accepted the trip_delete. */
  onDeleted?: () => void
  /**
   * One of the questions has opened, or has closed. The question closes when
   * the page removes the actions, so a page that redraws itself waits for it.
   */
  onAsking?: (asking: boolean) => void
  /**
   * Keeps the trip_delete for actions that a closing panel unmounts. Left
   * out, the actions keep it while they are mounted.
   */
  deleteRecord?: TripDeleteRecord
  /** Id of the element that names the trip, for a page that lists several. */
  describedBy?: string
}

/** A trip's `trip_delete`, kept by a parent that outlives `TripAdminActions`. */
export interface TripDeleteRecord {
  /**
   * Built on the first confirmed delete and sent again by each retry, so the
   * API reads a retry as a duplicate. It counts only for the trip it names.
   */
  envelope: TripDeleteEnvelope | null
  /** The API accepted the envelope. */
  accepted: boolean
}

const newDeleteRecord = (): TripDeleteRecord => ({ envelope: null, accepted: false })

const DELETE_TRIP_NOTE =
  'Its page, its homepage entry and its answers in MCP go. The private archive keeps its events. ' +
  'This cannot be undone.'
const DELETED_NOTE = "Deleted. The trip's page and its homepage entry go within a minute."
/** What publishing a held or live trip does, under the question before Re-publish. */
export const PUBLISH_LIVE = 'It will show on the site while it is live.'

/**
 * Owner trip admin (PUBLISH_TRIGGER_PLAN step 3 + UNPUBLISH_PLAN step 5):
 * Re-publish fires the final pass from the page (and un-hides a taken-down
 * trip); Unpublish hides the trip from the web + MCP after a confirmation.
 * Surfaces in the in-app Blog tab automatically (§4.7) — zero Swift. On the
 * load-error screen of a trip page they offer Re-publish alone, and the
 * screen reports each request it gets through `onPublish`.
 *
 * - Re-publish of a trip that may be held until it ends asks first
 *   (`confirmPublish`): publishing releases the hold.
 * - Delete, for a trip that has ended, sends a `trip_delete` after a
 *   confirmation. The envelope is built once, so a retry reaches the API as
 *   a duplicate. Once the API accepts it, the row says so and links to the
 *   homepage in place of its buttons. A parent that unmounts the actions
 *   keeps the envelope, and whether the API accepted it, in `deleteRecord`.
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
  publishBody = PUBLISH_LIVE,
  onPublish,
  onDeleted,
  onAsking,
  deleteRecord,
  describedBy,
}: TripAdminActionsProps) {
  const ownRecordRef = useRef(newDeleteRecord())
  const record = deleteRecord ?? ownRecordRef.current
  const [publishing, setPublishing] = useState(false)
  const [confirming, setConfirming] = useState<'publish' | 'unpublish' | 'delete' | null>(null)
  const [deleted, setDeleted] = useState(() => record.accepted && record.envelope?.tripId === tripId)
  const [note, setNote] = useState<string | null>(null)
  const publishRef = useRef<HTMLButtonElement>(null)
  const homeRef = useRef<HTMLAnchorElement>(null)
  // Re-publish had focus when its request started.
  const hadFocusRef = useRef(false)
  // The API accepted a delete sent from these actions, rather than before they mounted.
  const deletedHereRef = useRef(false)

  // Transient status: linger long enough to read, then get out of the way.
  useEffect(() => {
    if (!note) return
    const id = setTimeout(() => setNote(null), 8000)
    return () => clearTimeout(id)
  }, [note])

  // A button loses focus while it is disabled, and browsers leave focus on
  // <body> after. Put it back once the request settles, unless the owner
  // has moved on.
  useEffect(() => {
    if (publishing || !hadFocusRef.current) return
    hadFocusRef.current = false
    const active = document.activeElement
    if (active === null || active === document.body) publishRef.current?.focus()
  }, [publishing])

  const publish = async () => {
    if (publishing) return
    hadFocusRef.current = document.activeElement === publishRef.current
    setPublishing(true)
    setNote(null)
    const request = requestPublish({ apiBase, token, tripId })
    onPublish?.(request)
    try {
      await request
      if (!onPublish) setNote('Publishing… the page refreshes shortly.')
    } catch (err) {
      if (!onPublish) setNote(err instanceof Error ? err.message : String(err))
    } finally {
      setPublishing(false)
    }
  }

  const asking = confirming !== null
  const onAskingRef = useRef(onAsking)
  onAskingRef.current = onAsking
  useEffect(() => {
    if (!asking) return
    onAskingRef.current?.(true)
    return () => onAskingRef.current?.(false)
  }, [asking])

  // The row's buttons leave with the delete; the link that replaces them takes focus.
  useEffect(() => {
    if (deleted && deletedHereRef.current) homeRef.current?.focus()
  }, [deleted])

  // In the dialogs below, a rejection is the dialog's to show; it stays open for another try.
  const publishConfirmed = async () => {
    setNote(null)
    const request = requestPublish({ apiBase, token, tripId })
    onPublish?.(request)
    await request
    if (!onPublish) setNote('Publishing… the page refreshes shortly.')
  }

  const unpublish = async () => {
    setNote(null)
    await requestUnpublish({ apiBase, token, tripId })
    setNote('Unpublished — hidden from the web and MCP. Re-publish brings it back.')
  }

  const deleteTrip = async () => {
    setNote(null)
    if (record.envelope?.tripId !== tripId) {
      record.envelope = buildTripDeleteEnvelope({ tripId, now: new Date() })
      record.accepted = false
    }
    await postEvent({ apiBase, token, envelope: record.envelope })
    record.accepted = true
    deletedHereRef.current = true
    setDeleted(true)
    onDeleted?.()
  }

  /** Opens a confirmation. Safari does not focus a clicked button; the dialog returns focus to it. */
  const ask = (which: 'publish' | 'unpublish' | 'delete') => (e: { currentTarget: HTMLButtonElement }) => {
    e.currentTarget.focus()
    setConfirming(which)
  }
  const close = () => setConfirming(null)
  const name = tripName ?? 'this trip'

  return (
    <div className="owner-trip-admin">
      {deleted ? (
        <p className="owner-hint" role="status">
          {DELETED_NOTE}{' '}
          <a ref={homeRef} href={homeHref(location.search, import.meta.env.BASE_URL)}>
            Go to the homepage
          </a>
        </p>
      ) : (
        <>
          <div className="owner-panel-row">
            <button
              type="button"
              ref={publishRef}
              disabled={publishing}
              onClick={confirmPublish ? ask('publish') : publish}
              aria-describedby={describedBy}
            >
              {publishing ? 'Publishing…' : 'Re-publish'}
            </button>
            {offerUnpublish && (
              <button type="button" disabled={publishing} aria-describedby={describedBy} onClick={ask('unpublish')}>
                Unpublish
              </button>
            )}
            {ended === true && (
              <button
                type="button"
                className="owner-btn-danger"
                disabled={publishing}
                aria-describedby={describedBy}
                onClick={ask('delete')}
              >
                {deleteLabel}
              </button>
            )}
          </div>
          {ended === false && <p className="owner-hint">To delete this trip, end it on the phone first.</p>}
          {note && (
            <p className="owner-hint" role="status">
              {note}
            </p>
          )}
        </>
      )}
      {confirming === 'publish' && (
        <ConfirmDialog
          title={`Publish ${name} now?`}
          subject={tripDates}
          body={publishBody}
          confirmLabel="Publish now"
          busyLabel="Publishing…"
          onConfirm={publishConfirmed}
          onClose={close}
        />
      )}
      {confirming === 'unpublish' && (
        <ConfirmDialog
          title="Unpublish this trip?"
          body="Hides the trip from the website and MCP. Re-publish brings it back."
          confirmLabel="Unpublish"
          busyLabel="Hiding…"
          onConfirm={unpublish}
          onClose={close}
        />
      )}
      {confirming === 'delete' && (
        <ConfirmDialog
          title={`Delete ${name}?`}
          subject={tripDates}
          body={DELETE_TRIP_NOTE}
          confirmLabel="Delete trip"
          busyLabel="Deleting…"
          onConfirm={deleteTrip}
          onClose={close}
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
  apiBase?: string
  /** What the token unlocks on the page, under the token field. */
  hint?: string
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const gearRef = useRef<HTMLButtonElement>(null)
  // The panel unmounts the trip's admin actions when it closes; their delete outlives it.
  const deleteRecordRef = useRef(newDeleteRecord())
  // The control that had focus leaves with the panel; focus goes back to the gear.
  const close = () => {
    setOpen(false)
    gearRef.current?.focus()
  }

  return (
    <div className="owner-gear">
      <button
        ref={gearRef}
        type="button"
        className="gear-btn"
        aria-label={token ? 'Owner mode (on)' : 'Owner mode'}
        aria-expanded={open}
        title="Owner mode"
        onClick={() => setOpen((o) => !o)}
      >
        ⚙{token && <span className="gear-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div
          className="owner-panel"
          onKeyDown={(e) => {
            // React also delivers the keys of a dialog opened from the panel
            // here; Escape in the dialog closes only the dialog.
            if (e.key === 'Escape' && e.currentTarget.contains(e.target as Node)) close()
          }}
        >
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
          {/* A sibling of the token form: a dialog opened from here sends the form no events. */}
          {token && tripId && apiBase !== undefined && (
            <TripAdminActions
              key={tripId}
              tripId={tripId}
              tripName={tripName}
              ended={ended}
              apiBase={apiBase}
              token={token}
              deleteRecord={deleteRecordRef.current}
            />
          )}
        </div>
      )}
    </div>
  )
}

export interface InsertComposerProps {
  tripId: string
  /** The trip's UTC offset in minutes, which the note carries; null or absent when the page has none. */
  tzOffsetMin?: number | null
  before: Ev
  after: Ev
  apiBase: string
  token: string
  /** The API accepted the note. */
  onAccepted: (change: OwnerChange) => void
  /** Cancel or Escape was pressed, or the note was accepted. The caller unmounts the dialog. */
  onClose: () => void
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
  onClose,
}: InsertComposerProps) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The envelope of the last attempt. The same note sends it again, so a
  // retry after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<InsertEnvelope | null>(null)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const formRef = useRef<HTMLFormElement>(null)
  const contextId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const midpoint = midpointIso(before.t, after.t)
  const note = text.trim()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (note === '' || inFlightRef.current) return
    inFlightRef.current = true
    if (sentRef.current?.text !== note) {
      sentRef.current = buildInsertEnvelope({ tripId, tzOffsetMin, text: note, before, after, now: new Date() })
    }
    const envelope = sentRef.current
    setBusy(true)
    setError(null)
    try {
      await postInsert({ apiBase, token, envelope })
    } catch (err) {
      inFlightRef.current = false
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      return
    }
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
    if (mountedRef.current) onClose()
  }

  // Enter adds a line; Cmd+Enter or Ctrl+Enter inserts.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <Dialog role="dialog" title="Insert a backdated note" describedBy={contextId} busy={busy} onClose={onClose}>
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
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  )
}
