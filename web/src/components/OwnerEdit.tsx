import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useDialogRequest, type DialogHost } from '../hooks/useDialogRequest'
import { typeColor } from '../lib/colors'
import {
  buildDeleteEnvelope,
  buildEditEnvelope,
  postEvent,
  type DeleteEnvelope,
  type EditEnvelope,
  type EditFields,
} from '../lib/owner'
import { showsEdit, type OwnerChange } from '../lib/ownerChanges'
import { canClearPlace, canMove, deleteLabel, deleteTitle, editLabel, eventName, fieldLabel } from '../lib/ownerRules'
import { initialPickerCenter, samePlace, type LonLat } from '../lib/place'
import { pickedTime, readerTime, timeProblem, toLocalInputValue, zoneLabel } from '../lib/tripTime'
import type { Ev, LineString, TripMeta } from '../types'
import { ConfirmDialog } from './ConfirmDialog'
import { Dialog } from './Dialog'
import { PlacePicker, type PickedPlace } from './PlacePicker'

const GONE = 'This event is no longer on the page.'
const EDIT_NOTE = 'The page and the AI tools show the new text. The private archive keeps the original.'
const MOVE_NOTE =
  'The page and the AI tools show the new text, time and place. The private archive keeps the original.'
const LEAVES_NOTE = 'It leaves the page, the map and the AI tools.'
const REPLY_NOTE = "The bot's reply to it is deleted too."
const FINAL_NOTE = 'This cannot be undone from the website or the app. The private archive keeps the original.'

/** The event of a dialog, which a fetch or another change can take off the page while the dialog is open. */
interface DialogEvent {
  /** The event as the page has it now, or as it was when it left. */
  event: Ev
  /** The event has left the page, and this dialog is the one to say so. */
  gone: boolean
}

export interface EditEventDialogProps extends DialogEvent, DialogHost {
  trip: TripMeta
  /** The events on the page. The place picker opens near the nearest one in time. */
  events: readonly Ev[]
  /** The trip's route, which the place picker draws. */
  route: LineString
  /** The main map's style, for the place picker. */
  styleUrl: string
  apiBase: string
  token: string
  /** The API accepted the edit: one change for each field it changed, with one `acceptedAt`. */
  onAccepted: (changes: OwnerChange[]) => void
  /** Delete was pressed. The caller asks in a dialog over this one. */
  onDelete: () => void
}

/**
 * Edits one event: the text of a note, a caption, a summary, or the trip's
 * name on its trip_start card; and, for a type that can move, its time and
 * place. One Save sends one `event_edit` with every field that changed. It
 * also offers Delete for a type that can be deleted.
 *
 * The time field shows and reads the clock at the trip's UTC offset, or in
 * the browser's zone on a page without one, and the note beneath names it.
 */
