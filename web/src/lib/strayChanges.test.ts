import { describe, expect, it } from 'vitest'
import type { AtlasStrayEntry } from './atlas'
import type { OwnerChange } from './ownerChanges'
import { applyStrayChanges, pendingStrayChanges, STRAY_TEXT_MAX, strayExcerpt } from './strayChanges'

const stray = (eventId: string, text: string | null): AtlasStrayEntry => ({
  eventId,
  type: 'note',
  t: '2026-06-14T18:22:00.000Z',
  coords: [-122.27, 37.8],
  text,
  asset: null,
  thumb: null,
  media: null,
})

const STRAYS = [stray('n1', 'Oakland ferry dock'), stray('n2', 'Bridge errand')]
const LONG = 'The ferry left without me, so I counted pelicans instead. '.repeat(6)
const edit = (eventId: string, text: string): OwnerChange => ({ kind: 'text', eventId, text, acceptedAt: 1 })
const removal = (eventId: string): OwnerChange => ({ kind: 'delete', eventId, acceptedAt: 1 })
const INSERT: OwnerChange = {
  kind: 'insert',
  event: { id: 'g1', type: 'note', t: '2026-06-14T18:30:00.000Z', text: 'Gap', coords: null, asset: null, replyTo: null },
  acceptedAt: 1,
}

describe('strayExcerpt', () => {
  it('keeps the atlas excerpt of the text, and reads an empty text as none', () => {
    expect(STRAY_TEXT_MAX).toBe(200)
    expect(strayExcerpt('Short')).toBe('Short')
    expect(strayExcerpt(LONG)).toBe(LONG.slice(0, 200))
    expect(strayExcerpt('')).toBeNull()
  })
})

describe('applyStrayChanges', () => {
  it('shows an edited stray with the excerpt of its new text, and leaves the others as they are', () => {
    const shown = applyStrayChanges(STRAYS, [edit('n1', LONG)])
    expect(shown.map((s) => s.text)).toEqual([LONG.slice(0, 200), 'Bridge errand'])
    expect(shown[1]).toBe(STRAYS[1])
  })

  it('drops a deleted stray', () => {
    expect(applyStrayChanges(STRAYS, [removal('n2')]).map((s) => s.eventId)).toEqual(['n1'])
  })

  it('applies the changes in the order they were accepted', () => {
    expect(applyStrayChanges(STRAYS, [edit('n1', 'first'), edit('n1', 'second')])[0]!.text).toBe('second')
    expect(applyStrayChanges(STRAYS, [edit('n1', 'kept'), removal('n1')]).map((s) => s.eventId)).toEqual(['n2'])
  })

  it('returns the strays themselves without changes, and ignores changes for other events', () => {
    expect(applyStrayChanges(STRAYS, [])).toBe(STRAYS)
    expect(applyStrayChanges(STRAYS, [edit('x9', 'elsewhere'), removal('x8')])).toEqual(STRAYS)
  })

  it('ignores a gap-fill insert, which only a trip page sends', () => {
    expect(applyStrayChanges(STRAYS, [INSERT])).toEqual(STRAYS)
  })
})

describe('pendingStrayChanges', () => {
  it('keeps the changes a fetched atlas does not show yet', () => {
    const changes = [edit('n1', LONG), removal('n2')]
    expect(pendingStrayChanges(STRAYS, changes)).toEqual(changes)
  })

  it('settles an edit once the atlas shows its excerpt, and a delete once the stray is gone', () => {
    const changes = [edit('n1', LONG), removal('n2')]
    const caughtUp = [stray('n1', LONG.slice(0, 200))]
    expect(pendingStrayChanges(caughtUp, changes)).toEqual([])
  })

  it('settles an edit that cleared the text once the atlas shows none', () => {
    expect(pendingStrayChanges([stray('n1', null)], [edit('n1', '')])).toEqual([])
    expect(pendingStrayChanges([stray('n1', 'old')], [edit('n1', '')])).toHaveLength(1)
  })

  it('drops an edit of a stray the atlas no longer has', () => {
    expect(pendingStrayChanges([stray('n2', 'Bridge errand')], [edit('n1', 'gone meanwhile')])).toEqual([])
  })

  it('drops a gap-fill insert', () => {
    expect(pendingStrayChanges(STRAYS, [INSERT, removal('n2')])).toEqual([removal('n2')])
  })
})
