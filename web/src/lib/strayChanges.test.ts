import { STRAY_TEXT_MAX as SHARED_STRAY_TEXT_MAX } from '@wos/shared'
import { describe, expect, it } from 'vitest'
import type { AtlasStrayEntry } from './atlas'
import { OVERLAY_TTL_MS, type OwnerChange } from './ownerChanges'
import {
  applyStrayChanges,
  recordStrayChange,
  settleStrayChanges,
  STRAY_TEXT_MAX,
  strayCatchUpStatus,
  strayExcerpt,
} from './strayChanges'

const stray = (eventId: string, text: string | null): AtlasStrayEntry => ({
  eventId,
  type: 'note',
  t: '2026-06-14T18:22:00.000Z',
  coords: [-122.27, 37.8],
  text,
  asset: null,
  thumb: null,
  replyTo: null,
  media: null,
})
/** The bot's reply to the stray `question`. */
const answer = (eventId: string, question: string): AtlasStrayEntry => ({
  ...stray(eventId, 'On the pier.'),
  type: 'bot_reply',
  replyTo: question,
})

const STRAYS = [stray('n1', 'Oakland ferry dock'), stray('n2', 'Bridge errand')]
const LONG = 'The ferry left without me, so I counted pelicans instead. '.repeat(6)
/** An edit made while the atlas showed `from`, by default the text in STRAYS. */
const edit = (
  eventId: string,
  text: string,
  from = STRAYS.find((s) => s.eventId === eventId)?.text ?? '',
): OwnerChange => ({ kind: 'text', eventId, text, from, acceptedAt: 1 })
const removal = (eventId: string): OwnerChange => ({ kind: 'delete', eventId, acceptedAt: 1 })
/** The settlement of changes the atlas shows. */
const NOTHING = { pending: [], expired: [] }
/** A moment soon after the changes above were accepted. */
const SOON = 30_001
const INSERT: OwnerChange = {
  kind: 'insert',
  event: { id: 'g1', type: 'note', t: '2026-06-14T18:30:00.000Z', text: 'Gap', coords: null, asset: null, replyTo: null },
  acceptedAt: 1,
}

