import type { EvType } from '../types'

/**
 * What the owner can change on each card, and what the buttons say.
 *
 * Whether a type's text can be edited and whether it can be deleted mirrors
 * `canEditText` and `canDelete` in services/shared/src/revisions.ts, for the
 * types a trip page shows. The page cannot import @wos/shared at run time,
 * because its index pulls in the AWS SDK, kafkajs and neo4j-driver;
 * ownerRules.test.ts compares the two. The iPhone app keeps a third copy in
 * app/BasicEventProducer/Models/EventRevisions.swift.
 */
interface OwnerRule {
  /** The edit button, which is also the edit dialog's title, and the label of its field. */
  edit?: { button: string; field: string }
  /** What a delete removes, as in "Delete photo". */
  deletes?: string
}

const RULES: Record<EvType, OwnerRule> = {
  note: { edit: { button: 'Edit note', field: 'Note' }, deletes: 'note' },
  photo: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'photo' },
  audio: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'voice note' },
  video: { edit: { button: 'Edit caption', field: 'Caption' }, deletes: 'video' },
  workout: { edit: { button: 'Edit text', field: 'Text' }, deletes: 'workout' },
  trip_summary: { edit: { button: 'Edit summary', field: 'Summary' }, deletes: 'summary' },
  // Its text is the trip's name, which cannot be empty. A trip keeps its start.
  trip_start: { edit: { button: 'Rename trip', field: 'Trip name' } },
  bot_reply: { deletes: 'reply' },
  trip_pause: { deletes: 'pause marker' },
  trip_resume: { deletes: 'resume marker' },
  // A trip keeps its end.
  trip_end: {},
}

/** Every event type a trip page shows. */
export const OWNER_EVENT_TYPES = Object.keys(RULES) as EvType[]

export const canEditText = (type: EvType): boolean => RULES[type].edit !== undefined

export const canDelete = (type: EvType): boolean => RULES[type].deletes !== undefined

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
