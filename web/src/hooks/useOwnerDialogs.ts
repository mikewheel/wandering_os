import { useRef, useState } from 'react'
import { failureOf } from '../lib/owner'
import type { DialogHost } from './useDialogRequest'

export type DialogKind = 'insert' | 'edit' | 'delete'

/** The name a request goes by in a failure's message, and what the page says while it runs. */
const WORDS: Record<DialogKind, { name: string; running: string }> = {
  insert: { name: 'Insert', running: 'Inserting' },
  edit: { name: 'Edit', running: 'Saving' },
  delete: { name: 'Delete', running: 'Deleting' },
}

/** A dialog that the page renders, on the screen or off it. */
export interface OwnerDialog<A> {
  /** One for each button: a second press finds the dialog of the first. */
  key: string
  action: A
  /**
   * Set while the dialog is off the screen: what the page says of its
   * request. `line` names the event, and `note` goes next to its buttons.
   */
  away: { line: string; note: string; failed: boolean } | null
}

/**
 * The dialogs behind a page's insert, edit and delete buttons. One that is
 * closed while its request runs stays in the list, off the screen, until the
 * request goes through. After a failure it stays until the owner has gone
 * back to it: it holds what they typed, and a retry sends the same envelope.
 */
export function useOwnerDialogs<A extends { kind: DialogKind }>(keyOf: (action: A) => string) {
  const [dialogs, setDialogs] = useState<readonly OwnerDialog<A>[]>([])
  const [unansweredAt, setUnansweredAt] = useState<number | null>(null)
  // The newest list, ahead of the render that shows it.
  const listRef = useRef(dialogs)
  const commit = (next: readonly OwnerDialog<A>[]) => {
    listRef.current = next
    setDialogs(next)
  }
  const setAway = (key: string, away: OwnerDialog<A>['away']) =>
    commit(listRef.current.map((dialog) => (dialog.key === key ? { ...dialog, away } : dialog)))
  const close = (key: string) => commit(listRef.current.filter((dialog) => dialog.key !== key))
  const resume = (key: string): boolean => {
    const kept = listRef.current.some((dialog) => dialog.key === key)
    if (kept) setAway(key, null)
    return kept
  }

  return {
    dialogs,
    /** When a request last failed that can have gone through. The page's file shows whether it has. */
    unansweredAt,
    /** Shows the dialog kept from an earlier press again. False when there is none. */
    resume,
    /** Shows the dialog for an action: the one kept from an earlier press, or a new one. */
    open: (action: A) => {
      const key = keyOf(action)
      if (!resume(key)) commit([...listRef.current, { key, action, away: null }])
    },
    close,
    clear: () => commit([]),
    isShown: (key: string): boolean => listRef.current.some((dialog) => dialog.key === key && dialog.away === null),
    /** What a dialog takes from the page. `subject` names what its request is about. */
    hostOf: ({ key, action, away }: OwnerDialog<A>, subject: string): DialogHost => {
      const { name, running } = WORDS[action.kind]
      return {
        hidden: away !== null,
        onClose: () => close(key),
        onLeave: () => setAway(key, { line: `${running} ${subject}…`, note: `${running}…`, failed: false }),
        onFail: (message) => setAway(key, { line: failureOf(message, name, subject), note: message, failed: true }),
        onUnanswered: () => setUnansweredAt(Date.now()),
      }
    },
    /**
     * What the page says of the requests whose dialogs are off the screen. A
     * failure counts while `offers` finds the button that leads back to it.
     */
    linesOf: (offers: (action: A) => boolean): string[] =>
      dialogs.flatMap(({ action, away }) => (away && (!away.failed || offers(action)) ? away.line : [])),
  }
}

export type OwnerDialogs<A extends { kind: DialogKind }> = ReturnType<typeof useOwnerDialogs<A>>