describe('strayExcerpt', () => {
  it('keeps as much of a text as the publisher does', () => {
    expect(STRAY_TEXT_MAX).toBe(SHARED_STRAY_TEXT_MAX)
  })

  it('keeps the atlas excerpt of the text, and reads an empty text as none', () => {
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

  it("drops the bot's reply to a deleted stray with it, in any case of the id", () => {
    const answered = [...STRAYS, answer('b1', 'n1'), answer('b2', 'N2')]
    const left = (eventId: string) => applyStrayChanges(answered, [removal(eventId)]).map((s) => s.eventId)
    expect(left('n1')).toEqual(['n2', 'b2'])
    expect(left('n2')).toEqual(['n1', 'b1'])
    expect(left('b1')).toEqual(['n1', 'n2', 'b2'])
  })

  it('keeps a reply that names no question, as in an atlas from before the key', () => {
    const older = [...STRAYS, { ...answer('b1', 'n1'), replyTo: null }]
    expect(applyStrayChanges(older, [removal('n1')]).map((s) => s.eventId)).toEqual(['n2', 'b1'])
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

describe('recordStrayChange', () => {
  it('adds an accepted change to those on the page, and keeps the expired ones of other strays', () => {
    const changes = { pending: [edit('n1', 'first')], expired: [removal('n2')] }
    expect(recordStrayChange(changes, edit('n1', 'second', 'first'))).toEqual({
      pending: [{ ...edit('n1', 'second'), superseded: ['first'] }],
      expired: [removal('n2')],
    })
  })

  it('drops the expired changes that the new one replaces', () => {
    const expired = [edit('n1', 'first'), removal('n2')]
    expect(recordStrayChange({ pending: [], expired }, edit('n1', 'second'))).toEqual({
      pending: [{ ...edit('n1', 'second'), superseded: ['first'] }],
      expired: [removal('n2')],
    })
    expect(recordStrayChange({ pending: [], expired }, removal('n1'))).toEqual({
      pending: [removal('n1')],
      expired: [removal('n2')],
    })
    // the stray came back, and the owner deletes it again
    expect(recordStrayChange({ pending: [], expired }, removal('n2'))).toEqual({
      pending: [removal('n2')],
      expired: [edit('n1', 'first')],
    })
  })
})

describe('settleStrayChanges', () => {
  it('keeps the changes a fetched atlas does not show yet', () => {
    const changes = [edit('n1', LONG), removal('n2')]
    expect(settleStrayChanges(STRAYS, changes, SOON)).toEqual({ pending: changes, expired: [] })
  })

  it('settles an edit once the atlas shows its excerpt, and a delete once the stray is gone', () => {
    const changes = [edit('n1', LONG), removal('n2')]
    const caughtUp = [stray('n1', LONG.slice(0, 200))]
    expect(settleStrayChanges(caughtUp, changes, SOON)).toEqual(NOTHING)
  })

  it('settles the delete of a question once the atlas has neither the question nor its reply', () => {
    const changes = [removal('n1')]
    const reply = answer('b1', 'n1')
    expect(settleStrayChanges([...STRAYS, reply], changes, SOON).pending).toEqual(changes)
    expect(settleStrayChanges([stray('n2', 'Bridge errand'), reply], changes, SOON).pending).toEqual(changes)
    expect(settleStrayChanges([stray('n2', 'Bridge errand')], changes, SOON)).toEqual(NOTHING)
  })

  it('expires the delete of a question as one change, which brings the question and its reply back', () => {
    const changes = [removal('n1')]
    const answered = [...STRAYS, answer('b1', 'n1')]
    const settlement = settleStrayChanges(answered, changes, 1 + OVERLAY_TTL_MS)
    expect(settlement).toEqual({ pending: [], expired: changes })
    expect(applyStrayChanges(answered, settlement.pending)).toBe(answered)
    expect(strayCatchUpStatus(settlement.expired)).toContain('does not show 1 change yet')
  })

  it('settles an edit that cleared the text once the atlas shows none', () => {
    expect(settleStrayChanges([stray('n1', null)], [edit('n1', '')], SOON)).toEqual(NOTHING)
    expect(settleStrayChanges([stray('n1', 'old')], [edit('n1', '')], SOON).pending).toHaveLength(1)
  })

  it('settles an edit of a stray the atlas no longer has', () => {
    expect(settleStrayChanges([stray('n2', 'Bridge errand')], [edit('n1', 'gone meanwhile')], SOON)).toEqual(NOTHING)
  })

  it('expires a change the atlas has not shown within OVERLAY_TTL_MS, as a trip page does', () => {
    const changes = [edit('n1', 'From the homepage'), removal('n2')]
    expect(settleStrayChanges(STRAYS, changes, 1 + OVERLAY_TTL_MS - 1)).toEqual({ pending: changes, expired: [] })
    expect(settleStrayChanges(STRAYS, changes, 1 + OVERLAY_TTL_MS)).toEqual({ pending: [], expired: changes })
  })

  describe('an edit that a newer one made on the phone replaced', () => {
    const fromThePhone = [stray('n1', 'From the phone')]
    const ttl = 1 + OVERLAY_TTL_MS

    it.each<[string, OwnerChange, AtlasStrayEntry[]]>([
      ['a note', edit('n1', 'From the homepage'), fromThePhone],
      ['a note the phone cleared', edit('n1', 'From the homepage'), [stray('n1', null)]],
      ['a cleared note the phone wrote again', edit('n1', ''), fromThePhone],
      ['a caption the stray did not have', edit('n1', 'From the homepage', ''), fromThePhone],
    ])('stays on the page for as long as any other, and is then done: %s', (_what, change, fetched) => {
      // The atlas may show an older edit first, so a third text ends nothing early.
      expect(settleStrayChanges(fetched, [change], ttl - 1)).toEqual({ pending: [change], expired: [] })
      expect(settleStrayChanges(fetched, [change], ttl)).toEqual(NOTHING)
    })

    it('is no longer missing once an atlas read after it expired shows the newer text', () => {
      const { expired } = settleStrayChanges(STRAYS, [edit('n1', 'From the homepage')], ttl)
      expect(expired).toHaveLength(1)
      expect(settleStrayChanges(fromThePhone, expired, ttl + 30_000)).toEqual(NOTHING)
    })

    it("is missing while the atlas shows the text it had, cut to the excerpt, or one of the homepage's own", () => {
      const long = edit('n1', 'Shorter', LONG.slice(0, 200))
      expect(settleStrayChanges([stray('n1', LONG.slice(0, 200))], [long], ttl).expired).toEqual([long])
      const second = recordStrayChange({ pending: [edit('n1', LONG)], expired: [] }, edit('n1', 'Second')).pending
      expect(settleStrayChanges([stray('n1', LONG.slice(0, 200))], second, ttl).expired).toEqual(second)
      expect(settleStrayChanges(STRAYS, second, ttl).expired).toEqual(second)
      expect(settleStrayChanges(fromThePhone, second, ttl)).toEqual(NOTHING)
    })
  })

  it('settles a change that the atlas shows only after OVERLAY_TTL_MS', () => {
    const changes = [edit('n1', LONG), removal('n2')]
    expect(settleStrayChanges([stray('n1', LONG.slice(0, 200))], changes, 1 + 2 * OVERLAY_TTL_MS)).toEqual(NOTHING)
  })

  it('drops a gap-fill insert, which only a trip page sends', () => {
    expect(settleStrayChanges(STRAYS, [INSERT, removal('n2')], SOON)).toEqual({ pending: [removal('n2')], expired: [] })
    expect(settleStrayChanges(STRAYS, [INSERT], 1 + OVERLAY_TTL_MS)).toEqual(NOTHING)
  })
})

describe('strayCatchUpStatus', () => {
  it('says how many changes the public homepage does not show', () => {
    expect(strayCatchUpStatus([removal('n2')])).toBe(
      'The public homepage does not show 1 change yet. Reload to check.',
    )
    expect(strayCatchUpStatus([edit('n1', 'New'), removal('n2')])).toBe(
      'The public homepage does not show 2 changes yet. Reload to check.',
    )
  })

  it('says nothing while no change expired', () => {
    expect(strayCatchUpStatus([])).toBeNull()
  })
})
