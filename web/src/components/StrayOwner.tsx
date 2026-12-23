import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import type { AtlasStrayEntry } from '../lib/atlas'
import { buildEditEnvelope, postEvent, requestEvent, type EditEnvelope, type OwnerEvent } from '../lib/owner'
import type { OwnerChange } from '../lib/ownerChanges'
import { deleteLabel, editLabel, fieldLabel } from '../lib/ownerRules'
import type { Ev } from '../types'
import { Dialog } from './Dialog'
import { DeleteEventDialog } from './OwnerEdit'

const EDIT_NOTE = 'The homepage and the AI tools show the new text. The private archive keeps the original.'
const SAVED = 'Saved. The public homepage shows it within two minutes.'
const ALREADY_DELETED = 'This capture is already deleted. It leaves the homepage within two minutes.'

/** False once the component has unmounted, for work that finishes after a request. */
function useMounted() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}

/** The stray as the delete dialog takes an event. */
const strayEvent = (stray: AtlasStrayEntry): Ev => ({
  id: stray.eventId,
  type: stray.type,
  t: stray.t,
  text: stray.text,
  coords: stray.coords,
  asset: null,
  replyTo: stray.replyTo,
})

export interface StrayOwnerActionsProps {
  stray: AtlasStrayEntry
  /** The homepage lists the bot's reply to the stray, which a delete takes along. */
  replied: boolean
  apiBase: string
  token: string
  /** The API accepted an edit or a delete of the stray. */
  onAccepted: (change: OwnerChange) => void
  /** The page draws an accepted edit of the stray over the atlas. The line that says "Saved" stays that long. */
  editPending: boolean
  /** Id of the element that names the stray, for a list of several. */
  describedBy?: string
}

/**
 * Edit and Delete for one stray capture on the homepage, in owner mode, for
 * the types a trip page lets the owner edit and delete.
 *
 * - Edit first asks `GET /v1/events/<id>` for the stray's whole text, which
 *   the editor starts from: the atlas keeps an excerpt of 200 characters,
 *   and saving the excerpt would cut the text. While the request is out the
 *   button reads "Loading…". When it fails, or the API says the stray is
 *   deleted, the editor stays closed and the status line says why. It also
 *   stays closed when the answer finds focus on another control: the owner
 *   may be typing there.
 * - Delete asks in an in-page dialog and sends an `event_delete`.
 *
 * The edit and the delete carry the stray's trip, which is none.
 */
