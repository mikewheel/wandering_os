import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useOwnerDialogs, type DialogKind } from './useOwnerDialogs'

/** An action on the event `id`. */
interface Action {
  kind: DialogKind
  id: string
  /** Tells one press from another. */
  press?: number
}

function renderDialogs() {
  const { result } = renderHook(() => useOwnerDialogs<Action>(({ kind, id }) => `${kind} ${id}`))
  const at = (key: string) => {
    const dialog = result.current.dialogs.find((d) => d.key === key)
    if (!dialog) throw new Error(`no dialog ${key}`)
    return { dialog, host: result.current.hostOf(dialog, `“${dialog.action.id}”`) }
  }
  return {
    result,
    at,
    keys: () => result.current.dialogs.map(({ key }) => key),
    lines: (offers: (action: Action) => boolean = () => true) => result.current.linesOf(offers),
    shown: () => result.current.dialogs.filter(({ key }) => !at(key).host.hidden).map(({ key }) => key),
    open: (action: Action) => act(() => result.current.open(action)),
    leave: (key: string) => act(() => at(key).host.onLeave()),
    fail: (key: string, message: string) => act(() => at(key).host.onFail(message)),
  }
}

describe('useOwnerDialogs', () => {
  it('keeps a dialog that was closed while its request runs, and says what runs', () => {
    const { keys, open, leave, lines, shown } = renderDialogs()
    open({ kind: 'edit', id: 'tide' })
    expect(shown()).toEqual(['edit tide'])
    expect(lines()).toEqual([])

    leave('edit tide')
    expect(keys()).toEqual(['edit tide'])
    expect(shown()).toEqual([])
    expect(lines()).toEqual(['Saving “tide”…'])
  })

  it.each([
    ['insert', 'Inserting “tide”…', 'Insert of “tide” failed: HTTP 502'],
    ['edit', 'Saving “tide”…', 'Edit of “tide” failed: HTTP 502'],
    ['delete', 'Deleting “tide”…', 'Delete of “tide” failed: HTTP 502'],
  ] as const)('says that an %s runs, and then why it failed, with and without the name', (kind, running, failed) => {
    const { at, open, leave, lines, fail } = renderDialogs()
    const key = `${kind} tide`
    open({ kind, id: 'tide' })
    leave(key)
    expect(lines()).toEqual([running])
    expect(at(key).dialog.away?.note).toBe(running.replace(' “tide”', ''))
    const message = failed.replace(' of “tide”', '')
    fail(key, message)
    expect(lines()).toEqual([failed])
    expect(at(key).dialog.away?.note).toBe(message)
  })

  it('drops the failure of a dialog whose button has left the page, and keeps what runs', () => {
    const { open, leave, lines, fail } = renderDialogs()
    for (const id of ['tide', 'pier']) {
      open({ kind: 'edit', id })
      leave(`edit ${id}`)
    }
    fail('edit tide', 'Edit failed: HTTP 502')
    expect(lines(({ id }) => id === 'tide')).toEqual(['Edit of “tide” failed: HTTP 502', 'Saving “pier”…'])
    expect(lines(() => false)).toEqual(['Saving “pier”…'])
  })

  it('shows the kept dialog again at the next press of its button, in place of a new one', () => {
    const { at, keys, open, leave, fail, lines, shown } = renderDialogs()
    open({ kind: 'edit', id: 'tide', press: 1 })
    leave('edit tide')
    open({ kind: 'edit', id: 'tide', press: 2 })
    expect(keys()).toEqual(['edit tide'])
    expect(shown()).toEqual(['edit tide'])
    expect(at('edit tide').dialog.action.press).toBe(1)
    expect(lines()).toEqual([])

    leave('edit tide')
    fail('edit tide', 'Edit failed: HTTP 502')
    open({ kind: 'edit', id: 'tide', press: 3 })
    expect(keys()).toEqual(['edit tide'])
    expect(shown()).toEqual(['edit tide'])
    expect(lines()).toEqual([])
  })

  it('goes on with a dialog kept for an earlier press, and says when there is none', () => {
    const { result, at, keys, open, leave, shown } = renderDialogs()
    const resume = (key: string) => {
      let kept = false
      act(() => void (kept = result.current.resume(key)))
      return kept
    }
    expect(resume('edit tide')).toBe(false)
    expect(keys()).toEqual([])

    open({ kind: 'edit', id: 'tide' })
    leave('edit tide')
    expect(resume('edit tide')).toBe(true)
    expect(shown()).toEqual(['edit tide'])
    act(() => at('edit tide').host.onClose())
    expect(resume('edit tide')).toBe(false)
  })

  it('keeps one dialog for each kind and event, and closes them one by one or all at once', () => {
    const { result, at, keys, open, leave } = renderDialogs()
    open({ kind: 'edit', id: 'tide' })
    leave('edit tide')
    open({ kind: 'delete', id: 'tide' })
    leave('delete tide')
    open({ kind: 'edit', id: 'pier' })
    expect(keys()).toEqual(['edit tide', 'delete tide', 'edit pier'])
    expect(result.current.isShown('edit pier')).toBe(true)
    expect(result.current.isShown('edit tide')).toBe(false)
    expect(result.current.isShown('edit gull')).toBe(false)

    act(() => at('edit tide').host.onClose())
    expect(keys()).toEqual(['delete tide', 'edit pier'])
    act(() => result.current.clear())
    expect(keys()).toEqual([])
    expect(result.current.isShown('edit pier')).toBe(false)
  })

  it('knows of a dialog that opened or left before the page has drawn it', () => {
    const { result, at } = renderDialogs()
    act(() => {
      result.current.open({ kind: 'edit', id: 'tide' })
      expect(result.current.isShown('edit tide')).toBe(true)
    })
    act(() => {
      at('edit tide').host.onLeave()
      expect(result.current.isShown('edit tide')).toBe(false)
    })
  })
})
