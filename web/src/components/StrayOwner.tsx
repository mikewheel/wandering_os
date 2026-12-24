import { useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { useDialogRequest, type DialogHost } from '../hooks/useDialogRequest'
import { useMounted } from '../hooks/useMounted'
import type { OwnerDialogs } from '../hooks/useOwnerDialogs'
import type { AtlasStrayEntry } from '../lib/atlas'
import { buildEditEnvelope, messageOf, postEvent, requestEvent, type EditEnvelope, type OwnerEvent } from '../lib/owner'
import { repliesTo, type OwnerChange } from '../lib/ownerChanges'
import { deleteLabel, editLabel, eventName, fieldLabel } from '../lib/ownerRules'
import { strayExcerpt } from '../lib/strayChanges'
import type { Ev } from '../types'
import { Dialog } from './Dialog'
import { DeleteEventDialog, GoneDialog } from './OwnerEdit'

const EDIT_NOTE = 'The homepage and the AI tools show the new text. The private archive keeps the original.'
const SAVED = 'Saved. The public homepage shows it within two minutes.'
const ALREADY_DELETED = 'This capture is already deleted. It leaves the homepage within two minutes.'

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

/** A dialog that a button of a stray opens. An editor starts from `event`, the API's answer. */
export type StrayAction =
  | { kind: 'edit'; stray: AtlasStrayEntry; event: OwnerEvent }
  | { kind: 'delete'; stray: AtlasStrayEntry }

/** Each stray has one editor and one question, for its row and its popup. */
export const strayDialogKey = ({ kind, stray }: Pick<StrayAction, 'kind' | 'stray'>): string =>
  `${kind} ${stray.eventId}`

export interface StrayOwnerActionsProps {
  stray: AtlasStrayEntry
  /** The page's dialogs, which `StrayDialogs` draws. */
  dialogs: OwnerDialogs<StrayAction>
  apiBase: string
  token: string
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
 * A dialog that is closed while its request runs comes back at the next press
 * of its button. Until then the buttons have the request's progress under
 * them. The line under the "Stray captures" heading speaks it, so it has no
 * live region here.
 */
export function StrayOwnerActions({
  stray,
  dialogs,
  apiBase,
  token,
  editPending,
  describedBy,
}: StrayOwnerActionsProps) {
  const [loading, setLoading] = useState(false)
  // Why the last press of Edit opened no editor.
  const [refusal, setRefusal] = useState('')
  // A second press can come before the render that shows the first.
  const loadingRef = useRef(false)
  const mountedRef = useMounted()
  const rootRef = useRef<HTMLDivElement>(null)
  const edit = editLabel(stray.type)
  const remove = deleteLabel(stray.type)
  const kept = dialogs.dialogs.filter(({ action }) => action.stray.eventId === stray.eventId)
  const editing = loading || kept.some(({ action }) => action.kind === 'edit')

  /** Focus is on a control outside the stray's buttons: in a dialog, a text field, another stray's buttons. */
  const movedOn = () => {
    const active = document.activeElement
    return active !== null && active !== document.body && !rootRef.current?.contains(active)
  }

  const startEdit = async (e: MouseEvent<HTMLButtonElement>) => {
    // Safari does not focus a clicked button; the editor returns focus here.
    e.currentTarget.focus()
    if (loadingRef.current) return
    setRefusal('')
    if (dialogs.resume(strayDialogKey({ kind: 'edit', stray }))) return
    loadingRef.current = true
    setLoading(true)
    let answer: OwnerEvent | null = null
    try {
      answer = await requestEvent({ apiBase, token, eventId: stray.eventId })
    } catch (err) {
      if (mountedRef.current) setRefusal(messageOf(err))
    }
    loadingRef.current = false
    if (!mountedRef.current) return
    setLoading(false)
    if (answer?.deleted) setRefusal(ALREADY_DELETED)
    else if (answer && !movedOn()) dialogs.open({ kind: 'edit', stray, event: answer })
  }

  const startDelete = (e: MouseEvent<HTMLButtonElement>) => {
    // The confirmation returns focus here.
    e.currentTarget.focus()
    setRefusal('')
    dialogs.open({ kind: 'delete', stray })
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
        {refusal || (editPending && !editing ? SAVED : '')}
      </p>
      {kept.map(({ key, away }) =>
        away ? (
          <p key={key} className="atlas-stray-owner-status">
            {away.note}
          </p>
        ) : null,
      )}
    </div>
  )
}

export interface StrayDialogsProps {
  dialogs: OwnerDialogs<StrayAction>
  /** The strays on the page. */
  strays: readonly AtlasStrayEntry[]
  apiBase: string
  token: string
  /** The API accepted an edit or a delete of the stray, whose dialog was on the screen or had been closed. */
  onAccepted: (stray: AtlasStrayEntry, change: OwnerChange, onScreen: boolean) => void
  /**
   * A dialog is done or off the screen, and the buttons that opened it can have left with the stray. `show` is set
   * when the stray is gone and the dialog was on the screen.
   */
  onDone: (show: boolean) => void
}

/**
 * The dialogs that the buttons of the strays open. The page draws them once,
 * outside the rows and the popup, which can go while a request runs. The edit
 * and the delete carry the stray's trip, which is none.
 */
export function StrayDialogs({ dialogs, strays, apiBase, token, onAccepted, onDone }: StrayDialogsProps) {
  // The dialogs that were on the screen when their request went through. `accept` closes them before `onClose` runs.
  const closedOnScreen = useRef(new Set<string>())
  return dialogs.dialogs.map((dialog) => {
    const { key, action } = dialog
    const current = strays.find((s) => s.eventId === action.stray.eventId)
    const stray = current ?? action.stray
    const host = dialogs.hostOf(dialog, eventName(stray))
    const onClose = () => {
      const shown = dialogs.isShown(key)
      host.onClose()
      // A stray that left while its dialog was open can be back by now, without the button that had the focus.
      if (!current || shown) onDone(!current && (shown || closedOnScreen.current.has(key)))
    }
    const onLeave = () => {
      host.onLeave()
      onDone(!current)
    }
    const accept = (change: OwnerChange) => {
      const onScreen = dialogs.isShown(key)
      if (onScreen) closedOnScreen.current.add(key)
      else closedOnScreen.current.delete(key)
      dialogs.close(key)
      onAccepted(stray, change, onScreen)
    }
    const props = { ...host, onClose, onLeave, gone: !current, apiBase, token }
    if (action.kind === 'edit') {
      return <StrayEditDialog key={key} {...props} stray={stray} event={action.event} onAccepted={accept} />
    }
    const replied = strays.some((other) => repliesTo(other, stray.eventId))
    return (
      <DeleteEventDialog
        key={key}
        {...props}
        event={strayEvent(stray)}
        replied={replied}
        tripId={null}
        onAccepted={accept}
      />
    )
  })
}

interface StrayEditDialogProps extends DialogHost {
  /** The stray as the page has it now, or as it was when it left. */
  stray: AtlasStrayEntry
  /** The stray has left the page. */
  gone: boolean
  /** The API's answer, whose text the editor starts from. */
  event: OwnerEvent
  apiBase: string
  token: string
  /** The API accepted the edit. */
  onAccepted: (change: OwnerChange) => void
}

/** Edits the text of one stray: a note, or the caption of a photo, voice note or video. */
function StrayEditDialog({ stray, gone, event, apiBase, token, onAccepted, ...host }: StrayEditDialogProps) {
  const initial = event.text ?? ''
  const [draft, setDraft] = useState(initial)
  // The envelope of the last attempt, and what the page showed of the stray's
  // text when it was built. The same text sends it again, so a retry after a
  // lost answer reaches the API as a duplicate.
  const sentRef = useRef<{ text: string; from: string | null; envelope: EditEnvelope } | null>(null)
  const sent = sentRef.current
  const excerpt = sent && strayExcerpt(sent.text)
  // The page shows the first 200 characters, and cannot tell whether an edit that leaves those as they were has arrived.
  const arrived = sent !== null && excerpt !== sent.from && excerpt === stray.text
  const { busy, error, send, close } = useDialogRequest(host, arrived)
  const formRef = useRef<HTMLFormElement>(null)
  const fieldId = useId()
  const noteId = useId()
  const title = editLabel(stray.type) ?? 'Edit'
  // Once an edit was sent, the form stays to say what became of it.
  if (gone && !sentRef.current) return <GoneDialog title={title} onClose={host.onClose} />

  const text = draft.trim()
  const changed = text !== initial.trim()

  const save = async () => {
    if (sentRef.current?.text !== text) {
      const envelope = buildEditEnvelope({ tripId: null, targetEventId: stray.eventId, text, now: new Date() })
      sentRef.current = { text, from: stray.text, envelope }
    }
    await postEvent({ apiBase, token, envelope: sentRef.current.envelope })
    onAccepted({ kind: 'text', eventId: stray.eventId, text, from: stray.text ?? '', acceptedAt: Date.now() })
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (changed) void send(save)
  }

  // Enter adds a line in the text area; Cmd+Enter or Ctrl+Enter saves.
  const onFieldKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <Dialog role="dialog" title={title} describedBy={noteId} busy={busy} hidden={host.hidden} onClose={close}>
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
          <button type="button" onClick={close}>
            {busy ? 'Close' : 'Cancel'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
