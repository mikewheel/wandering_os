import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { tabbableIn, tabTrapTarget } from '../lib/focusTrap'

export interface DialogProps {
  /** `alertdialog` for a confirmation, `dialog` for a form. */
  role: 'dialog' | 'alertdialog'
  /** The heading, which is also the dialog's accessible name. */
  title: string
  /** Id of the element that describes the dialog, or several ids with spaces between, for `aria-describedby`. */
  describedBy?: string
  /** A request is in flight, and the controls that would send another are disabled. */
  busy?: boolean
  /**
   * Off the screen: the dialog keeps what is in it, and lets go of the focus,
   * the keys and the page until it shows again.
   */
  hidden?: boolean
  /** The element that takes focus on open. Defaults to the first tab stop. */
  initialFocus?: RefObject<HTMLElement | null>
  /** Escape was pressed. The caller closes the dialog by unmounting it, or hides it. */
  onClose: () => void
  children: ReactNode
}

/** The panels of the open dialogs, in the order they opened. */
const openPanels: HTMLElement[] = []

/** The inline styles of `<html>` from before the first open dialog locked the page. */
let unlockedPage: { overflow: string; gutter: string; overscroll: string } | null = null

/**
 * Registers an open dialog and returns the function that unregisters it.
 * The first dialog to open locks the page behind, and the last to close
 * restores it, whatever order they close in: an edit dialog and the
 * confirmation opened from it can close in one update, the edit dialog's
 * cleanup first.
 */
function registerOpen(panel: HTMLElement): () => void {
  if (openPanels.length === 0) lockPage()
  openPanels.push(panel)
  return () => {
    const at = openPanels.lastIndexOf(panel)
    if (at !== -1) openPanels.splice(at, 1)
    if (openPanels.length === 0) unlockPage()
  }
}

/** The dialog that opened last, which is drawn on top, gets the keys. */
const isOnTop = (panel: HTMLElement): boolean => openPanels[openPanels.length - 1] === panel

// The page behind stays still: wheel, touch and keys move nothing behind the
// backdrop, and the app's web view has no page to pull down and reload.
function lockPage(): void {
  const root = document.documentElement
  unlockedPage = {
    overflow: root.style.overflow,
    gutter: root.style.getPropertyValue('scrollbar-gutter'),
    overscroll: root.style.getPropertyValue('overscroll-behavior'),
  }
  // A scrollbar that takes up width keeps its space, so the page does not
  // shift sideways when the scrollbar goes.
  if (window.innerWidth > root.clientWidth) root.style.setProperty('scrollbar-gutter', 'stable')
  root.style.overflow = 'hidden'
  // While the page is pinch-zoomed, WebKit lets the web view scroll despite
  // overflow: hidden, and a pull at the top would reach the app's
  // pull-to-refresh. WebKit takes the root's overscroll-behavior for the
  // bounce of that scroll view.
  root.style.setProperty('overscroll-behavior', 'none')
}

function unlockPage(): void {
  if (!unlockedPage) return
  const root = document.documentElement
  root.style.overflow = unlockedPage.overflow
  root.style.setProperty('scrollbar-gutter', unlockedPage.gutter)
  root.style.setProperty('overscroll-behavior', unlockedPage.overscroll)
  unlockedPage = null
}

/**
 * The shell of a modal dialog: a backdrop and a titled panel that keeps
 * keyboard focus inside while it is on the screen.
 *
 * - Focus moves in on open and returns to the element that had it on close.
 *   Safari does not focus a button on click, so an opener that wants focus
 *   back calls `focus()` on itself before it opens the dialog.
 * - Tab and Shift+Tab, with or without Option, cycle through the panel's
 *   controls. The panel moves focus on every press.
 * - Escape calls `onClose`, also while `busy` is set.
 * - A dialog can open another, such as a confirmation over a form. Tab and
 *   Escape act on the one that opened last.
 * - The page behind does not scroll or bounce while any dialog is open.
 * - While `busy` disables the focused control, focus waits on the panel, so
 *   key presses keep reaching the dialog, and returns to the control after.
 * - The backdrop is a child of `<body>`, outside any form or card that opened
 *   it, and stops submit and touch events from the dialog. Other events, such
 *   as clicks and key presses, still reach the React ancestors of the
 *   component that rendered it.
 *
 * A `div` stands in for `<dialog>` because jsdom has no `showModal`.
 */
