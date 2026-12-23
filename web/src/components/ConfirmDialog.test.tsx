import { act, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitToConfirm } from '../test-confirm'
import { CONFIRM_DELAY_MS, ConfirmDialog } from './ConfirmDialog'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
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

function renderConfirm(onConfirm: () => Promise<void> = async () => {}) {
  const onClose = vi.fn()
  const utils = render(
    <ConfirmDialog
      title="Unpublish this trip?"
      body="Hides the trip from the website and MCP. Re-publish brings it back."
      confirmLabel="Unpublish"
      busyLabel="Hiding…"
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  )
  return { onClose, ...utils }
}

const dialog = () => screen.getByRole('alertdialog', { name: 'Unpublish this trip?' })
const confirmButton = () => screen.getByRole('button', { name: 'Unpublish' })
const cancelButton = () => screen.getByRole('button', { name: 'Cancel' })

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
        onClose={vi.fn()}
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

  it('shows the busy label with both buttons disabled while onConfirm is pending', async () => {
    const request = deferred()
    const { onClose } = renderConfirm(() => request.promise)
    waitToConfirm()
    fireEvent.click(confirmButton())

    const busy = screen.getByRole('button', { name: 'Hiding…' })
    expect((busy as HTMLButtonElement).disabled).toBe(true)
    expect((cancelButton() as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull()
    expect(dialog().getAttribute('aria-busy')).toBe('true')

    // Nothing closes the dialog until the request settles.
    fireEvent.keyDown(dialog(), { key: 'Escape' })
    fireEvent.click(cancelButton())
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => request.resolve())
    expect(onClose).toHaveBeenCalledTimes(1)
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
    expect((cancelButton() as HTMLButtonElement).disabled).toBe(false)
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
})
