import { useEffect, useRef, useState } from 'react'
import { canHaveGoneThrough, messageOf } from '../lib/owner'
import { useMounted } from './useMounted'

/** A failure that has been on the screen for less than this counts as unread when the dialog is closed. */
const UNREAD_MS = 500

/** How a page keeps a dialog whose request can outlast it. */
export interface DialogHost {
  /** The dialog is off the screen. The page hides it after `onLeave`, and shows it to go on with it. */
  hidden: boolean
  /** The dialog is done: its request went through, or it was closed with none running. The caller unmounts it. */
  onClose: () => void
  /**
   * The dialog was closed while its request runs, which goes on. The caller
   * hides the dialog and says what is running.
   */
  onLeave: () => void
  /** The request of a dialog that is off the screen failed. The caller says so. */
  onFail: (message: string) => void
  /** The request failed, and it can have gone through. The caller looks whether the page's file has it. */
  onUnanswered?: () => void
}

/**
 * The request behind a dialog's main button. `send` runs one at a time, also
 * when a second press comes before the next render. When it resolves, the
 * dialog is done. When it rejects, `error` has the message, and a dialog off
 * the screen hands it to the page too. So does one that is closed just after
 * its request failed: that press was meant for the running request.
 *
 * `arrived` says that the page shows what was last sent. A failed request
 * whose answer was lost has gone through then, so a dialog off the screen is
 * done. One on the screen stays for the owner to close.
 *
 * A dialog that the page removes while its request runs reports nothing more,
 * and the work in `send` goes on.
 */
export function useDialogRequest(host: DialogHost, arrived = false) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  // Closed while the request ran, ahead of the render that hides the dialog.
  const away = useRef(false)
  // The last failure and when it came, unless the page has said it. A press on
  // Close can be handled before the render that shows it.
  const unsaid = useRef<{ message: string; at: number } | null>(null)
  const mounted = useMounted()
  // The newest callbacks: a request can outlive the render that sent it.
  const hostRef = useRef(host)
  hostRef.current = host

  useEffect(() => {
    if (!host.hidden) away.current = false
  }, [host.hidden])

  const wentThrough = arrived && host.hidden && error !== null
  useEffect(() => {
    if (wentThrough) hostRef.current.onClose()
  }, [wentThrough])

  const send = async (task: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    unsaid.current = null
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (err) {
      inFlight.current = false
      if (!mounted.current) return
      const message = messageOf(err)
      unsaid.current = away.current ? null : { message, at: Date.now() }
      setError(message)
      setBusy(false)
      if (away.current) hostRef.current.onFail(message)
      if (canHaveGoneThrough(err)) hostRef.current.onUnanswered?.()
      return
    }
    inFlight.current = false
    if (mounted.current) hostRef.current.onClose()
  }

  const close = () => {
    const { onClose, onLeave, onFail } = hostRef.current
    const failure = unsaid.current
    if (inFlight.current) {
      away.current = true
      onLeave()
    } else if (failure && Date.now() - failure.at < UNREAD_MS) {
      unsaid.current = null
      onLeave()
      onFail(failure.message)
    } else {
      onClose()
    }
  }

  return { busy, error, send, close }
}
