import { useEffect, useId, useRef, useState } from 'react'
import { Dialog } from './Dialog'

export interface ConfirmDialogProps {
  title: string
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
 * so a stray Enter or Space does not confirm.
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  busyLabel,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const bodyId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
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

  const runConfirm = async () => {
    if (inFlightRef.current) return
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
      describedBy={bodyId}
      busy={busy}
      initialFocus={cancelRef}
      onClose={onClose}
    >
      <p id={bodyId} className="composer-context">
        {body}
      </p>
      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}
      <div className="composer-row">
        <button type="button" disabled={busy} onClick={runConfirm}>
          {busy ? busyLabel : confirmLabel}
        </button>
        <button type="button" ref={cancelRef} disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  )
}
