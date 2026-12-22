import { useEffect, useRef, useState, type FormEvent } from 'react'
import { formatTime } from '../lib/format'
import {
  buildInsertEnvelope,
  midpointIso,
  postInsert,
  requestPublish,
  requestUnpublish,
} from '../lib/owner'
import type { Ev, TripMeta } from '../types'
import { ConfirmDialog } from './ConfirmDialog'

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
  apiBase: string
  token: string
  /** Offer Unpublish beside Re-publish. Defaults to true. */
  offerUnpublish?: boolean
  /**
   * Gets each Re-publish request as it is sent. The page shows how the
   * request went, and the actions show no note for it.
   */
  onPublish?: (request: Promise<unknown>) => void
}

/**
 * Owner trip admin (PUBLISH_TRIGGER_PLAN step 3 + UNPUBLISH_PLAN step 5):
 * Re-publish fires the final pass from the page (and un-hides a taken-down
 * trip); Unpublish hides the trip from the web + MCP after a confirmation.
 * Surfaces in the in-app Blog tab automatically (§4.7) — zero Swift. On the
 * load-error screen of a trip page they offer Re-publish alone, and the
 * screen reports each request it gets through `onPublish`.
 *
 * The confirmation is an in-page `ConfirmDialog`. The Blog tab's web view
 * answers the browser's own confirm, alert and prompt boxes without showing
 * them, so a native confirm there always means Cancel.
 */
export function TripAdminActions({
  tripId,
  apiBase,
  token,
  offerUnpublish = true,
  onPublish,
}: TripAdminActionsProps) {
  const [publishing, setPublishing] = useState(false)
  const [confirmingUnpublish, setConfirmingUnpublish] = useState(false)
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

  // A rejection is the dialog's to show; it stays open for another try.
  const unpublish = async () => {
    setNote(null)
    await requestUnpublish({ apiBase, token, tripId })
    setNote('Unpublished — hidden from the web and MCP. Re-publish brings it back.')
  }

  return (
    <div className="owner-trip-admin">
      <div className="owner-panel-row">
        <button type="button" ref={publishRef} disabled={publishing} onClick={publish}>
          {publishing ? 'Publishing…' : 'Re-publish'}
        </button>
        {offerUnpublish && (
          <button
            type="button"
            disabled={publishing}
            onClick={(e) => {
              // Safari does not focus a clicked button; the dialog returns focus here.
              e.currentTarget.focus()
              setConfirmingUnpublish(true)
            }}
          >
            Unpublish
          </button>
        )}
      </div>
      {note && (
        <p className="owner-hint" role="status">
          {note}
        </p>
      )}
      {confirmingUnpublish && (
        <ConfirmDialog
          title="Unpublish this trip?"
          body="Hides the trip from the website and MCP. Re-publish brings it back."
          confirmLabel="Unpublish"
          busyLabel="Hiding…"
          onConfirm={unpublish}
          onClose={() => setConfirmingUnpublish(false)}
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
  hint = 'Unlocks “+ insert here” gap-fill between cards.',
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
  trip: TripMeta
  before: Ev
  after: Ev
  apiBase: string
  token: string
  onClose: () => void
}

/**
 * The gap-fill composer: a backdated note POSTed as a canonical envelope with
 * createdAt = midpoint of the neighbours and meta.recalledAt = now (PRD §9.4).
 * In fixtures/dev mode the POST has nowhere to go — the failure is shown, not
 * swallowed.
 */
export function InsertComposer({ trip, before, after, apiBase, token, onClose }: InsertComposerProps) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  const midpoint = midpointIso(before.t, after.t)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (text.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      const envelope = buildInsertEnvelope({
        tripId: trip.id,
        text: text.trim(),
        before,
        after,
        now: new Date(),
      })
      await postInsert({ apiBase, token, envelope })
      setDone(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="composer-backdrop" role="dialog" aria-modal="true" aria-label="Insert a backdated note">
      <form className="composer" onSubmit={submit}>
        <h3>Insert here</h3>
        <p className="composer-context">
          Between {formatTime(before.t)} and {formatTime(after.t)} — this note will be timestamped{' '}
          <strong>{formatTime(midpoint)}</strong>.
        </p>
        <textarea
          aria-label="Backdated note"
          value={text}
          rows={4}
          placeholder="What happened in this gap?"
          onChange={(e) => setText(e.target.value)}
          disabled={busy || done}
        />
        {error && (
          <p className="composer-error" role="alert">
            {error}
          </p>
        )}
        {done && (
          <p className="composer-done" role="status">
            Inserted — it will splice into place on the next publish pass.
          </p>
        )}
        <div className="composer-row">
          {!done && (
            <button type="submit" disabled={busy || text.trim() === ''}>
              {busy ? 'Inserting…' : 'Insert'}
            </button>
          )}
          <button type="button" onClick={onClose}>
            {done ? 'Close' : 'Cancel'}
          </button>
        </div>
      </form>
    </div>
  )
}
