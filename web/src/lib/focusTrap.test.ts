import { afterEach, describe, expect, it } from 'vitest'
import { focusHolder, nothingHasFocus, tabbableIn, tabTrapTarget } from './focusTrap'

describe('tabTrapTarget', () => {
  const stops = ['first', 'middle', 'last']
  const dialog = 'dialog'

  it('wraps Tab on the last stop to the first', () => {
    expect(tabTrapTarget(stops, 'last', false, dialog)).toBe('first')
  })

  it('wraps Shift+Tab on the first stop to the last', () => {
    expect(tabTrapTarget(stops, 'first', true, dialog)).toBe('last')
  })

  it('moves Tab to the next stop and Shift+Tab to the previous one', () => {
    expect(tabTrapTarget(stops, 'first', false, dialog)).toBe('middle')
    expect(tabTrapTarget(stops, 'middle', false, dialog)).toBe('last')
    expect(tabTrapTarget(stops, 'middle', true, dialog)).toBe('first')
    expect(tabTrapTarget(stops, 'last', true, dialog)).toBe('middle')
  })

  it('brings focus in from outside: the first stop for Tab, the last for Shift+Tab', () => {
    expect(tabTrapTarget(stops, 'a button behind the dialog', false, dialog)).toBe('first')
    expect(tabTrapTarget(stops, 'a button behind the dialog', true, dialog)).toBe('last')
    expect(tabTrapTarget(stops, null, false, dialog)).toBe('first')
  })

  it('moves off the dialog element itself to a stop in either direction', () => {
    expect(tabTrapTarget(stops, dialog, false, dialog)).toBe('first')
    expect(tabTrapTarget(stops, dialog, true, dialog)).toBe('last')
  })

  it('keeps focus on the only stop', () => {
    expect(tabTrapTarget(['only'], 'only', false, dialog)).toBe('only')
    expect(tabTrapTarget(['only'], 'only', true, dialog)).toBe('only')
  })

  it('keeps focus on the dialog when it has no stops', () => {
    expect(tabTrapTarget([], 'a disabled button', false, dialog)).toBe(dialog)
    expect(tabTrapTarget([], dialog, true, dialog)).toBe(dialog)
  })
})

describe('tabbableIn', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  const mount = (html: string): HTMLElement => {
    const root = document.createElement('div')
    root.innerHTML = html
    document.body.appendChild(root)
    return root
  }
  const ids = (root: HTMLElement) => tabbableIn(root).map((el) => el.id)

  it('lists links, form controls, the <summary> of a <details> and tabindex="0" elements in document order', () => {
    const root = mount(`
      <a id="link" href="#x">link</a>
      <input id="input" />
      <select id="select"><option>one</option></select>
      <textarea id="textarea"></textarea>
      <details><summary id="summary">summary</summary>folded</details>
      <div id="widget" tabindex="0">widget</div>
      <button id="button" type="button">button</button>
    `)
    expect(ids(root)).toEqual(['link', 'input', 'select', 'textarea', 'summary', 'widget', 'button'])
  })

  it('skips what Tab skips', () => {
    const root = mount(`
      <a id="anchor-without-href">not a link</a>
      <p id="text">text</p>
      <button id="disabled" type="button" disabled>disabled</button>
      <input id="hidden-input" type="hidden" />
      <button id="script-only" type="button" tabindex="-1">focusable by script only</button>
      <div id="dialog-like" tabindex="-1">container</div>
      <div hidden><button id="in-hidden" type="button">hidden</button></div>
      <div inert><button id="in-inert" type="button">inert</button></div>
      <button id="ok" type="button">ok</button>
    `)
    expect(ids(root)).toEqual(['ok'])
  })

  it('does not list the root itself', () => {
    const root = mount('<button id="inner" type="button">inner</button>')
    root.tabIndex = 0
    expect(ids(root)).toEqual(['inner'])
  })
})

describe('nothingHasFocus', () => {
  afterEach(() => document.body.replaceChildren())

  it('holds once the control that had the focus has left the page', () => {
    const button = document.body.appendChild(document.createElement('button'))
    button.focus()
    expect(nothingHasFocus()).toBe(false)
    button.remove()
    expect(nothingHasFocus()).toBe(true)
  })
})

describe('focusHolder', () => {
  afterEach(() => document.body.replaceChildren())

  it('tells a control in the part, one in a dialog, and any other apart', () => {
    document.body.innerHTML = `
      <ul><li><button id="row">Delete…</button></li></ul>
      <button id="gear">Owner mode</button>
      <div role="alertdialog" aria-modal="true" tabindex="-1"><button id="cancel">Cancel</button></div>
      <div role="alertdialog" hidden><button id="kept">Close</button></div>`
    const list = document.querySelector('ul')
    const holderOnce = (id: string) => {
      document.getElementById(id)!.focus()
      return focusHolder(list)
    }
    expect(focusHolder(list)).toBeNull()
    expect(holderOnce('row')).toBe('part')
    expect(holderOnce('gear')).toBeNull()
    expect(holderOnce('cancel')).toBe('dialog')
    document.querySelector<HTMLElement>('[aria-modal]')!.focus()
    expect(focusHolder(list)).toBe('dialog')
    expect(holderOnce('row')).toBe('part')
    expect(focusHolder(null)).toBeNull()
  })
})