export function Dialog({
  role,
  title,
  describedBy,
  busy = false,
  hidden = false,
  initialFocus,
  onClose,
  children,
}: DialogProps) {
  const titleId = useId()
  const backdropRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // The control that last had focus, to hand focus back to after `busy`.
  const lastFocusRef = useRef<HTMLElement | null>(null)
  const wasBusyRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // The last child of <body> is drawn on top. A dialog that comes back can
  // have one after it that opened since.
  useLayoutEffect(() => {
    const backdrop = backdropRef.current
    if (!backdrop || hidden) return
    const isBefore = (panel: HTMLElement) =>
      (backdrop.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    if (openPanels.some(isBefore)) document.body.append(backdrop)
  }, [hidden])

  // Focus in on open, back to the opener on close.
  useEffect(() => {
    const panel = panelRef.current
    if (!panel || hidden) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    ;(initialFocus?.current ?? tabbableIn(panel)[0] ?? panel).focus()
    return () => {
      if (opener?.isConnected) opener.focus()
    }
    // Runs each time the dialog shows: the opener is whatever had focus at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden])

  // Locks the page while any dialog is open, and tells the key handler below
  // which dialog is on top.
  useEffect(() => {
    const panel = panelRef.current
    return panel && !hidden ? registerOpen(panel) : undefined
  }, [hidden])

  // The backdrop covers the visible part of the page. On a phone the keyboard
  // and pinch zoom shrink it, which 100dvh does not follow, so the panel would
  // reach under the keyboard; fitted, the panel scrolls inside what is visible.
  useEffect(() => {
    const backdrop = backdropRef.current
    const viewport = window.visualViewport
    if (!backdrop || !viewport) return
    const fit = () => {
      backdrop.style.setProperty('--viewport-top', `${viewport.offsetTop}px`)
      backdrop.style.setProperty('--viewport-left', `${viewport.offsetLeft}px`)
      backdrop.style.setProperty('--viewport-width', `${viewport.width}px`)
      backdrop.style.setProperty('--viewport-height', `${viewport.height}px`)
      // The app's tab bar floats over the end of its web view. Of the heights
      // WebKit gives the page, only the root's clientHeight leaves it out.
      const uncovered = document.documentElement.clientHeight / viewport.scale
      backdrop.style.setProperty('--viewport-covered', `${Math.max(0, viewport.height - uncovered)}px`)
    }
    // The keyboard opens after its field takes focus, and the shorter panel can
    // end above that field. A pinch leaves this height as it is, so zooming
    // does not pull the panel back to the field.
    const heightOnScreen = () => viewport.height * viewport.scale
    let lastHeight = heightOnScreen()
    const resize = () => {
      fit()
      const height = heightOnScreen()
      const shrank = height < lastHeight - 1
      lastHeight = height
      const active = document.activeElement
      if (shrank && active && backdrop.contains(active)) active.scrollIntoView({ block: 'nearest' })
    }
    fit()
    viewport.addEventListener('resize', resize)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', resize)
      viewport.removeEventListener('scroll', fit)
    }
  }, [])

  // Tab stays inside; Escape closes. Listening on the document covers a press
  // made while focus is on <body>. Option+Tab is Safari's Tab to buttons and
  // links; Ctrl+Tab and Cmd+Tab belong to the browser and the system. A
  // dialog under another leaves the keys to the one on top, whose listener
  // runs later.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const panel = panelRef.current
      if (!panel || !isOnTop(panel) || e.defaultPrevented || e.isComposing) return
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        moveFocus(panel, e.shiftKey)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onCloseRef.current()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  // A disabled control cannot hold focus: browsers drop it to <body> or stop
  // sending key events. Park focus on the panel for the length of the request.
  useEffect(() => {
    const panel = panelRef.current
    if (!panel || hidden) return
    const active = document.activeElement
    if (busy) {
      wasBusyRef.current = true
      if (!panel.contains(active) || active?.matches(':disabled')) panel.focus()
    } else if (wasBusyRef.current) {
      wasBusyRef.current = false
      if (active !== panel && panel.contains(active)) return
      const last = lastFocusRef.current
      const back = last?.isConnected && !last.matches(':disabled') ? last : tabbableIn(panel)[0]
      ;(back ?? panel).focus()
    }
  }, [busy, hidden])

  return createPortal(
    <div
      ref={backdropRef}
      className="composer-backdrop"
      hidden={hidden}
      onMouseDown={(e) => {
        // A press on the backdrop would move focus to <body>.
        if (e.target === e.currentTarget) e.preventDefault()
      }}
      // React passes a portal's events on to the ancestors of the component
      // that rendered it. These stop here, after the dialog's own handlers,
      // so a surrounding form does not submit and a card does not swipe.
      onSubmit={stopHere}
      onTouchStart={stopHere}
      onTouchMove={stopHere}
      onTouchEnd={stopHere}
      onTouchCancel={stopHere}
    >
      <div
        ref={panelRef}
        className="composer dialog"
        role={role}
        aria-modal={hidden ? undefined : true}
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        aria-busy={busy || undefined}
        tabIndex={-1}
        onFocus={(e) => {
          if (e.target !== e.currentTarget) lastFocusRef.current = e.target
        }}
      >
        <h2 id={titleId} className="dialog-title">
          {title}
        </h2>
        {children}
      </div>
    </div>,
    document.body,
  )
}

function stopHere(e: SyntheticEvent): void {
  e.stopPropagation()
}

/**
 * Moves focus to the panel's next control, or the previous one, wrapping at
 * the ends. A control hidden by CSS takes no focus and is passed over; when
 * none takes it, the panel does.
 */
function moveFocus(panel: HTMLElement, backward: boolean): void {
  const stops = tabbableIn(panel)
  let from: Element | null = document.activeElement
  for (let tries = 0; tries < stops.length; tries += 1) {
    const to = tabTrapTarget(stops, from, backward, panel)
    to.focus()
    if (document.activeElement === to) return
    from = to
  }
  panel.focus()
}
