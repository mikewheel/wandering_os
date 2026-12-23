import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { typeColor } from '../lib/colors'
import { buildDeleteEnvelope, buildEditEnvelope, postEvent, type DeleteEnvelope, type EditEnvelope } from '../lib/owner'
import { repliesTo, type OwnerChange } from '../lib/ownerChanges'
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
  /**
   * The events on the page. The place picker opens near the nearest one in
   * time, and Delete says whether the bot's reply goes too.
   */
  events: readonly Ev[]
  /** The trip's route, which the place picker draws. */
  route: LineString
  /** The main map's style, for the place picker. */
  styleUrl: string
  apiBase: string
  token: string
  /**
   * The API accepted the edit: one change for each field it changed, with one
   * `acceptedAt`. Or a delete confirmed from this dialog.
   */
  onAccepted: (changes: OwnerChange[]) => void
  /** Cancel or Escape was pressed, or the edit was accepted. The caller unmounts the dialog. */
  onClose: () => void
}

/**
 * Edits one event: the text of a note, a caption, a summary, or the trip's
 * name on its trip_start card; and, for a type that can move, its time and
 * place. One Save sends one `event_edit` with every field that changed. For
 * a type that can be deleted it also offers Delete, which asks in a second
 * dialog over this one.
 *
 * The time field shows and reads the clock at the trip's UTC offset, or in
 * the browser's zone on a page without one, and the note beneath names it.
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
  events,
  route,
  styleUrl,
  apiBase,
  token,
  onAccepted,
  onClose,
  title,
}: EditEventDialogProps & { event: Ev; title: string }) {
  const initial = (event.type === 'trip_start' ? trip.name : event.text) ?? ''
  const movable = canMove(event.type)
  const offset = trip.tzOffsetMin ?? null
  // The time and place the dialog opened with. A later fetch can change the
  // event; a field the owner has not touched still sends nothing.
  const [opened] = useState(() => ({
    time: toLocalInputValue(event.t, offset),
    coords: event.coords,
    lent: event.coordsFrom === 'route',
    center: initialPickerCenter(event, events, route),
  }))
  const [draft, setDraft] = useState(initial)
  const [timeDraft, setTimeDraft] = useState(opened.time)
  const [placeDraft, setPlaceDraft] = useState<PickedPlace>(opened.coords)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // The envelope of the last attempt, and the fields it carries. The same
  // fields send it again, so a retry after a lost answer reaches the API as a
  // duplicate.
  const sentRef = useRef<{ key: string; envelope: EditEnvelope } | null>(null)
  const inFlightRef = useRef(false)
  const mountedRef = useMounted()
  const formRef = useRef<HTMLFormElement>(null)
  const fieldId = useId()
  const noteId = useId()
  const timeId = useId()
  const zoneId = useId()
  const timeProblemId = useId()

  const text = draft.trim()
  const textChanged = text !== initial.trim() && !(event.type === 'trip_start' && text === '')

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

  const changed = textChanged || timeChanged || placeChanged
  const blocked = timeIssue !== null || placeIssue
  const removal = deleteLabel(event.type)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed || blocked || inFlightRef.current) return
    inFlightRef.current = true
    const fields = {
      text: textChanged ? text : null,
      t: timeChanged && pickedT !== null ? pickedT : undefined,
      place: placeChanged ? (placeDraft as LonLat | null) : undefined,
    }
    const key = JSON.stringify(fields)
    if (sentRef.current?.key !== key) {
      const envelope = buildEditEnvelope({ tripId: trip.id, targetEventId: event.id, now: new Date(), ...fields })
      sentRef.current = { key, envelope }
    }
    const { envelope } = sentRef.current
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
    const accepted = { eventId: event.id, acceptedAt: Date.now() }
    const changes: OwnerChange[] = []
    if (fields.text !== null) changes.push({ kind: 'text', ...accepted, text: fields.text, from: initial })
    if (fields.t !== undefined) changes.push({ kind: 'time', ...accepted, t: fields.t, from: event.t })
    if (fields.place !== undefined) {
      const lent = event.coordsFrom === 'route'
      changes.push({ kind: 'place', ...accepted, coords: fields.place, from: event.coords, lent })
    }
    onAccepted(changes)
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
                setConfirmingDelete(true)
              }}
            >
              {removal}…
            </button>
          )}
          <button type="submit" disabled={busy || !changed || blocked}>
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
          replied={events.some((e) => repliesTo(e, event.id))}
          tripId={trip.id}
          apiBase={apiBase}
          token={token}
          onAccepted={(change) => onAccepted([change])}
          onClose={() => setConfirmingDelete(false)}
        />
      )}
    </Dialog>
  )
}

export interface DeleteEventDialogProps {
  /** The event, looked up by id on each render; undefined once it has left the page. */
  event: Ev | undefined
  /** The page shows the bot's reply to the event, which a delete takes along. */
  replied: boolean
  /** The event's trip; null for a stray, an event outside any trip. */
  tripId: string | null
  apiBase: string
  token: string
  /** The API accepted the delete. */
  onAccepted: (change: OwnerChange) => void
  /** Cancel or Escape was pressed, or the delete was accepted. The caller unmounts the dialog. */
  onClose: () => void
}

/** Asks before deleting one event, which it names by its first words and time, and sends the delete. */
export function DeleteEventDialog({
  event,
  replied,
  tripId,
  apiBase,
  token,
  onAccepted,
  onClose,
}: DeleteEventDialogProps) {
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
      subject={eventName(event)}
      body={[LEAVES_NOTE, ...(replied ? [REPLY_NOTE] : []), FINAL_NOTE].join(' ')}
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
