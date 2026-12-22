import {
  canDelete as sharedCanDelete,
  canEditText as sharedCanEditText,
  type CanonicalType,
} from '@wos/shared'
import { describe, expect, it } from 'vitest'
import type { EvType } from '../types'
import {
  OWNER_EVENT_TYPES,
  canDelete,
  canEditText,
  deleteLabel,
  deleteTitle,
  editLabel,
  fieldLabel,
} from './ownerRules'

describe('ownerRules mirror the server rules', () => {
  it('cover every event type a trip page shows', () => {
    const all: Record<EvType, true> = {
      photo: true,
      note: true,
      audio: true,
      video: true,
      workout: true,
      bot_reply: true,
      trip_start: true,
      trip_end: true,
      trip_summary: true,
      trip_pause: true,
      trip_resume: true,
    }
    expect([...OWNER_EVENT_TYPES].sort()).toEqual(Object.keys(all).sort())
  })

  it.each(OWNER_EVENT_TYPES)('%s: edit and delete as @wos/shared allows', (type) => {
    // A web type that is not a canonical type fails to compile here.
    const canonical: CanonicalType = type
    expect(canEditText(type)).toBe(sharedCanEditText(canonical))
    expect(canDelete(type)).toBe(sharedCanDelete(canonical))
  })
})

describe('ownerRules labels', () => {
  const table: [EvType, string | null, string | null, string | null, string | null][] = [
    // type, edit button and dialog title, field, delete button, delete dialog title
    ['note', 'Edit note', 'Note', 'Delete note', 'Delete this note?'],
    ['photo', 'Edit caption', 'Caption', 'Delete photo', 'Delete this photo?'],
    ['audio', 'Edit caption', 'Caption', 'Delete voice note', 'Delete this voice note?'],
    ['video', 'Edit caption', 'Caption', 'Delete video', 'Delete this video?'],
    ['workout', 'Edit text', 'Text', 'Delete workout', 'Delete this workout?'],
    ['trip_summary', 'Edit summary', 'Summary', 'Delete summary', 'Delete this summary?'],
    ['trip_start', 'Rename trip', 'Trip name', null, null],
    ['bot_reply', null, null, 'Delete reply', 'Delete this reply?'],
    ['trip_pause', null, null, 'Delete pause marker', 'Delete this pause marker?'],
    ['trip_resume', null, null, 'Delete resume marker', 'Delete this resume marker?'],
    ['trip_end', null, null, null, null],
  ]

  it.each(table)('%s', (type, edit, field, del, title) => {
    expect(editLabel(type)).toBe(edit)
    expect(fieldLabel(type)).toBe(field)
    expect(deleteLabel(type)).toBe(del)
    expect(deleteTitle(type)).toBe(title)
  })

  it('names every type in the table', () => {
    expect(table.map(([type]) => type).sort()).toEqual([...OWNER_EVENT_TYPES].sort())
  })

  it('offers nothing on the trip end, and only delete on a bot reply', () => {
    expect([canEditText('trip_end'), canDelete('trip_end')]).toEqual([false, false])
    expect([canEditText('bot_reply'), canDelete('bot_reply')]).toEqual([false, true])
  })
})
