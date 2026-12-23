import { useEffect, useRef, useState } from 'react'
import { messageOf } from '../lib/owner'
import { useMounted } from './useMounted'

/** A failure that has been on the screen for less than this counts as unread when the dialog is closed. */
const UNREAD_MS = 500

/** How a page keeps a dialog whose request can outlast it. */
export interface DialogHost {
  /** The dialog is off the screen. The page hides it after `onLeave`, and shows it to go on with it. */
  hidden?: boolean
  /** The dialog is done: its request went through, or it was closed with none running. The caller unmounts it. */
  onClose: () => void
  /**
   * The dialog was closed while its request runs, which goes on. The caller
   * hides the dialog and says what is running. Without this the dialog stays
   * open until the request has settled.
   */
  onLeave?: () => void
  /** The request of a dialog that is off the screen failed. The caller says so. */
  onFail?: (message: string) => void
}

/**
 * The request behind a dialog's main button. `send` runs one at a time, also
 * when a second press comes before the next render. When it resolves, the
 * dialog is done. When it rejects, `error` has the message, and a dialog off
 * the screen hands it to the page too. So does one that is closed just after
 * its request failed: that press was meant for the running request.
 *
 * A dialog that the page removes while its request runs reports nothing more,
 * and the work in `send` goes on.
 */
export function useDialogRequest(host: DialogHost) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  // Closed while the request ran, ahead of the render that hides the dialog.
  const away = useRef(false)
  // When the last failure showed in the dialog, unless the page has said it.
  const failedAt = useRef(0)
  const mounted = useMounted()
  // The newest callbacks: a request can outlive the render that sent it.
  const hostRef = useRef(host)
  hostRef.current = host

  useEffect(() => {
    if (!host.hidden) away.current = false
  }, [host.hidden])

  const send = async (task: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (err) {
      inFlight.current = false
      if (!mounted.current) return
      const message = messageOf(err)
      failedAt.current = away.current ? 0 : Date.now()
      setError(message)
      setBusy(false)
      if (away.current) hostRef.current.onFail?.(message)
      return
    }
    inFlight.current = false
    if (mounted.current) hostRef.current.onClose()
  }

  const close = () => {
    const { onClose, onLeave, onFail } = hostRef.current
    if (inFlight.current) {
      if (!onLeave) return
      away.current = true
      onLeave()
    } else if (error !== null && onFail && Date.now() - failedAt.current < UNREAD_MS) {
      onLeave?.()
      onFail(error)
    } else {
      onClose()
    }
  }

  return { busy, error, send, close }
}
