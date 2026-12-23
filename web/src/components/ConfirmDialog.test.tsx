import { act, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DialogHost } from '../hooks/useDialogRequest'
import { OwnerRequestError } from '../lib/owner'
import { waitToConfirm } from '../test-confirm'
import { CONFIRM_DELAY_MS, ConfirmDialog } from './ConfirmDialog'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

/** A promise the test settles by hand, standing in for a request in flight. */
function deferred() {
  let resolve!: () => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A page that keeps the question on the screen. */
const HOST: DialogHost = { hidden: false, onClose: () => {}, onLeave: () => {}, onFail: () => {} }

/** Renders the question on a page that hides it when it is closed while its request runs. */
function renderConfirm(onConfirm: () => Promise<void> = async () => {}) {
  const onClose = vi.fn()
  const onLeave = vi.fn()
  const onFail = vi.fn<(message: string) => void>()
  const onUnanswered = vi.fn()
  let setHidden!: (hidden: boolean) => void
  function Page() {
    const [hidden, set] = useState(false)
    setHidden = set
    return (
      <ConfirmDialog
        title="Unpublish this trip?"
        body="Hides the trip from the website and MCP. Re-publish brings it back."
        confirmLabel="Unpublish"
        busyLabel="Hiding…"
        onConfirm={onConfirm}
        hidden={hidden}
        onLeave={() => {
          onLeave()
          set(true)
        }}
        onFail={onFail}
        onUnanswered={onUnanswered}
        onClose={onClose}
      />
    )
  }
  const utils = render(<Page />)
  return { onClose, onLeave, onFail, onUnanswered, showAgain: () => act(() => setHidden(false)), ...utils }
}

const dialog = () => screen.getByRole('alertdialog', { name: 'Unpublish this trip?' })
const confirmButton = () => screen.getByRole('button', { name: 'Unpublish' })
const cancelButton = () => screen.getByRole('button', { name: 'Cancel' })
const closeButton = () => screen.getByRole('button', { name: 'Close' })
const busyButton = () => screen.getByRole('button', { name: 'Hiding…' }) as HTMLButtonElement

/** Enter goes down on `button`. The browser clicks a button at each key down that the page lets through. */
async function pressEnter(button: HTMLElement, { repeat = false } = {}) {
  const allowed = fireEvent.keyDown(button, { key: 'Enter', repeat })
  if (allowed) await act(async () => fireEvent.click(button))
}

describe('ConfirmDialog', () => {
  it('is an alertdialog with a title, one describing paragraph and two buttons', () => {
    renderConfirm()
    const describedBy = document.getElementById(dialog().getAttribute('aria-describedby')!)!
    expect(describedBy.tagName).toBe('P')
    expect(describedBy.textContent).toBe(
      'Hides the trip from the website and MCP. Re-publish brings it back.',
    )
    expect(dialog().querySelectorAll('p')).toHaveLength(1)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Unpublish', 'Cancel'])
    expect(screen.getAllByRole('button').every((b) => b.getAttribute('type') === 'button')).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('names its subject between the title and the paragraph, and both describe the dialog', () => {
    render(
      <ConfirmDialog
        title="Delete this note?"
        subject="“Low tide at noon” · Jul 2 · 3:00 PM"
        body="It leaves the page."
        confirmLabel="Delete"
        busyLabel="Deleting…"
        onConfirm={async () => {}}
        {...HOST}
      />,
    )
    const asked = screen.getByRole('alertdialog', { name: 'Delete this note?' })
    const lines = ['“Low tide at noon” · Jul 2 · 3:00 PM', 'It leaves the page.']
    expect([...asked.querySelectorAll('p')].map((p) => p.textContent)).toEqual(lines)
    const ids = asked.getAttribute('aria-describedby')!.split(' ')
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual(lines)
  })

  it('focuses Cancel on open', () => {
    renderConfirm()
    expect(document.activeElement).toBe(cancelButton())
  })

  it('takes no confirm press for the first half second, so a double-click on its opener answers nothing', async () => {
    const onConfirm = vi.fn(async () => {})
    const { onClose } = renderConfirm(onConfirm)
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()
    act(() => void vi.advanceTimersByTime(CONFIRM_DELAY_MS - 1))
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('counts a press from its start, so a slow double-click answers nothing, and starts the half second again', async () => {
    const onConfirm = vi.fn(async () => {})
    renderConfirm(onConfirm)
    act(() => void vi.advanceTimersByTime(CONFIRM_DELAY_MS - 80))
    fireEvent.pointerDown(confirmButton())
    act(() => void vi.advanceTimersByTime(100))
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()

    // The third tap of a quick three comes too early as well.
    act(() => void vi.advanceTimersByTime(CONFIRM_DELAY_MS - 1))
    fireEvent.pointerDown(confirmButton())
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()

    waitToConfirm()
    fireEvent.pointerDown(confirmButton())
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('counts a key from its start too', async () => {
    const onConfirm = vi.fn(async () => {})
    renderConfirm(onConfirm)
    confirmButton().focus()
    fireEvent.keyDown(confirmButton(), { key: ' ' })
    waitToConfirm()
    // The browser clicks the button when the space bar comes up.
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()

    waitToConfirm()
    fireEvent.keyDown(confirmButton(), { key: 'Enter' })
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('takes no repeat of a held Enter for a press', async () => {
    const onConfirm = vi.fn(async () => {})
    renderConfirm(onConfirm)
    confirmButton().focus()
    await pressEnter(confirmButton())
    waitToConfirm()
    await pressEnter(confirmButton(), { repeat: true })
    await pressEnter(confirmButton(), { repeat: true })
    expect(onConfirm).not.toHaveBeenCalled()

    await pressEnter(confirmButton())
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('stays open while the Enter that opened it is held down', async () => {
    const { onClose } = renderConfirm()
    await pressEnter(cancelButton(), { repeat: true })
    expect(onClose).not.toHaveBeenCalled()
    await pressEnter(cancelButton())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('counts a held space bar from its first key down', async () => {
    const onConfirm = vi.fn(async () => {})
    renderConfirm(onConfirm)
    confirmButton().focus()
    fireEvent.keyDown(confirmButton(), { key: ' ' })
    waitToConfirm()
    fireEvent.keyDown(confirmButton(), { key: ' ', repeat: true })
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('counts a stretch in which the page is busy as one step, so a press that waited for it answers nothing', async () => {
    const onConfirm = vi.fn(async () => {})
    renderConfirm(onConfirm)
    // Once it is free again, a page runs each timer that came due once, and the press that waited.
    act(() => void vi.runOnlyPendingTimers())
    fireEvent.pointerDown(confirmButton())
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).not.toHaveBeenCalled()

    waitToConfirm()
    fireEvent.pointerDown(confirmButton())
    await act(async () => fireEvent.click(confirmButton()))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('says the confirm button is unavailable until it takes presses, and keeps it a tab stop', () => {
    renderConfirm()
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true')
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(false)
    expect(cancelButton().hasAttribute('aria-disabled')).toBe(false)

    waitToConfirm()
    expect(confirmButton().hasAttribute('aria-disabled')).toBe(false)
  })

  it('Cancel closes without confirming', () => {
    const onConfirm = vi.fn(async () => {})
    const { onClose } = renderConfirm(onConfirm)
    fireEvent.click(cancelButton())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('Escape closes without confirming', () => {
    const onConfirm = vi.fn(async () => {})
    const { onClose } = renderConfirm(onConfirm)
    fireEvent.keyDown(cancelButton(), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('shows the busy label while onConfirm is pending, and Close in place of Cancel', async () => {
    const request = deferred()
    const { onClose, onLeave } = renderConfirm(() => request.promise)
    const second = cancelButton()
    waitToConfirm()
    fireEvent.click(confirmButton())

    expect(busyButton().disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
    expect(closeButton()).toBe(second)
    expect((closeButton() as HTMLButtonElement).disabled).toBe(false)
    expect(dialog().getAttribute('aria-busy')).toBe('true')
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => request.resolve())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onLeave).not.toHaveBeenCalled()
  })

  it('runs onConfirm once however many times the button is pressed', async () => {
    const request = deferred()
    const onConfirm = vi.fn(() => request.promise)
    renderConfirm(onConfirm)
    waitToConfirm()
    const button = confirmButton()
    // Both presses land before React re-renders the button as disabled.
    act(() => {
      button.click()
      button.click()
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
    await act(async () => request.resolve())
  })

  it('shows a rejection in an alert and stays open for another try', async () => {
    const first = deferred()
    const second = deferred()
    const onConfirm = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { onClose } = renderConfirm(onConfirm)
    waitToConfirm()
    confirmButton().focus()
    fireEvent.click(confirmButton())

    await act(async () => first.reject(new Error('Unpublish failed: trip publishing is owner-only')))
    const error = screen.getByRole('alert')
    expect(error.tagName).toBe('P')
    expect(error.textContent).toBe('Unpublish failed: trip publishing is owner-only')
    expect(onClose).not.toHaveBeenCalled()
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(false)
    expect(cancelButton()).toBeTruthy()
    expect(confirmButton().hasAttribute('aria-disabled')).toBe(false)
    expect(dialog().hasAttribute('aria-busy')).toBe(false)
    expect(document.activeElement).toBe(confirmButton())

    // The retry clears the old error and can succeed.
    fireEvent.click(confirmButton())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onConfirm).toHaveBeenCalledTimes(2)
    await act(async () => second.resolve())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a rejection that is not an Error as text', async () => {
    renderConfirm(() => Promise.reject('offline'))
    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    expect(screen.getByRole('alert').textContent).toBe('offline')
  })

  it('shows an error thrown before onConfirm returns a promise', async () => {
    renderConfirm(() => {
      throw new Error('No API endpoint configured')
    })
    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    expect(screen.getByRole('alert').textContent).toBe('No API endpoint configured')
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(false)
  })

  it('closes after a confirmed action under StrictMode, which runs each effect twice', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <ConfirmDialog
          title="Unpublish this trip?"
          body="Hides the trip."
          confirmLabel="Unpublish"
          busyLabel="Hiding…"
          onConfirm={async () => {}}
          {...HOST}
          onClose={onClose}
        />
      </StrictMode>,
    )
    expect(document.activeElement).toBe(cancelButton())
    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does nothing after it is unmounted mid-request', async () => {
    const request = deferred()
    const { onClose, unmount } = renderConfirm(() => request.promise)
    waitToConfirm()
    fireEvent.click(confirmButton())
    unmount()
    await act(async () => request.resolve())
    expect(onClose).not.toHaveBeenCalled()
  })

  describe('closed while onConfirm is pending', () => {
    const leave = {
      Close: () => fireEvent.click(closeButton()),
      Escape: () => fireEvent.keyDown(dialog(), { key: 'Escape' }),
    }

    /** Confirms, and closes the question while the request is out. */
    function renderLeft(by: keyof typeof leave = 'Close') {
      const request = deferred()
      const onConfirm = vi.fn(() => request.promise)
      const utils = renderConfirm(onConfirm)
      waitToConfirm()
      fireEvent.click(confirmButton())
      leave[by]()
      return { onConfirm, request, ...utils }
    }

    it.each(['Close', 'Escape'] as const)('leaves the screen at %s, and is done once the promise resolves', async (by) => {
      const { request, onClose, onLeave, onFail } = renderLeft(by)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(onLeave).toHaveBeenCalledTimes(1)
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => request.resolve())
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onFail).not.toHaveBeenCalled()
    })

    it('hands a failure to the page, and shows it when it comes back', async () => {
      const { request, onClose, onFail, showAgain } = renderLeft()
      await act(async () => request.reject(new Error('Unpublish failed: HTTP 502')))
      expect(onFail).toHaveBeenCalledTimes(1)
      expect(onFail).toHaveBeenCalledWith('Unpublish failed: HTTP 502')
      expect(onClose).not.toHaveBeenCalled()

      showAgain()
      expect(screen.getByRole('alert').textContent).toBe('Unpublish failed: HTTP 502')
      act(() => void vi.advanceTimersByTime(CONFIRM_DELAY_MS))
      fireEvent.click(cancelButton())
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onFail).toHaveBeenCalledTimes(1)
    })

    it('comes back busy while the promise is pending, and no press runs onConfirm again', async () => {
      const { request, onConfirm, onFail, showAgain } = renderLeft()
      showAgain()
      expect(busyButton().disabled).toBe(true)
      expect(document.activeElement).toBe(closeButton())
      waitToConfirm()
      fireEvent.click(busyButton())
      expect(onConfirm).toHaveBeenCalledTimes(1)

      // On the screen again, it shows the failure itself.
      await act(async () => request.reject(new Error('Unpublish failed: HTTP 502')))
      expect(screen.getByRole('alert').textContent).toBe('Unpublish failed: HTTP 502')
      expect(onFail).not.toHaveBeenCalled()
    })

    it('takes no confirm press for the first half second after it comes back', async () => {
      const { request, onConfirm, showAgain } = renderLeft()
      await act(async () => request.reject(new Error('Unpublish failed: HTTP 502')))
      waitToConfirm()
      showAgain()
      expect(confirmButton().getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(confirmButton())
      expect(onConfirm).toHaveBeenCalledTimes(1)

      waitToConfirm()
      await act(async () => fireEvent.click(confirmButton()))
      expect(onConfirm).toHaveBeenCalledTimes(2)
    })
  })

  it.each([
    ['tells the page when the answer was lost', new Error("Unpublish: couldn't reach the API"), 1],
    ['tells the page when the server failed on the way', new OwnerRequestError('Unpublish failed: HTTP 502', 502), 1],
    ['says nothing of a request that the API refused', new OwnerRequestError('Unpublish failed: no such trip', 404), 0],
  ])('%s, on the screen or off it, as the request can have gone through', async (_case, failure, times) => {
    const { onUnanswered } = renderConfirm(() => Promise.reject(failure))
    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    expect(screen.getByRole('alert').textContent).toBe(failure.message)
    expect(onUnanswered).toHaveBeenCalledTimes(times)
  })

  it('leaves a failure to the page when the press meant for Close comes just after it', async () => {
    const request = deferred()
    const { onClose, onLeave, onFail } = renderConfirm(() => request.promise)
    waitToConfirm()
    fireEvent.click(confirmButton())
    await act(async () => request.reject(new Error('Unpublish failed: HTTP 502')))
    act(() => void vi.advanceTimersByTime(499))
    fireEvent.click(cancelButton())

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(onLeave).toHaveBeenCalledTimes(1)
    expect(onFail).toHaveBeenCalledWith('Unpublish failed: HTTP 502')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('leaves a failure to the page when Close is pressed before the page has drawn it', async () => {
    const request = deferred()
    const { onClose, onLeave, onFail } = renderConfirm(() => request.promise)
    waitToConfirm()
    fireEvent.click(confirmButton())
    const close = closeButton()
    // React draws what happens in here when it ends.
    await act(async () => {
      request.reject(new Error('Unpublish failed: HTTP 502'))
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(screen.queryByRole('alert')).toBeNull()
      close.click()
    })

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(onLeave).toHaveBeenCalledTimes(1)
    expect(onFail).toHaveBeenCalledWith('Unpublish failed: HTTP 502')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes for good once the failure has been on the screen for half a second', async () => {
    const { onClose, onLeave } = renderConfirm(() => Promise.reject(new Error('Unpublish failed: HTTP 502')))
    waitToConfirm()
    await act(async () => fireEvent.click(confirmButton()))
    act(() => void vi.advanceTimersByTime(500))
    fireEvent.click(cancelButton())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onLeave).not.toHaveBeenCalled()
  })
})