export function EditEventDialog({
  event,
  gone,
  trip,
  events,
  route,
  styleUrl,
  apiBase,
  token,
  onAccepted,
  onDelete,
  ...host
}: EditEventDialogProps) {
  const initial = (event.type === 'trip_start' ? trip.name : event.text) ?? ''
  const movable = canMove(event.type)
  const offset = trip.tzOffsetMin ?? null
  // The values the dialog opened with. A later fetch can change the event; a
  // field the owner has not touched still sends nothing.
  const [opened] = useState(() => ({
    text: initial.trim(),
    time: toLocalInputValue(event.t, offset),
    coords: event.coords,
    lent: event.coordsFrom === 'route',
    center: initialPickerCenter(event, events, route),
  }))
  const [draft, setDraft] = useState(initial)
  const [timeDraft, setTimeDraft] = useState(opened.time)
  const [placeDraft, setPlaceDraft] = useState<PickedPlace>(opened.coords)
  // The envelope of the last attempt, the fields it carries, and what the owner
  // had entered. The same entries stand for the same fields, also once the page
  // shows the edit, and the same fields send the envelope again. So a retry
  // after a lost answer reaches the API as a duplicate.
  const sentRef = useRef<{ entered: string; fields: EditFields; envelope: EditEnvelope } | null>(null)
  const arrived = sentRef.current !== null && showsEdit(event, initial, sentRef.current.fields)
  const { busy, error, send, close } = useDialogRequest(host, arrived)
  const formRef = useRef<HTMLFormElement>(null)
  const fieldId = useId()
  const noteId = useId()
  const timeId = useId()
  const zoneId = useId()
  const timeProblemId = useId()
  const title = editLabel(event.type) ?? 'Edit'
  // Once an edit was sent, the form stays to say what became of it. Before
  // that it waits off the screen with what the owner entered, as a later file
  // can have the event again.
  const left = gone && !sentRef.current

  const text = draft.trim()
  const textChanged =
    text !== opened.text && text !== initial.trim() && !(event.type === 'trip_start' && text === '')

  // A value that names the same instant, such as one without its ":00"
  // seconds, is no change.
  const now = Date.now()
  const pickedT = movable ? pickedTime(timeDraft, event.t, trip, now) : null
  const timeChanged =
    movable && pickedT !== null && timeDraft !== opened.time && Date.parse(pickedT) !== Date.parse(event.t)
  const timeIssue = !movable
    ? null
    : pickedT === null
      ? 'Enter a date and time.'
      : timeChanged
        ? timeProblem(pickedT, trip, now)
        : null
  const shownT = pickedT ?? event.t
  const reader = readerTime(shownT, offset)
  const zoneNote = `${zoneLabel(offset, shownT)}.${reader ? ` On the page it shows as ${reader}, your local time.` : ''}`

  // A place the route lends is not the event's to remove.
  const canRemovePlace = canClearPlace(event.type) && !opened.lent
  const placeChanged =
    movable &&
    placeDraft !== 'invalid' &&
    !samePlace(placeDraft, opened.coords) &&
    !samePlace(placeDraft, event.coords) &&
    (placeDraft !== null || canRemovePlace)
  const placeIssue = movable && placeDraft === 'invalid'

  const entered = JSON.stringify([text, timeDraft, placeDraft])
  const retry = sentRef.current?.entered === entered
  const canSave = (textChanged || timeChanged || placeChanged || retry) && timeIssue === null && !placeIssue
  const removal = deleteLabel(event.type)

  const save = async () => {
    const sent = sentRef.current
    const fields: EditFields =
      sent?.entered === entered
        ? sent.fields
        : {
            text: textChanged ? text : null,
            t: timeChanged && pickedT !== null ? pickedT : undefined,
            place: placeChanged ? (placeDraft as LonLat | null) : undefined,
          }
    if (JSON.stringify(sent?.fields) !== JSON.stringify(fields)) {
      const envelope = buildEditEnvelope({ tripId: trip.id, targetEventId: event.id, now: new Date(), ...fields })
      sentRef.current = { entered, fields, envelope }
    }
    await postEvent({ apiBase, token, envelope: sentRef.current!.envelope })
    const accepted = { eventId: event.id, acceptedAt: Date.now() }
    const changes: OwnerChange[] = []
    if (fields.text !== null) changes.push({ kind: 'text', ...accepted, text: fields.text, from: initial })
    if (fields.t !== undefined) changes.push({ kind: 'time', ...accepted, t: fields.t, from: event.t })
    if (fields.place !== undefined) {
      const lent = event.coordsFrom === 'route'
      changes.push({ kind: 'place', ...accepted, coords: fields.place, from: event.coords, lent })
    }
    onAccepted(changes)
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (canSave) void send(save)
  }

  // Enter adds a line in a text area; Cmd+Enter or Ctrl+Enter saves.
  const onFieldKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  return (
    <>
      {left && <GoneDialog title={title} onClose={host.onClose} />}
      <Dialog role="dialog" title={title} describedBy={noteId} busy={busy} hidden={host.hidden || left} onClose={close}>
        {/* The dialog checks the time itself. The browser's own check of the time
            field's min and max would block a caption edit on an event whose
            time lies outside the trip. */}
        <form ref={formRef} className="dialog-form" noValidate onSubmit={submit}>
          <p id={noteId} className="composer-context">
            {movable ? MOVE_NOTE : EDIT_NOTE}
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
          {movable && (
            <>
              <label htmlFor={timeId} className="dialog-label">
                Time
              </label>
              <input
                id={timeId}
                type="datetime-local"
                step="1"
                value={timeDraft}
                min={toLocalInputValue(trip.startedAt, offset)}
                max={toLocalInputValue(trip.endedAt ?? new Date().toISOString(), offset)}
                disabled={busy}
                aria-invalid={timeIssue ? true : undefined}
                aria-describedby={timeIssue ? `${zoneId} ${timeProblemId}` : zoneId}
                onChange={(e) => setTimeDraft(e.target.value)}
              />
              <p id={zoneId} className="dialog-hint">
                {zoneNote}
              </p>
              {timeIssue && (
                <p id={timeProblemId} className="composer-error">
                  {timeIssue}
                </p>
              )}
              <fieldset className="dialog-fieldset">
                <legend className="dialog-label">Place</legend>
                <PlacePicker
                  initial={opened.coords}
                  center={opened.center}
                  route={route}
                  styleUrl={styleUrl}
                  color={typeColor(event.type)}
                  canRemove={canRemovePlace}
                  lent={opened.lent}
                  disabled={busy}
                  onChange={setPlaceDraft}
                />
              </fieldset>
            </>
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
                  onDelete()
                }}
              >
                {removal}…
              </button>
            )}
            <button type="submit" disabled={busy || !canSave}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={close}>
              {busy ? 'Close' : 'Cancel'}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  )
}