export function StrayOwnerActions({
  stray,
  replied,
  apiBase,
  token,
  onAccepted,
  editPending,
  describedBy,
}: StrayOwnerActionsProps) {
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<OwnerEvent | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [message, setMessage] = useState('')
  // A second press can come before the render that shows the first.
  const loadingRef = useRef(false)
  const mountedRef = useMounted()
  const rootRef = useRef<HTMLDivElement>(null)
  const edit = editLabel(stray.type)
  const remove = deleteLabel(stray.type)

  /** Focus is on a control outside the stray's buttons: in a dialog, a text field, another stray's buttons. */
  const movedOn = () => {
    const active = document.activeElement
    return active !== null && active !== document.body && !rootRef.current?.contains(active)
  }

  const startEdit = async (e: MouseEvent<HTMLButtonElement>) => {
    // Safari does not focus a clicked button; the editor returns focus here.
    e.currentTarget.focus()
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    setMessage('')
    let answer: OwnerEvent | null = null
    try {
      answer = await requestEvent({ apiBase, token, eventId: stray.eventId })
    } catch (err) {
      if (mountedRef.current) setMessage(err instanceof Error ? err.message : String(err))
    }
    loadingRef.current = false
    if (!mountedRef.current) return
    setLoading(false)
    if (answer?.deleted) setMessage(ALREADY_DELETED)
    else if (answer && !movedOn()) setEditing(answer)
  }

  const startDelete = (e: MouseEvent<HTMLButtonElement>) => {
    // The confirmation returns focus here.
    e.currentTarget.focus()
    setMessage('')
    setDeleting(true)
  }

  const saved = (text: string) => {
    onAccepted({ kind: 'text', eventId: stray.eventId, text, from: stray.text ?? '', acceptedAt: Date.now() })
    setMessage(SAVED)
  }

  return (
    <div ref={rootRef} className="atlas-stray-owner">
      <div className="owner-actions" role="group" aria-label="Owner actions">
        {edit && (
          <button
            type="button"
            className="owner-btn"
            aria-disabled={loading || undefined}
            aria-describedby={describedBy}
            onClick={startEdit}
          >
            {loading ? 'Loading…' : edit}
          </button>
        )}
        {remove && (
          <button
            type="button"
            className="owner-btn owner-btn-danger"
            aria-describedby={describedBy}
            onClick={startDelete}
          >
            {remove}
          </button>
        )}
      </div>
      <p className="atlas-stray-owner-status" role="status">
        {message === SAVED && !editPending ? '' : message}
      </p>
      {editing && (
        <StrayEditDialog
          stray={stray}
          event={editing}
          apiBase={apiBase}
          token={token}
          onSaved={saved}
          onClose={() => setEditing(null)}
        />
      )}
      {deleting && (
        <DeleteEventDialog
          event={strayEvent(stray)}
          replied={replied}
          tripId={null}
          apiBase={apiBase}
          token={token}
          onAccepted={onAccepted}
          onClose={() => setDeleting(false)}
        />
      )}
    </div>
  )
}

interface StrayEditDialogProps {
  stray: AtlasStrayEntry
  /** The API's answer, whose text the editor starts from. */
  event: OwnerEvent
  apiBase: string
  token: string
  /** The API accepted the edit. */
  onSaved: (text: string) => void
  /** Cancel or Escape was pressed, or the edit was accepted. The caller unmounts the dialog. */
  onClose: () => void
}

/** Edits the text of one stray: a note, or the caption of a photo, voice note or video. */
function StrayEditDialog({ stray, event, apiBase, token, onSaved, onClose }: StrayEditDialogProps) {
  const initial = event.text ?? ''
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The envelope of the last attempt. The same text sends it again, so a
  // retry after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<EditEnvelope | null>(null)
  const inFlightRef = useRef(false)
  const mountedRef = useMounted()
  const formRef = useRef<HTMLFormElement>(null)
  const fieldId = useId()
  const noteId = useId()

  const text = draft.trim()
  const changed = text !== initial.trim()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed || inFlightRef.current) return
    inFlightRef.current = true
    if (sentRef.current?.text !== text) {
      sentRef.current = buildEditEnvelope({ tripId: null, targetEventId: stray.eventId, text, now: new Date() })
    }
    const envelope = sentRef.current
    setBusy(true)
    setError(null)
    try {
      await postEvent({ apiBase, token, envelope })
    } catch (err) {
      inFlightRef.current = false
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      return
    }
    onSaved(text)
    if (mountedRef.current) onClose()
  }

  // Enter adds a line in the text area; Cmd+Enter or Ctrl+Enter saves.
  const onFieldKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <Dialog role="dialog" title={editLabel(stray.type) ?? 'Edit'} describedBy={noteId} busy={busy} onClose={onClose}>
      <form ref={formRef} className="dialog-form" onSubmit={submit}>
        <p id={noteId} className="composer-context">
          {EDIT_NOTE}
        </p>
        <label htmlFor={fieldId} className="dialog-label">
          {fieldLabel(stray.type) ?? 'Text'}
        </label>
        <textarea
          id={fieldId}
          value={draft}
          rows={5}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onFieldKeyDown}
        />
        {error && (
          <p className="composer-error" role="alert">
            {error}
          </p>
        )}
        <div className="composer-row">
          <button type="submit" disabled={busy || !changed}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  )
}
