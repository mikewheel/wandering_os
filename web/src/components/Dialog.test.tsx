import { fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, useRef, useState, type FormEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Dialog } from './Dialog'

interface HostProps {
  role?: 'dialog' | 'alertdialog'
  busy?: boolean
  focusCancel?: boolean
  onClose?: () => void
  /** The surrounding form's submit handler. */
  onFormSubmit?: () => void
  /** The surrounding card pane's swipe handlers. */
  onPaneTouch?: () => void
}

/**
 * A card pane with a form, an opener button in the form, and a dialog holding
 * a field and two buttons, rendered from inside the form.
 */
function Host({
  role = 'dialog',
  busy = false,
  focusCancel = false,
  onClose,
  onFormSubmit,
  onPaneTouch,
}: HostProps) {
  const [open, setOpen] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  return (
    <div
      className="card-pane"
      onTouchStart={onPaneTouch}
      onTouchMove={onPaneTouch}
      onTouchEnd={onPaneTouch}
      onTouchCancel={onPaneTouch}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          onFormSubmit?.()
        }}
      >
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
        {open && (
          <Dialog
            role={role}
            title="Rename trip"
            describedBy="rename-help"
            busy={busy}
            initialFocus={focusCancel ? cancelRef : undefined}
            onClose={() => {
              onClose?.()
              setOpen(false)
            }}
          >
            <p id="rename-help">The new name shows on the page.</p>
            <input aria-label="Trip name" disabled={busy} />
            <button type="button" disabled={busy}>
              Save
            </button>
            <button type="button" ref={cancelRef} disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </Dialog>
        )}
      </form>
    </div>
  )
}

/** Renders the host and opens its dialog from the focused opener. */
function openDialog(props: HostProps = {}) {
  const utils = render(<Host {...props} />)
  const opener = screen.getByRole('button', { name: 'Open' })
  opener.focus()
  fireEvent.click(opener)
  return { opener, ...utils }
}

const field = () => screen.getByLabelText('Trip name')
const save = () => screen.getByRole('button', { name: 'Save' })
const cancel = () => screen.getByRole('button', { name: 'Cancel' })