export interface DeleteEventDialogProps extends DialogEvent, DialogHost {
  /** The page shows the bot's reply to the event, which a delete takes along. */
  replied: boolean
  /** The event's trip; null for a stray, an event outside any trip. */
  tripId: string | null
  apiBase: string
  token: string
  /** The API accepted the delete. */
  onAccepted: (change: OwnerChange) => void
}

/** Asks before deleting one event, which it names by its first words and time, and sends the delete. */
export function DeleteEventDialog({
  event,
  gone,
  replied,
  tripId,
  apiBase,
  token,
  onAccepted,
  ...host
}: DeleteEventDialogProps) {
  // Built on the first press and kept, so a retry after a lost answer
  // reaches the API as a duplicate.
  const envelopeRef = useRef<DeleteEnvelope | null>(null)
  const title = deleteTitle(event.type) ?? 'Delete this event?'
  // Once a delete was sent, the question stays to say what became of it.
  if (gone && !envelopeRef.current) return <GoneDialog title={title} onClose={host.onClose} />

  const confirm = async () => {
    envelopeRef.current ??= buildDeleteEnvelope({ tripId, targetEventId: event.id, now: new Date() })
    await postEvent({ apiBase, token, envelope: envelopeRef.current })
    onAccepted({ kind: 'delete', eventId: event.id, acceptedAt: Date.now() })
  }

  return (
    <ConfirmDialog
      title={title}
      subject={eventName(event)}
      body={[LEAVES_NOTE, ...(replied ? [REPLY_NOTE] : []), FINAL_NOTE].join(' ')}
      confirmLabel="Delete"
      busyLabel="Deleting…"
      onConfirm={confirm}
      {...host}
    />
  )
}

/**
 * Stands in for a dialog whose event has left the page. It can come while the
 * owner types in that dialog, so the focus goes to its text: on the button, the
 * next space would close it and drop what they typed.
 */
export function GoneDialog({ title, onClose }: { title: string; onClose: () => void }) {
  const messageId = useId()
  const messageRef = useRef<HTMLParagraphElement>(null)
  return (
    <Dialog role="dialog" title={title} describedBy={messageId} initialFocus={messageRef} onClose={onClose}>
      <p ref={messageRef} id={messageId} tabIndex={-1} className="composer-context">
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
