import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { buildDeleteEnvelope, buildEditEnvelope, postEvent, type DeleteEnvelope, type EditEnvelope } from '../lib/owner'
import type { OwnerChange } from '../lib/ownerChanges'
import { deleteLabel, deleteTitle, editLabel, fieldLabel } from '../lib/ownerRules'
import type { Ev, TripMeta } from '../types'
import { ConfirmDialog } from './ConfirmDialog'
import { Dialog } from './Dialog'

const GONE = 'This event is no longer on the page.'
const EDIT_NOTE = 'The page and the AI tools show the new text. The private archive keeps the original.'
const DELETE_NOTE =
  'It leaves the page, the map and the AI tools. This cannot be undone from the website or the app. ' +
  'The private archive keeps the original.'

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

export interface EditEventDialogProps {
  /** The event, looked up by id on each render; undefined once it has left the page. */
  event: Ev | undefined
  trip: TripMeta
  apiBase: string
  token: string
  /** The API accepted the edit, or a delete confirmed from this dialog. */
  onAccepted: (change: OwnerChange) => void
  /** Cancel or Escape was pressed, or the edit was accepted. The caller unmounts the dialog. */
  onClose: () => void
}

/**
 * Edits the text of one event: a note, a caption, a summary, or the trip's
 * name on its trip_start card. For a type that can be deleted it also offers
 * Delete, which asks in a second dialog over this one.
 */
export function EditEventDialog(props: EditEventDialogProps) {
  const [opened] = useState(props.event)
  const title = (opened && editLabel(opened.type)) ?? 'Edit'
  if (!props.event) return <GoneDialog title={title} onClose={props.onClose} />
  return <EditForm {...props} event={props.event} title={title} />
}

function EditForm({
  event,
  trip,
  apiBase,
  token,
  onAccepted,
  onClose,
  title,
}: EditEventDialogProps & { event: Ev; title: string }) {
  const initial = (event.type === 'trip_start' ? trip.name : event.text) ?? ''
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // The envelope of the last attempt. The same text sends it again, so a
  // retry after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<EditEnvelope | null>(null)
  const inFlightRef = useRef(false)
  const mountedRef = useMounted()
  const formRef = useRef<HTMLFormElement>(null)
  const fieldId = useId()
  const noteId = useId()

  const text = draft.trim()
  const changed = text !== initial.trim() && !(event.type === 'trip_start' && text === '')
  const removal = deleteLabel(event.type)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed || inFlightRef.current) return
    inFlightRef.current = true
    if (sentRef.current?.text !== text) {
      sentRef.current = buildEditEnvelope({ tripId: trip.id, targetEventId: event.id, text, now: new Date() })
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
    onAccepted({ kind: 'text', eventId: event.id, text, acceptedAt: Date.now() })
    if (mountedRef.current) onClose()
  }

  // Enter adds a line in a text area; Cmd+Enter or Ctrl+Enter saves.
  const onFieldKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <Dialog role="dialog" title={title} describedBy={noteId} busy={busy} onClose={onClose}>
      <form ref={formRef} className="dialog-form" onSubmit={submit}>
        <p id={noteId} className="composer-context">
          {EDIT_NOTE}
        </p>
        <label htmlFor={fieldId} className="dialog-label">
          {fieldLabel(event.type)}
        </label>
        {event.type === 'trip_start' ? (
          <input
            id={fieldId}
            type="text"
            value={draft}
            autoComplete="off"
            enterKeyHint="done"
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
          />
        ) : (
          <textarea
            id={fieldId}
            value={draft}
            rows={5}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onFieldKeyDown}
          />
        )}
        {error && (
          <p className="composer-error" role="alert">
            {error}
          </p>
        )}
        <div className="composer-row">
          {removal && (
            <button
              type="button"
              className="owner-btn-danger dialog-delete"
              disabled={busy}
              onClick={(e) => {
                // Safari does not focus a clicked button; the confirmation returns focus here.
                e.currentTarget.focus()
                setConfirmingDelete(true)
              }}
            >
              {removal}…
            </button>
          )}
          <button type="submit" disabled={busy || !changed}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
      {confirmingDelete && (
        <DeleteEventDialog
          event={event}
          tripId={trip.id}
          apiBase={apiBase}
          token={token}
          onAccepted={onAccepted}
          onClose={() => setConfirmingDelete(false)}
        />
      )}
    </Dialog>
  )
}

export interface DeleteEventDialogProps {
  /** The event, looked up by id on each render; undefined once it has left the page. */
  event: Ev | undefined
  /** The event's trip; null for a stray, an event outside any trip. */
  tripId: string | null
  apiBase: string
  token: string
  /** The API accepted the delete. */
  onAccepted: (change: OwnerChange) => void
  /** Cancel or Escape was pressed, or the delete was accepted. The caller unmounts the dialog. */
  onClose: () => void
}

/** Asks before deleting one event, and sends the delete. */
export function DeleteEventDialog({ event, tripId, apiBase, token, onAccepted, onClose }: DeleteEventDialogProps) {
  const [opened] = useState(event)
  // Built on the first press and kept, so a retry after a lost answer
  // reaches the API as a duplicate.
  const envelopeRef = useRef<DeleteEnvelope | null>(null)
  const title = (opened && deleteTitle(opened.type)) ?? 'Delete this event?'
  if (!event) return <GoneDialog title={title} onClose={onClose} />

  const confirm = async () => {
    envelopeRef.current ??= buildDeleteEnvelope({ tripId, targetEventId: event.id, now: new Date() })
    await postEvent({ apiBase, token, envelope: envelopeRef.current })
    onAccepted({ kind: 'delete', eventId: event.id, acceptedAt: Date.now() })
  }

  return (
    <ConfirmDialog
      title={title}
      body={DELETE_NOTE}
      confirmLabel="Delete"
      busyLabel="Deleting…"
      onConfirm={confirm}
      onClose={onClose}
    />
  )
}

/** Stands in for a dialog whose event a later fetch no longer has. */
function GoneDialog({ title, onClose }: { title: string; onClose: () => void }) {
  const messageId = useId()
  return (
    <Dialog role="dialog" title={title} describedBy={messageId} onClose={onClose}>
      <p id={messageId} className="composer-context">
        {GONE}
      </p>
      <div className="composer-row">
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  )
}
