import { useEffect, useState, type FormEvent } from 'react'
import { formatTime } from '../lib/format'
import {
  buildInsertEnvelope,
  midpointIso,
  postInsert,
  requestPublish,
  requestUnpublish,
} from '../lib/owner'
import type { Ev, TripMeta } from '../types'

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

const UNPUBLISH_CONFIRM = 'Hide this trip from the web and MCP? You can re-publish it later.'

export interface TripAdminActionsProps {
  tripId: string
  apiBase: string
  token: string
}

/**
 * Owner trip admin (PUBLISH_TRIGGER_PLAN step 3 + UNPUBLISH_PLAN step 5):
 * Re-publish fires the final pass from the page (and un-hides a taken-down
 * trip); Unpublish hides the trip from the web + MCP behind a confirm.
 * Surfaces in the in-app Blog tab automatically (§4.7) — zero Swift.
 */
export function TripAdminActions({ tripId, apiBase, token }: TripAdminActionsProps) {
  const [busy, setBusy] = useState<'publish' | 'unpublish' | null>(null)
  const [note, setNote] = useState<string | null>(null)

  // Transient status: linger long enough to read, then get out of the way.
  useEffect(() => {
    if (!note) return
    const id = setTimeout(() => setNote(null), 8000)
    return () => clearTimeout(id)
  }, [note])

  const run = async (kind: 'publish' | 'unpublish') => {
    if (busy) return
    if (kind === 'unpublish' && !window.confirm(UNPUBLISH_CONFIRM)) return
    setBusy(kind)
    setNote(null)
    try {
      if (kind === 'publish') {
        await requestPublish({ apiBase, token, tripId })
        setNote('Publishing… the page refreshes shortly.')
      } else {
        await requestUnpublish({ apiBase, token, tripId })
        setNote('Unpublished — hidden from the web and MCP. Re-publish brings it back.')
      }
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="owner-trip-admin">
      <div className="owner-panel-row">
        <button type="button" disabled={busy !== null} onClick={() => run('publish')}>
          {busy === 'publish' ? 'Publishing…' : 'Re-publish'}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => run('unpublish')}>
          {busy === 'unpublish' ? 'Hiding…' : 'Unpublish'}
        </button>
      </div>
      {note && (
        <p className="owner-hint" role="status">
          {note}
        </p>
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
}: {
  token: string | null
  onToken: (t: string | null) => void
  /** current trip — enables the Re-publish/Unpublish admin row when set */
  tripId?: string
  apiBase?: string
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')

  return (
    <div className="owner-gear">
      <button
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
        <form
          className="owner-panel"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            const t = draft.trim()
            onToken(t === '' ? null : t)
            setDraft('')
            setOpen(false)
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
                  setOpen(false)
                }}
              >
                Sign out
              </button>
            )}
          </div>
          <p className="owner-hint">Unlocks “+ insert here” gap-fill between cards.</p>
          {token && tripId && apiBase !== undefined && (
            <TripAdminActions tripId={tripId} apiBase={apiBase} token={token} />
          )}
        </form>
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
