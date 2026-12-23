import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { StrictMode, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from './Dialog'

// Tests set styles on <html> as a page would. Unmount first, so that a dialog
// a failed test left open restores its styles before they are cleared.
afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('style')
})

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

/**
 * An edit dialog whose Delete button opens a confirmation over it. Delete in
 * the confirmation closes both dialogs in one update.
 */
function NestedHost() {
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setEditing(true)}>
        Edit note
      </button>
      {editing && (
        <Dialog role="dialog" title="Edit note" onClose={() => setEditing(false)}>
          <textarea aria-label="Note" />
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.focus()
              setConfirming(true)
            }}
          >
            Delete note…
          </button>
          <button type="button" onClick={() => setEditing(false)}>
            Close
          </button>
          {confirming && (
            <Dialog role="alertdialog" title="Delete this note?" onClose={() => setConfirming(false)}>
              <button
                type="button"
                onClick={() => {
                  setConfirming(false)
                  setEditing(false)
                }}
              >
                Delete
              </button>
              <button type="button" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </Dialog>
          )}
        </Dialog>
      )}
    </>
  )
}

/** Renders the nested host and opens both dialogs, the confirmation last. */
function openNested() {
  render(<NestedHost />)
  const opener = screen.getByRole('button', { name: 'Edit note' })
  opener.focus()
  fireEvent.click(opener)
  fireEvent.click(screen.getByRole('button', { name: 'Delete note…' }))
  return {
    opener,
    edit: () => screen.queryByRole('dialog', { name: 'Edit note' }),
    confirm: () => screen.queryByRole('alertdialog', { name: 'Delete this note?' }),
  }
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

  it('closes on Escape while busy too, as a request can take half a minute', () => {
    const onClose = vi.fn()
    const { rerender } = openDialog({ onClose })
    rerender(<Host busy onClose={onClose} />)
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBe('true')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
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

describe('Dialog opened from another dialog', () => {
  const root = document.documentElement

  it('gives Escape to the dialog on top, and focus back to its opener', () => {
    const { edit, confirm } = openNested()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete' }))

    expect(fireEvent.keyDown(document.activeElement!, { key: 'Escape' })).toBe(false)
    expect(confirm()).toBeNull()
    expect(edit()).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete note…' }))

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(edit()).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit note' }))
  })

  it('keeps Tab and Shift+Tab inside the dialog on top', () => {
    openNested()
    const deleteButton = screen.getByRole('button', { name: 'Delete' })
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })

    expect(fireEvent.keyDown(deleteButton, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(cancelButton)
    fireEvent.keyDown(cancelButton, { key: 'Tab' })
    expect(document.activeElement).toBe(deleteButton)
    fireEvent.keyDown(deleteButton, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(cancelButton)
  })

  it('keeps the page locked until the last dialog closes', () => {
    root.style.overflow = 'clip' // a value the page set before, which the last close restores
    const { edit } = openNested()
    expect(root.style.overflow).toBe('hidden')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(root.style.overflow).toBe('hidden')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(edit()).toBeNull()
    expect(root.style.overflow).toBe('clip')
  })

  it('restores the page when both dialogs close in the same update', () => {
    root.style.overflow = 'clip'
    root.style.setProperty('overscroll-behavior', 'contain')
    const { edit, confirm } = openNested()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(confirm()).toBeNull()
    expect(edit()).toBeNull()
    expect(root.style.overflow).toBe('clip')
    expect(root.style.getPropertyValue('overscroll-behavior')).toBe('contain')
    expect(root.style.getPropertyValue('scrollbar-gutter')).toBe('')
  })
})

describe('Dialog off the screen', () => {
  const root = document.documentElement
  const onClose = vi.fn()
  beforeEach(() => onClose.mockReset())

  function HidingHost({ hidden, busy = false, card = true }: { hidden: boolean; busy?: boolean; card?: boolean }) {
    return (
      <>
        {card && <button type="button">Open</button>}
        <Dialog role="dialog" title="Edit note" hidden={hidden} busy={busy} onClose={onClose}>
          <textarea aria-label="Note" disabled={busy} />
          <button type="button">Close</button>
        </Dialog>
      </>
    )
  }
  const note = () => within(screen.getByRole('dialog', { name: 'Edit note' })).getByRole('textbox') as HTMLTextAreaElement

  /** Shows the dialog from its focused opener, with a text typed into it. */
  function showTyped() {
    const { rerender } = render(<HidingHost hidden />)
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    rerender(<HidingHost hidden={false} />)
    fireEvent.change(note(), { target: { value: 'Low tide at noon' } })
    return { opener, rerender }
  }

  it('gives back the focus, the keys and the page', () => {
    const { opener, rerender } = showTyped()
    expect(document.activeElement).toBe(note())
    expect(root.style.overflow).toBe('hidden')

    rerender(<HidingHost hidden />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('[aria-modal]')).toBeNull() // which turns off the card's arrow keys
    expect(document.activeElement).toBe(opener)
    expect(root.style.overflow).toBe('')
    expect(fireEvent.keyDown(opener, { key: 'Tab' })).toBe(true) // left to the browser
    fireEvent.keyDown(opener, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('lets go of the focus when its opener has left the page', () => {
    const { rerender } = showTyped()
    rerender(<HidingHost hidden card={false} />)
    expect(document.activeElement).toBe(document.body)
  })

  it('comes back as it was, with the focus and the keys', () => {
    const { opener, rerender } = showTyped()
    rerender(<HidingHost hidden />)
    rerender(<HidingHost hidden={false} />)
    expect(note().value).toBe('Low tide at noon')
    expect(document.activeElement).toBe(note())
    fireEvent.keyDown(note(), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<HidingHost hidden />)
    expect(document.activeElement).toBe(opener)
  })

  it('leaves the focus alone when it turns busy or idle out of sight', () => {
    const { opener, rerender } = showTyped()
    rerender(<HidingHost hidden={false} busy />)
    rerender(<HidingHost hidden busy />)
    expect(document.activeElement).toBe(opener)
    rerender(<HidingHost hidden />)
    expect(document.activeElement).toBe(opener)
    rerender(<HidingHost hidden={false} />)
    expect(document.activeElement).toBe(note())
  })

  it('comes back on top of a dialog that opened since', () => {
    // As a question does over the form it is asked from, when it was closed before the form opened.
    const pair = (hidden: boolean, form: boolean) => (
      <>
        <Dialog role="alertdialog" title="Delete this note?" hidden={hidden} onClose={onClose}>
          <button type="button">Cancel</button>
        </Dialog>
        {form && (
          <Dialog role="dialog" title="Edit note" onClose={vi.fn()}>
            <button type="button">Delete note…</button>
          </Dialog>
        )}
      </>
    )
    const { rerender } = render(pair(true, false))
    rerender(pair(true, true))
    rerender(pair(false, true))
    const question = screen.getByRole('alertdialog')
    expect(screen.getByRole('dialog').compareDocumentPosition(question)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(document.activeElement).toBe(within(question).getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(pair(true, true))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete note…' }))
    rerender(pair(true, false))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('comes back busy on the control that is not disabled', () => {
    const { rerender } = showTyped()
    rerender(<HidingHost hidden={false} busy />)
    rerender(<HidingHost hidden busy />)
    rerender(<HidingHost hidden={false} busy />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
  })
})

describe('Dialog that takes the place of another in one update', () => {
  type Shown = 'form' | 'question' | 'note'

  /**
   * An edit form, the question of a delete that opened from it, and the note
   * that stands in for either once the event has left the page. The form
   * waits off the screen under the note, with what is typed into it.
   */
  function Page({ shown, card = true }: { shown: Shown[]; card?: boolean }) {
    const has = (dialog: Shown) => shown.includes(dialog)
    return (
      <>
        {card && <button type="button">Edit note</button>}
        {(has('form') || has('question')) && (
          <Dialog role="dialog" title="Edit note" hidden={has('note') && !has('question')} onClose={vi.fn()}>
            <textarea aria-label="Note" />
            <button type="button">Delete note…</button>
          </Dialog>
        )}
        {has('question') && !has('note') && (
          <Dialog role="alertdialog" title="Delete this note?" onClose={vi.fn()}>
            <button type="button">Cancel</button>
          </Dialog>
        )}
        {has('note') && (
          <Dialog role="dialog" title="Gone" onClose={vi.fn()}>
            <button type="button">Close</button>
          </Dialog>
        )}
      </>
    )
  }

  const opener = () => screen.getByRole('button', { name: 'Edit note' })
  const deleteButton = () => screen.getByRole('button', { name: 'Delete note…' })
  const close = () => screen.getByRole('button', { name: 'Close' })

  /** Opens the dialogs one after the other, each from its focused opener. */
  function open(...dialogs: Shown[]) {
    const { rerender } = render(<Page shown={[]} />)
    const show = (...shown: Shown[]) => rerender(<Page shown={shown} />)
    const showWithoutCard = (...shown: Shown[]) => rerender(<Page shown={shown} card={false} />)
    opener().focus()
    show('form')
    if (dialogs.includes('question')) {
      deleteButton().focus()
      show('form', 'question')
    }
    return { show, showWithoutCard }
  }

  it('keeps the focus, and gives it to the opener of the dialog before it on close', () => {
    const { show } = open('form', 'question')
    show('form', 'question', 'note')
    expect(document.activeElement).toBe(close())
    show('form')
    expect(document.activeElement).toBe(deleteButton())
  })

  it('hands the opener on again when the first dialog comes back', () => {
    const { show } = open('form', 'question')
    show('form', 'question', 'note')
    show('form', 'question')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    show('form')
    expect(document.activeElement).toBe(deleteButton())
    show()
    expect(document.activeElement).toBe(opener())
  })

  it('remembers the opener of a dialog that waits off the screen', () => {
    const { show } = open('form')
    show('form', 'note')
    expect(document.activeElement).toBe(close())
    show('form')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Note' }))
    show()
    expect(document.activeElement).toBe(opener())
  })

  it('passes over an opener that left with the dialog it was in', () => {
    const { show } = open('form', 'question')
    show('note')
    expect(document.activeElement).toBe(close())
    show()
    expect(document.activeElement).toBe(opener())
  })

  it('has no opener when it opens later with the focus nowhere', () => {
    const { show } = open('form')
    show()
    opener().blur()
    show('form')
    show()
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves the focus to the page when no opener is left', () => {
    const { showWithoutCard } = open('form', 'question')
    showWithoutCard('note')
    expect(document.activeElement).toBe(close())
    showWithoutCard()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('Dialog and the focus of what lies behind it', () => {
  // jsdom focuses an element inside an inert one. Browsers do not.
  beforeEach(() => {
    const { focus } = HTMLElement.prototype
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      if (this.closest('[inert]') === null) focus.call(this, options)
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('lets nothing on the page take focus while it is open, and hands focus back on close', () => {
    // The arrows above the iPhone's keyboard move focus without a key press,
    // so the Tab handler hears nothing of them.
    const { opener } = openDialog()
    opener.focus()
    expect(document.activeElement).toBe(field())
    save().focus()
    expect(document.activeElement).toBe(save())

    fireEvent.click(cancel())
    expect(document.activeElement).toBe(opener)
  })

  it('puts the dialog under a confirmation behind it too', () => {
    const { opener, edit } = openNested()
    const note = screen.getByLabelText('Note')
    const deleteButton = screen.getByRole('button', { name: 'Delete' })
    for (const behind of [note, opener]) {
      behind.focus()
      expect(document.activeElement).toBe(deleteButton)
    }

    // Back in the edit dialog, which still has the page behind it.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete note…' }))
    opener.focus()
    expect(document.activeElement).not.toBe(opener)
    note.focus()
    expect(document.activeElement).toBe(note)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(edit()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('hands focus back to the page when both dialogs close in the same update', () => {
    const { opener, edit, confirm } = openNested()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(confirm()).toBeNull()
    expect(edit()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('frees the page under StrictMode, which runs each effect twice', () => {
    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    fireEvent.click(opener)
    opener.focus()
    expect(document.activeElement).toBe(field())
    fireEvent.click(cancel())
    expect(document.activeElement).toBe(opener)
    expect(document.querySelector('[inert]')).toBeNull()
  })

  it('starts in the update that draws the dialog and ends in the one that takes it away', () => {
    // A passive effect would run after the paint: a dialog that shows would
    // lack focus, and a tap on a page that shows no dialog would do nothing.
    const drawn: string[] = []
    function Page() {
      const [open, setOpen] = useState(false)
      const openerRef = useRef<HTMLButtonElement>(null)
      useLayoutEffect(() => {
        const page = openerRef.current?.closest('[inert]') ? 'inert' : 'free'
        drawn.push(`page ${page}, focus in ${document.activeElement?.getAttribute('aria-label') ?? 'the page'}`)
      })
      return (
        <>
          <button type="button" ref={openerRef} onClick={() => setOpen(true)}>
            Open
          </button>
          {open && (
            <Dialog role="dialog" title="Rename trip" onClose={() => setOpen(false)}>
              <input aria-label="Trip name" />
            </Dialog>
          )}
        </>
      )
    }
    render(<Page />)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(drawn).toEqual([
      'page free, focus in the page',
      'page inert, focus in Trip name',
      'page free, focus in the page',
    ])
  })

  it('leaves inert what the page itself had made inert', () => {
    const banner = document.createElement('div')
    banner.setAttribute('inert', '')
    document.body.append(banner)
    try {
      openDialog()
      fireEvent.click(cancel())
      expect(Array.from(document.querySelectorAll('[inert]'))).toEqual([banner])
    } finally {
      banner.remove()
    }
  })
})

describe('Dialog and the page behind it', () => {
  const root = document.documentElement

  it('turns off overscroll on the page while it is open, and restores the old value', () => {
    // WebKit takes the root's overscroll-behavior for the bounce of the web
    // view's scroll view. While the page is pinch-zoomed the view scrolls
    // despite overflow: hidden, and a pull at the top would otherwise reach
    // the app's pull-to-refresh.
    root.style.setProperty('overscroll-behavior', 'contain')
    openDialog()
    expect(root.style.getPropertyValue('overscroll-behavior')).toBe('none')
    fireEvent.click(cancel())
    expect(root.style.getPropertyValue('overscroll-behavior')).toBe('contain')
  })

  describe('in a browser with a visual viewport', () => {
    // A phone in portrait. jsdom lays nothing out: `clientHeight` is 0 there,
    // and it has no `scrollIntoView`.
    const page = { clientHeight: 667 }
    const scrollIntoView = vi.fn()
    let viewport: EventTarget & Record<'offsetLeft' | 'offsetTop' | 'width' | 'height' | 'scale', number>

    beforeEach(() => {
      page.clientHeight = 667
      viewport = Object.assign(new EventTarget(), {
        offsetLeft: 0,
        offsetTop: 0,
        width: 375,
        height: 667,
        scale: 1,
      })
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
      Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => page.clientHeight })
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: scrollIntoView,
      })
    })

    afterEach(() => {
      cleanup()
      Reflect.deleteProperty(window, 'visualViewport')
      Reflect.deleteProperty(root, 'clientHeight')
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      scrollIntoView.mockReset()
    })

    const change = (to: Partial<Record<'offsetLeft' | 'offsetTop' | 'width' | 'height' | 'scale', number>>) => {
      const type = 'height' in to ? 'resize' : 'scroll'
      Object.assign(viewport, to)
      viewport.dispatchEvent(new Event(type))
    }
    const fitted = (...sides: string[]) => {
      const backdrop = screen.getByRole('dialog').parentElement!
      return sides.map((side) => backdrop.style.getPropertyValue(`--viewport-${side}`))
    }

    it('fits the backdrop to what the phone keyboard and pinch zoom leave visible', () => {
      const removeListener = vi.spyOn(viewport, 'removeEventListener')
      openDialog()
      expect(fitted('top', 'left', 'width', 'height')).toEqual(['0px', '0px', '375px', '667px'])

      change({ height: 351 })
      expect(fitted('top', 'left', 'width', 'height')).toEqual(['0px', '0px', '375px', '351px'])

      change({ width: 187.5, height: 175.5, scale: 2 })
      change({ offsetLeft: 40.5, offsetTop: 120 })
      expect(fitted('top', 'left', 'width', 'height')).toEqual(['120px', '40.5px', '187.5px', '175.5px'])

      fireEvent.click(cancel())
      expect(removeListener.mock.calls.map(([type]) => type).sort()).toEqual(['resize', 'scroll'])
    })

    it("keeps clear of the app's tab bar, which covers the end of its web view", () => {
      // The Blog tab: the web view is 758 px high, the bar covers the last 83,
      // and only the root's clientHeight leaves them out.
      page.clientHeight = 675
      viewport.height = 758
      openDialog()
      expect(fitted('height', 'covered')).toEqual(['758px', '83px'])

      // The keyboard covers the bar.
      change({ height: 420 })
      expect(fitted('height', 'covered')).toEqual(['420px', '0px'])

      // Under a pinch zoom the bar takes fewer of the page's pixels.
      change({ height: 379, scale: 2 })
      expect(fitted('height', 'covered')).toEqual(['379px', '41.5px'])
    })

    it('scrolls the field in use back into view when the keyboard opens over it', () => {
      openDialog()
      const field = screen.getByRole('textbox')
      field.focus()
      scrollIntoView.mockClear()

      change({ height: 351 })
      expect(scrollIntoView.mock.contexts).toEqual([field])
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })

      // Closing the keyboard, a pinch and a pan of the zoomed page leave the
      // dialog where it is scrolled to.
      scrollIntoView.mockClear()
      change({ height: 667 })
      change({ width: 187.4, height: 333.3, scale: 2 })
      change({ offsetTop: 100 })
      expect(scrollIntoView).not.toHaveBeenCalled()
    })

    it('scrolls nothing for a keyboard that opens for a field outside the dialog', () => {
      openDialog()
      ;(document.activeElement as HTMLElement).blur()
      change({ height: 351 })
      expect(scrollIntoView).not.toHaveBeenCalled()
    })
  })

  it('leaves the backdrop to the window where the browser has no visual viewport', () => {
    openDialog()
    expect(screen.getByRole('dialog').parentElement!.getAttribute('style')).toBeNull()
  })

  it('locks the page once and restores it once under StrictMode, which runs each effect twice', () => {
    root.style.overflow = 'clip'
    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(root.style.overflow).toBe('hidden')
    expect(root.style.getPropertyValue('overscroll-behavior')).toBe('none')
    fireEvent.click(cancel())
    expect(root.style.overflow).toBe('clip')
    expect(root.style.getPropertyValue('overscroll-behavior')).toBe('')
  })
})