describe('Dialog', () => {
  it('is a modal dialog named by its title', () => {
    openDialog()
    const dialog = screen.getByRole('dialog', { name: 'Rename trip' })
    expect(dialog.tagName).toBe('DIV')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const title = document.getElementById(dialog.getAttribute('aria-labelledby')!)!
    expect(title.textContent).toBe('Rename trip')
    expect(dialog.getAttribute('aria-describedby')).toBe('rename-help')
    expect(dialog.hasAttribute('aria-busy')).toBe(false)
  })

  it('takes the alertdialog role for a confirmation', () => {
    openDialog({ role: 'alertdialog' })
    expect(screen.getByRole('alertdialog', { name: 'Rename trip' })).toBeTruthy()
  })

  it('sits under <body> in the DOM, outside the form and the card pane that rendered it', () => {
    openDialog()
    const dialog = screen.getByRole('dialog')
    expect(dialog.closest('form')).toBeNull()
    expect(dialog.closest('.card-pane')).toBeNull()
    expect(dialog.parentElement!.className).toBe('composer-backdrop')
    expect(dialog.parentElement!.parentElement).toBe(document.body)
  })

  it('keeps submit and touch events from the form and the card pane that rendered it', () => {
    // React passes a portal's events to the React ancestors of the component
    // that rendered it, wherever the portal sits in the DOM.
    const onFormSubmit = vi.fn()
    const onPaneTouch = vi.fn()
    openDialog({ onFormSubmit, onPaneTouch })
    fireEvent.submit(save())
    fireEvent.touchStart(save())
    fireEvent.touchMove(save())
    fireEvent.touchEnd(save())
    fireEvent.touchCancel(field())
    expect(onFormSubmit).not.toHaveBeenCalled()
    expect(onPaneTouch).not.toHaveBeenCalled()

    // The same events from the opener, outside the dialog, still arrive.
    const opener = screen.getByRole('button', { name: 'Open' })
    fireEvent.submit(opener)
    fireEvent.touchStart(opener)
    expect(onFormSubmit).toHaveBeenCalledTimes(1)
    expect(onPaneTouch).toHaveBeenCalledTimes(1)
  })

  it('still delivers submit and touch events to handlers inside the dialog', () => {
    const onInnerSubmit = vi.fn((e: FormEvent) => e.preventDefault())
    const onInnerTouch = vi.fn()
    render(
      <Dialog role="dialog" title="Edit note" onClose={() => {}}>
        <form aria-label="Note form" onSubmit={onInnerSubmit} onTouchStart={onInnerTouch}>
          <button type="submit">Save</button>
        </form>
      </Dialog>,
    )
    fireEvent.submit(screen.getByRole('form', { name: 'Note form' }))
    fireEvent.touchStart(screen.getByRole('button', { name: 'Save' }))
    expect(onInnerSubmit).toHaveBeenCalledTimes(1)
    expect(onInnerTouch).toHaveBeenCalledTimes(1)
  })

  it('moves focus to the first tab stop on open', () => {
    openDialog()
    expect(document.activeElement).toBe(field())
  })

  it('moves focus to initialFocus when one is given', () => {
    openDialog({ focusCancel: true })
    expect(document.activeElement).toBe(cancel())
  })

  it('returns focus to the opener on close', () => {
    const { opener } = openDialog()
    fireEvent.click(cancel())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('moves focus in and back under StrictMode, which runs each effect twice', () => {
    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    fireEvent.click(opener)
    expect(document.activeElement).toBe(field())
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('wraps Tab from the last stop to the first, and Shift+Tab back', () => {
    openDialog()
    cancel().focus()
    expect(fireEvent.keyDown(cancel(), { key: 'Tab' })).toBe(false) // default prevented
    expect(document.activeElement).toBe(field())
    expect(fireEvent.keyDown(field(), { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(cancel())
  })

  it('moves focus itself on every Tab, between stops too', () => {
    // Safari's own Tab skips buttons unless the system's keyboard navigation
    // setting is on, so a move left to the browser can land behind the dialog.
    openDialog()
    expect(fireEvent.keyDown(field(), { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(save())
    expect(fireEvent.keyDown(save(), { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(cancel())
    expect(fireEvent.keyDown(cancel(), { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(save())
  })

  it('treats Option+Tab, which Safari uses to reach buttons and links, as Tab', () => {
    openDialog()
    save().focus()
    expect(fireEvent.keyDown(save(), { key: 'Tab', altKey: true })).toBe(false)
    expect(document.activeElement).toBe(cancel())
    field().focus()
    expect(fireEvent.keyDown(field(), { key: 'Tab', altKey: true, shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(cancel())
  })

  it('passes over a control that refuses focus', () => {
    openDialog()
    // A control hidden by CSS stays in the list of stops but cannot take focus.
    save().focus = () => {}
    fireEvent.keyDown(field(), { key: 'Tab' })
    expect(document.activeElement).toBe(cancel())
    fireEvent.keyDown(cancel(), { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(field())
  })

  it('leaves Tab to an input method that is composing text', () => {
    openDialog()
    expect(fireEvent.keyDown(field(), { key: 'Tab', isComposing: true })).toBe(true)
    expect(document.activeElement).toBe(field())
  })

  it('pulls focus back in when Tab is pressed outside the dialog', () => {
    const { opener } = openDialog()
    opener.focus()
    fireEvent.keyDown(opener, { key: 'Tab' })
    expect(document.activeElement).toBe(field())
    opener.focus()
    fireEvent.keyDown(opener, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(cancel())
  })

  it('leaves Tab alone when it is part of a browser shortcut', () => {
    openDialog()
    cancel().focus()
    expect(fireEvent.keyDown(cancel(), { key: 'Tab', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(cancel(), { key: 'Tab', metaKey: true })).toBe(true)
    expect(document.activeElement).toBe(cancel())
  })

  it('closes on Escape and returns focus to the opener', () => {
    const onClose = vi.fn()
    const { opener } = openDialog({ onClose })
    expect(fireEvent.keyDown(field(), { key: 'Escape' })).toBe(false) // default prevented
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('closes on Escape when focus has left the dialog', () => {
    const onClose = vi.fn()
    openDialog({ onClose })
    ;(document.activeElement as HTMLElement).blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('ignores an Escape that ends text composition or that a control already handled', () => {
    const onClose = vi.fn()
    openDialog({ onClose })
    fireEvent.keyDown(field(), { key: 'Escape', isComposing: true })
    field().addEventListener('keydown', (e) => e.preventDefault(), { once: true })
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('ignores Escape while busy', () => {
    const onClose = vi.fn()
    const { rerender } = openDialog({ onClose })
    rerender(<Host busy onClose={onClose} />)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBe('true')
  })

  it('holds focus on the dialog while its controls are disabled, then hands it back', () => {
    const { rerender } = openDialog()
    save().focus()

    rerender(<Host busy />)
    const dialog = screen.getByRole('dialog')
    expect(document.activeElement).toBe(dialog)
    // Nothing to tab to: focus stays on the dialog in both directions.
    expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false)
    expect(fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(dialog)

    rerender(<Host />)
    expect(document.activeElement).toBe(save())
  })

  it('leaves focus where it is when the focused control stays enabled while busy', () => {
    function KeepsField({ busy }: { busy: boolean }) {
      return (
        <Dialog role="dialog" title="Edit note" busy={busy} onClose={() => {}}>
          <textarea aria-label="Note" />
          <button type="button" disabled={busy}>
            Save
          </button>
        </Dialog>
      )
    }
    const { rerender } = render(<KeepsField busy={false} />)
    const note = screen.getByLabelText('Note')
    expect(document.activeElement).toBe(note)
    rerender(<KeepsField busy />)
    expect(document.activeElement).toBe(note)
    rerender(<KeepsField busy={false} />)
    expect(document.activeElement).toBe(note)
  })

  it('stops the page behind from scrolling while it is open', () => {
    const root = document.documentElement
    root.style.overflow = 'clip' // a value the page set before, which close restores
    openDialog()
    expect(root.style.overflow).toBe('hidden')
    fireEvent.click(cancel())
    expect(root.style.overflow).toBe('clip')
    root.style.overflow = ''
  })

  it('keeps the space of a scrollbar that takes up width, so the page does not shift', () => {
    // jsdom lays nothing out: the root is 0 px wide in a 1024 px window, as if
    // a scrollbar took the rest.
    const root = document.documentElement
    openDialog()
    expect(root.style.getPropertyValue('scrollbar-gutter')).toBe('stable')
    fireEvent.click(cancel())
    expect(root.style.getPropertyValue('scrollbar-gutter')).toBe('')
  })

  it('reserves no space for a scrollbar that takes no width', () => {
    const root = document.documentElement
    Object.defineProperty(root, 'clientWidth', { configurable: true, value: window.innerWidth })
    try {
      openDialog()
      expect(root.style.getPropertyValue('scrollbar-gutter')).toBe('')
    } finally {
      Reflect.deleteProperty(root, 'clientWidth')
    }
  })

  it('keeps focus when the backdrop is pressed', () => {
    openDialog()
    const backdrop = screen.getByRole('dialog').parentElement!
    expect(fireEvent.mouseDown(backdrop)).toBe(false) // default prevented: no blur
    expect(fireEvent.mouseDown(field())).toBe(true)
  })

  it('focuses the dialog itself when it has no tab stops', () => {
    render(
      <Dialog role="dialog" title="Gone" onClose={() => {}}>
        <p>This event is no longer on the page.</p>
      </Dialog>,
    )
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
  })
})
