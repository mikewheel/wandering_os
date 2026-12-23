import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { formatTime } from '../lib/format'
import {
  buildInsertEnvelope,
  midpointIso,
  postInsert,
  requestPublish,
  requestUnpublish,
  type InsertEnvelope,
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
  /** Named in the question before a publish. */
  tripName?: string
  apiBase: string
  token: string
  /** Offer Unpublish beside Re-publish. Defaults to true. */
  offerUnpublish?: boolean
  /** Re-publish asks first, because it may put the trip on the site while it is live. */
  confirmPublish?: boolean
  /** What that question says publishing does. Defaults to a trip that is known to be live. */
  publishBody?: string
  /**
   * Gets each Re-publish request as it is sent. The page shows how the
   * request went, and the actions show no note for it.
   */
  onPublish?: (request: Promise<unknown>) => void
  /** Id of the element that names the trip, for a page that lists several. */
  describedBy?: string
}

/**
 * Owner trip admin (PUBLISH_TRIGGER_PLAN step 3 + UNPUBLISH_PLAN step 5):
 * Re-publish fires the final pass from the page (and un-hides a taken-down
 * trip); Unpublish hides the trip from the web + MCP after a confirmation.
 * Surfaces in the in-app Blog tab automatically (§4.7) — zero Swift. On the
 * load-error screen of a trip page they offer Re-publish alone, and the
 * screen reports each request it gets through `onPublish`.
 *
 * Re-publish of a trip that may be held until it ends asks first
 * (`confirmPublish`): publishing releases the hold.
 *
 * The confirmations are in-page `ConfirmDialog`s. The Blog tab's web view
 * answers the browser's own confirm, alert and prompt boxes without showing
 * them, so a native confirm there always means Cancel.
 */
export function TripAdminActions({
  tripId,
  tripName,
  apiBase,
  token,
  offerUnpublish = true,
  confirmPublish = false,
  publishBody = 'It will show on the site while it is live.',
  onPublish,
  describedBy,
}: TripAdminActionsProps) {
  const [publishing, setPublishing] = useState(false)
  const [confirming, setConfirming] = useState<'publish' | 'unpublish' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const publishRef = useRef<HTMLButtonElement>(null)
  // Re-publish had focus when its request started.
  const hadFocusRef = useRef(false)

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

  /** Opens a confirmation. Safari does not focus a clicked button; the dialog returns focus to it. */
  const ask = (which: 'publish' | 'unpublish') => (e: { currentTarget: HTMLButtonElement }) => {
    e.currentTarget.focus()
    setConfirming(which)
  }
  const close = () => setConfirming(null)

  return (
    <div className="owner-trip-admin">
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
      </div>
      {note && (
        <p className="owner-hint" role="status">
          {note}
        </p>
      )}
      {confirming === 'publish' && (
        <ConfirmDialog
          title={`Publish ${tripName ?? 'this trip'} now?`}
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
    </div>
  )
}

/** Gear icon → paste the owner token (kept in browser storage, PRD §9.4). */
export function OwnerGear({
  token,
  onToken,
  tripId,
  apiBase,
  hint = 'Unlocks Edit, Delete and “+ insert here” on the cards.',
}: {
  token: string | null
  onToken: (t: string | null) => void
  /** current trip — enables the Re-publish/Unpublish admin row when set */
  tripId?: string
  apiBase?: string
  /** What the token unlocks on the page, under the token field. */
  hint?: string
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const gearRef = useRef<HTMLButtonElement>(null)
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
            <TripAdminActions tripId={tripId} apiBase={apiBase} token={token} />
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
