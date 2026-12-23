import { useEffect, useId, useRef, useState } from 'react'
import { Dialog } from './Dialog'

/**
 * How long after the dialog opens its confirm button starts to take presses.
 * The dialog can open with that button under the pointer, where the second
 * press of a double-click or a double-tap lands before anyone has read the
 * question.
 */
export const CONFIRM_DELAY_MS = 500

export interface ConfirmDialogProps {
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
  /** Cancel or Escape was pressed, or `onConfirm` resolved. The caller unmounts the dialog. */
  onClose: () => void
}

/**
 * Asks before an action that is hard to take back. Cancel has focus on open,
 * so a stray Enter or Space does not confirm, and the confirm button takes
 * its first press `CONFIRM_DELAY_MS` later.
 */
export function ConfirmDialog({
  title,
  subject,
  body,
  confirmLabel,
  busyLabel,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const subjectId = useId()
  const bodyId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Refs, because a second press or an unmount can come before the next render.
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const id = setTimeout(() => setArmed(true), CONFIRM_DELAY_MS)
    return () => clearTimeout(id)
  }, [])

  const runConfirm = async () => {
    if (!armed || inFlightRef.current) return
    inFlightRef.current = true
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
    } catch (err) {
      if (!mountedRef.current) return
      inFlightRef.current = false
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      return
    }
    if (mountedRef.current) onClose()
  }

  return (
    <Dialog
      role="alertdialog"
      title={title}
      describedBy={subject === undefined ? bodyId : `${subjectId} ${bodyId}`}
      busy={busy}
      initialFocus={cancelRef}
      onClose={onClose}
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
      <div className="composer-row">
        {/* aria-disabled, as `disabled` would take the button out of the Tab order. */}
        <button type="button" disabled={busy} aria-disabled={!armed || undefined} onClick={runConfirm}>
          {busy ? busyLabel : confirmLabel}
        </button>
        <button type="button" ref={cancelRef} disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  )
}
