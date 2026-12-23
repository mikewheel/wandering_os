import { useRef, useState } from 'react'
import { messageOf } from '../lib/owner'
import { useMounted } from './useMounted'

/**
 * The request behind a dialog's main button. `send` runs one at a time, also
 * when a second press comes before the next render. When it resolves the
 * dialog closes; when it rejects the dialog stays open, and `error` has the
 * message. While it runs, `close` does nothing. A dialog that the page
 * removes meanwhile changes nothing more here, and `send`'s own work goes on.
 *
 * @param onClose the dialog is done or was closed; the caller unmounts it
 */
export function useDialogRequest(onClose: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const mounted = useMounted()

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
      setError(messageOf(err))
      setBusy(false)
      return
    }
    if (mounted.current) onClose()
  }

  const close = () => {
    if (!inFlight.current) onClose()
  }

  return { busy, error, send, close }
}
