import type { EvType } from '../types'
import { typeLabel } from './colors'
import { firstWords, formatDayTime } from './format'

/**
 * What the owner can change on each card, and what the buttons say.
 *
 * Whether a type's text can be edited, whether it can be moved to a new time
 * and place, whether it can lose its place, and whether it can be deleted
 * mirror `canEditText`, `canMove`, `canClearPlace` and `canDelete` in
 * services/shared/src/revisions.ts, for the types a trip page shows. The page
 * cannot import @wos/shared at run time, because its index pulls in the AWS
 * SDK, kafkajs and neo4j-driver; ownerRules.test.ts compares the two. The
 * iPhone app keeps a third copy in
 * app/BasicEventProducer/Models/EventRevisions.swift.
 */
interface OwnerRule {
  /** The edit button, which is also the edit dialog's title, and the label of its field. */
  edit?: { button: string; field: string }
  /** What a delete removes, as in "Delete photo". */
  deletes?: string
  /** The edit dialog can change its time and place, and remove its place. */
  moves: boolean
}

const RULES: Record<EvType, OwnerRule> = {
  note: { edit: { button: 'Edit note', field: 'Note' }, deletes: 'note', moves: true },
  photo: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'photo', moves: true },
  audio: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'voice note', moves: true },
  video: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'video', moves: true },
  workout: { edit: { button: 'Edit text', field: 'Text' }, deletes: 'workout', moves: true },
  trip_summary: { edit: { button: 'Edit summary', field: 'Summary' }, deletes: 'summary', moves: false },
  // Its text is the trip's name, which cannot be empty. A trip keeps its start.
  trip_start: { edit: { button: 'Rename trip', field: 'Trip name' }, moves: false },
  bot_reply: { deletes: 'reply', moves: false },
  trip_pause: { deletes: 'pause marker', moves: false },
  trip_resume: { deletes: 'resume marker', moves: false },
  // A trip keeps its end.
  trip_end: { moves: false },
}

/** Every event type a trip page shows. */
export const OWNER_EVENT_TYPES = Object.keys(RULES) as EvType[]

export const canEditText = (type: EvType): boolean => RULES[type].edit !== undefined

export const canDelete = (type: EvType): boolean => RULES[type].deletes !== undefined

/** Whether an edit can give the event a new time and a new place. */
export const canMove = (type: EvType): boolean => RULES[type].moves

/**
 * Whether an edit can remove the event's own place. On the server a
 * `location` event can move but keeps a place; no type a trip page shows
 * is like that.
 */
export const canClearPlace = (type: EvType): boolean => canMove(type)

/** "Edit caption": the edit button and the edit dialog's title. Null when the text cannot be edited. */
export const editLabel = (type: EvType): string | null => RULES[type].edit?.button ?? null

/** "Caption": the label of the edit dialog's field. Null when the text cannot be edited. */
export const fieldLabel = (type: EvType): string | null => RULES[type].edit?.field ?? null

/** "Delete photo". Null when the event cannot be deleted. */
export const deleteLabel = (type: EvType): string | null => {
  const noun = RULES[type].deletes
  return noun === undefined ? null : `Delete ${noun}`
}

/** "Delete this photo?": the title of the delete confirmation. Null when the event cannot be deleted. */
export const deleteTitle = (type: EvType): string | null => {
  const noun = RULES[type].deletes
  return noun === undefined ? null : `Delete this ${noun}?`
}

const EVENT_NAME_MAX = 60

/**
 * “Low tide at noon” · Jul 2 · 3:00 PM: one event in a few words, for a text
 * that stands apart from the event's card or row. An event without text goes
 * by its type.
 */
export function eventName(event: { type: EvType; text: string | null; t: string }): string {
  const words = firstWords(event.text ?? '', EVENT_NAME_MAX)
  return `${words === '' ? typeLabel(event.type) : `“${words}”`} · ${formatDayTime(event.t)}`
}
