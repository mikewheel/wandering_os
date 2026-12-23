import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { useDialogRequest, type DialogHost } from '../hooks/useDialogRequest'
import { Dialog } from './Dialog'

/**
 * How long after the dialog opens its confirm button starts to take presses.
 * The dialog can open with that button under the pointer, where the second
 * press of a double-click or a double-tap lands before anyone has read the
 * question. A press counts from its start, and one that starts too early
 * starts the delay again.
 */
export const CONFIRM_DELAY_MS = 500
/**
 * The delay runs in steps of this length, one after the other. A page that is
 * too busy to draw the question then runs one step late, and the other steps
 * follow, so a press that waited for the page starts too early as well.
 */
const DELAY_STEP_MS = 50

export interface ConfirmDialogProps extends DialogHost {
  title: string
  /**
   * The item the question is about, on a line of its own, where the title
   * fits several: a note's first words and time, or a trip's dates.
   */
  subject?: string
  /** One paragraph on what confirming does. */
  body: string
  confirmLabel: string
  /** Replaces `confirmLabel` while `onConfirm` is pending. */
  busyLabel: string
  /**
   * Does the work. When it resolves the dialog calls `onClose`; when it
   * rejects the dialog stays open and shows the error's message.
   */
  onConfirm: () => Promise<void>
}

/**
 * Asks before an action that is hard to take back. Cancel has focus on open,
 * so a stray Enter or Space does not confirm, and the confirm button takes
 * only a press that starts `CONFIRM_DELAY_MS` later. A key held down is one
 * press, which starts when the key goes down.
 *
 * While `onConfirm` is pending, Close stands in the place of Cancel. It and
 * Escape take the dialog off the screen and leave `onConfirm` to go on.
 */
export function ConfirmDialog({
  title,
  subject,
  body,
  confirmLabel,
  busyLabel,
  onConfirm,
  ...host
}: ConfirmDialogProps) {
  const subjectId = useId()
  const bodyId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [armed, setArmed] = useState(false)
  // Presses that started too early.
  const [early, setEarly] = useState(0)
  const { busy, error, send, close } = useDialogRequest(host)
  const { hidden, onLeave } = host
  // Whether the button took presses when the current one started. Null for one
  // that starts with no pointer or key, as a screen reader's does.
  const startedArmedRef = useRef<boolean | null>(null)

  // Runs again when the dialog comes back on the screen.
  useEffect(() => {
    setArmed(false)
    if (hidden) return
    let steps = CONFIRM_DELAY_MS / DELAY_STEP_MS
    let id: ReturnType<typeof setTimeout>
    const wait = () => {
      id = setTimeout(() => {
        steps -= 1
        if (steps > 0) wait()
        else setArmed(true)
      }, DELAY_STEP_MS)
    }
    wait()
    return () => clearTimeout(id)
  }, [early, hidden])

  const startPress = () => {
    startedArmedRef.current = armed
  }
  const startKeyPress = (e: KeyboardEvent) => {
    if (!e.repeat) startPress()
  }

  const confirm = () => {
    const counts = startedArmedRef.current ?? armed
    startedArmedRef.current = null
    if (counts) void send(onConfirm)
    else setEarly((n) => n + 1)
  }

  return (
    <Dialog
      role="alertdialog"
      title={title}
      describedBy={subject === undefined ? bodyId : `${subjectId} ${bodyId}`}
      busy={busy}
      hidden={hidden}
      initialFocus={cancelRef}
      onClose={close}
    >
      {subject !== undefined && (
        <p id={subjectId} className="dialog-subject">
          {subject}
        </p>
      )}
      <p id={bodyId} className="composer-context">
        {body}
      </p>
      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}
      <div className="composer-row" onKeyDown={ignoreRepeat}>
        {/* aria-disabled, as `disabled` would take the button out of the Tab order. */}
        <button
          type="button"
          disabled={busy}
          aria-disabled={!armed || undefined}
          onPointerDown={startPress}
          onKeyDown={startKeyPress}
          onClick={confirm}
        >
          {busy ? busyLabel : confirmLabel}
        </button>
        <button type="button" ref={cancelRef} disabled={busy && !onLeave} onClick={close}>
          {busy && onLeave ? 'Close' : 'Cancel'}
        </button>
      </div>
    </Dialog>
  )
}

/** A held key repeats, and the browser would click the focused button at each repeat of Enter. */
function ignoreRepeat(e: KeyboardEvent): void {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
}
